import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { verifyFirebaseIdToken } from './_lib/firebase-token.js';
import { syncEventRegistrantNames } from './_lib/event-registrant-names.js';
import { syncEventRegistrationSheet } from './_lib/event-registration-sheet.js';
import {
  activatePaidMembership,
  describeMembershipRefundOutcome,
  revertRefundedMembership
} from './_lib/membership-activation.js';
import { isMembershipEvent } from '../shared/membershipDues.js';
import { enforceRateLimit } from './_lib/rate-limit.js';
import { isSeatHoldingRegistration } from './_lib/registration-capacity.js';
import { createNextWaitlistOffer } from './_lib/waitlist.js';
import { describeRefundCheckOutcome } from './_lib/square-reconciliation.js';
import {
  createSquareRefundFetcher,
  resolvePendingSquareRefund
} from './_lib/square-refund-sweep.js';

const PAYMENT_METHODS = ['', 'Online', 'Cash', 'Check', 'Comped'];
const PAYMENT_STATUSES = ['Pending', 'Paid', 'Refund Pending', 'Refunded', 'Failed', 'Waived', 'No Charge'];

let firebaseProjectId = '';

function initializeAdminApp() {
  const existingApp = getApps()[0];

  if (existingApp) {
    firebaseProjectId = existingApp.options.projectId || firebaseProjectId;
    return existingApp;
  }

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!serviceAccountJson) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not configured.');
  }

  const serviceAccount = parseServiceAccountJson(serviceAccountJson);
  firebaseProjectId = serviceAccount.project_id;

  return initializeApp({
    credential: cert(serviceAccount),
    projectId: firebaseProjectId
  });
}

export default async function handler(request, response) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    response.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  try {
    initializeAdminApp();

    const idToken = getBearerToken(request);

    if (!idToken) {
      response.status(401).json({ error: 'Missing authorization token.' });
      return;
    }

    const db = getFirestore();
    const decodedToken = await verifyFirebaseIdToken(idToken, firebaseProjectId);
    const actorUid = decodedToken.user_id || decodedToken.sub || decodedToken.uid;

    if (!actorUid) {
      response.status(401).json({ error: 'Invalid authorization token.' });
      return;
    }

    const actorSnap = await db.collection('users').doc(actorUid).get();
    const actorProfile = actorSnap.exists ? actorSnap.data() : {};

    if (!canUpdateRegistrationPayments(actorProfile)) {
      response.status(403).json({ error: 'This account cannot update registration payments.' });
      return;
    }

    if (request.body?.action === 'resolvePaymentReview') {
      await enforceAdminPaymentRateLimit(db, request, actorUid, 'resolvePaymentReview');
      await resolvePaymentReview({
        actorProfile,
        actorUid,
        db,
        decodedToken,
        request,
        response
      });
      return;
    }

    if (request.body?.action === 'checkSquareRefund') {
      await enforceAdminPaymentRateLimit(db, request, actorUid, 'checkSquareRefund', request.body || {});
      await checkSquareRefund({ db, request, response });
      return;
    }

    if (request.body?.action === 'cancelRegistration') {
      await enforceAdminPaymentRateLimit(db, request, actorUid, 'cancelRegistration', request.body || {});
      await cancelRegistrationWithoutRefund({
        actorProfile,
        actorUid,
        db,
        request,
        response
      });
      return;
    }

    await enforceAdminPaymentRateLimit(db, request, actorUid, 'updateRegistrationPayment', request.body || {});

    const registrationId = cleanText(request.body?.registrationId);

    if (!registrationId) {
      response.status(400).json({ error: 'Registration ID is required.' });
      return;
    }

    const registrationRef = db.collection('registrations').doc(registrationId);
    const registrationSnap = await registrationRef.get();

    if (!registrationSnap.exists) {
      response.status(404).json({ error: 'Registration record could not be found.' });
      return;
    }

    const before = registrationSnap.data();
    const paymentUpdate = sanitizePaymentUpdate(request.body || {}, before);
    const statusUpdate = getStatusUpdateForPayment({ before, paymentUpdate });
    const squareRefund = await processSquareRefundIfNeeded(db, {
      actorProfile,
      before,
      paymentUpdate,
      registrationId
    });
    const now = FieldValue.serverTimestamp();
    const squareTransactionUpdate = squareRefund?.payment_id
      ? { squareRefundId: squareRefund.id || '', squareTransactionId: squareRefund.payment_id }
      : {};
    const effectivePaymentUpdate = squareRefund?.status === 'PENDING'
      ? {
          ...paymentUpdate,
          paymentNote: `${paymentUpdate.paymentNote} Square refund id: ${squareRefund.id || 'Pending'}.`.trim(),
          paymentStatus: 'Refund Pending'
        }
      : paymentUpdate;
    const effectiveStatusUpdate = getStatusUpdateForPayment({
      before,
      paymentUpdate: effectivePaymentUpdate
    });
    const updatePayload = {
      ...effectivePaymentUpdate,
      ...squareTransactionUpdate,
      ...effectiveStatusUpdate,
      paymentUpdatedDate: now
    };
    const batch = db.batch();
    const paymentRef = db.collection('payments').doc();

    batch.update(registrationRef, updatePayload);
    batch.set(paymentRef, buildPaymentRecord({
      actorProfile,
      actorUid,
      before,
      paymentId: paymentRef.id,
      paymentUpdate: effectivePaymentUpdate,
      registrationId,
      squareRefund,
      statusUpdate: effectiveStatusUpdate
    }));
    batch.set(db.collection('auditLogs').doc(), {
      action: getAuditAction(paymentUpdate, statusUpdate),
      actorEmail: actorProfile.email || '',
      actorName: actorProfile.name || actorProfile.email || 'Unknown Admin',
      actorRole: actorProfile.role || '',
      actorUserId: actorProfile.userId || actorUid,
      after: {
        ...effectivePaymentUpdate,
        squareRefundId: squareRefund?.id || '',
        ...squareTransactionUpdate,
        ...effectiveStatusUpdate,
        paymentUpdatedDate: null
      },
      before,
      createdDate: now,
      entityId: registrationId,
      entityType: 'Registration',
      summary: buildAuditSummary(before, registrationId, effectivePaymentUpdate, effectiveStatusUpdate)
    });

    await batch.commit();

    if (effectiveStatusUpdate.status === 'Cancelled') {
      await promoteFromWaitlistIfSeatFreed(db, before);
    }

    // After the waitlist promotion above, not before it: that promotion also
    // changes who is registered, and the rebuild has to see the settled state.
    await syncEventRegistrantNames(db, before.eventId);
    await syncEventRegistrationSheet(db, before.eventId);
    // A cash or check payment recorded here is the moment a membership taken
    // on "I will pay later" becomes paid, so it activates the member the same
    // way a card payment does. A no-op for every other event type, and for an
    // update that did not land on Paid.
    await activatePaidMembership(db, registrationId);
    // The other direction: a refunded membership puts the member back the
    // way the payment found them. Both are guarded on the registration's
    // own state, so only one of them ever does anything.
    const membershipRevert = await revertRefundedMembership(db, registrationId);
    // Said back to the admin, because the outcome is often "left Active" for
    // a good reason they cannot otherwise see. A card refund Square has only
    // accepted as pending has not reverted anything yet - the daily check or
    // "Check with Square" does that when it completes.
    const membershipRefundMessage = describeMembershipRefundOutcome(
      isMembershipEvent({ eventType: before.eventType })
        && effectivePaymentUpdate.paymentStatus === 'Refund Pending'
        ? { code: 'awaiting-square' }
        : membershipRevert
    );

    const isRefundCancellation = isRefundCancellationUpdate({
      paymentUpdate: effectivePaymentUpdate,
      registration: before,
      statusUpdate: effectiveStatusUpdate
    });

    if (isRefundCancellation) {
      const updatedRegistration = {
        ...before,
        ...effectivePaymentUpdate,
        ...squareTransactionUpdate,
        ...effectiveStatusUpdate
      };

      if (shouldSendRefundNotification({
        paymentUpdate: effectivePaymentUpdate,
        registration: before,
        statusUpdate: effectiveStatusUpdate
      })) {
        await withTimeout(
          sendRefundNotificationEmail(db, {
            actorProfile,
            registration: updatedRegistration,
            squareRefund
          }),
          4000,
          'Refund notification email timed out'
        ).catch((emailError) => {
          console.error('Refund notification email failed', emailError);
        });
      }

      // Not inside the guard above: that one asks whether the REGISTRANT has
      // an address to write to, and a refund on a registration with no email
      // on it is still one the coordinator should hear about.
      await withTimeout(
        sendRefundCoordinatorEmail(db, {
          actorProfile,
          registration: updatedRegistration,
          squareRefund
        }),
        4000,
        'Coordinator refund notification email timed out'
      ).catch((emailError) => {
        console.error('Coordinator refund notification email failed', emailError);
      });
    }

    response.status(200).json({
      membershipRefundMessage,
      payment: effectivePaymentUpdate,
      squareRefund: squareRefund ? {
        id: squareRefund.id || '',
        status: squareRefund.status || ''
      } : null,
      status: effectiveStatusUpdate.status || before.status || '',
      registrationId
    });
  } catch (error) {
    response.status(error.statusCode || 500).json({
      error: error.message || 'Payment could not be updated.'
    });
  }
}

async function enforceAdminPaymentRateLimit(db, request, actorUid, action, payload = {}) {
  const tenMinutes = 10 * 60 * 1000;
  const oneHour = 60 * 60 * 1000;
  const registrationId = cleanText(payload.registrationId);

  await enforceRateLimit(db, {
    keyParts: [actorUid, action],
    limit: action === 'resolvePaymentReview' ? 60 : 40,
    message: 'Too many admin payment updates.',
    request,
    scope: 'admin-payment-update-ip-user',
    windowMs: tenMinutes
  });

  if (payload.paymentStatus === 'Refunded') {
    await enforceRateLimit(db, {
      keyParts: [actorUid],
      limit: 8,
      message: 'Too many refund requests.',
      scope: 'admin-square-refund-user',
      windowMs: oneHour
    });
    await enforceRateLimit(db, {
      keyParts: [registrationId],
      limit: 3,
      message: 'Too many refund requests for this registration. Review the payment history.',
      scope: 'admin-square-refund-registration',
      windowMs: oneHour
    });
  }
}

// The same check the daily cron runs, on one registration, on demand - for
// when a refund is taking longer to resolve than the admin expected. It asks
// Square and applies whatever Square says; there is nothing for the admin to
// decide and nothing to type, so no audit entry is written here, matching the
// cron and webhook paths that do the identical work.
async function checkSquareRefund({ db, request, response }) {
  const registrationId = cleanText(request.body?.registrationId);

  if (!registrationId) {
    throw httpError(400, 'Registration ID is required.');
  }

  const registrationSnap = await db.collection('registrations').doc(registrationId).get();

  if (!registrationSnap.exists) {
    throw httpError(404, 'Registration record could not be found.');
  }

  if ((registrationSnap.data().paymentStatus || '') !== 'Refund Pending') {
    throw httpError(400, 'This registration is not waiting on a Square refund.');
  }

  const result = await resolvePendingSquareRefund(db, registrationSnap, {
    fetchRefund: createSquareRefundFetcher()
  });

  response.status(200).json({
    message: [describeRefundCheckOutcome(result), result.membershipRefundMessage || ''].filter(Boolean).join(' '),
    ok: result.outcome !== 'error',
    outcome: result.outcome,
    squareStatus: result.squareStatus || ''
  });
}

async function processSquareRefundIfNeeded(db, {
  actorProfile,
  before,
  paymentUpdate,
  registrationId
}) {
  const isOnlinePaidRefund = before.paymentStatus === 'Paid'
    && before.paymentMethod === 'Online'
    && paymentUpdate.paymentStatus === 'Refunded';

  if (!isOnlinePaidRefund) {
    return null;
  }

  const paymentSettings = await getPaymentSettings(db);

  if (!paymentSettings.allowAppInitiatedRefunds) {
    return null;
  }

  const squarePaymentId = await getSquarePaymentIdForRegistration(db, before, registrationId);

  if (!squarePaymentId) {
    throw httpError(400, 'This registration does not have a Square payment id to refund.');
  }

  const refundAmount = Number(before.amountPaid || before.amountDue || 0);

  if (refundAmount <= 0) {
    throw httpError(400, 'This registration does not have a positive paid amount to refund.');
  }

  const refund = await createSquareRefund({
    amount: refundAmount,
    paymentId: squarePaymentId,
    reason: buildSquareRefundReason(paymentUpdate.paymentNote, actorProfile),
    registrationId
  });

  if (refund.status === 'PENDING') {
    await db.collection('squareWebhookEvents').doc(`refund-pending-${refund.id || registrationId}`).set({
      createdAt: '',
      eventId: '',
      eventTitle: before.eventTitle || '',
      eventType: 'App Initiated Refund',
      merchantId: '',
      objectId: refund.id || '',
      objectType: 'refund',
      processedAt: FieldValue.serverTimestamp(),
      receivedAt: FieldValue.serverTimestamp(),
      // NOT flagged for review. A PENDING refund is the ordinary path for a
      // card refund, not an exception: Square accepted it and will complete
      // it on its own, and the daily sweep closes this row when it does. The
      // status used to read "Refund Pending Needs Review", which lit the
      // dashboard's attention chip the moment a refund was issued and asked
      // the admin for a resolution note on something that needed no
      // resolution. The sweep promotes this row to Refund Needs Review only
      // if a later check finds the refund STILL not completed.
      reconciliationStatus: 'Refund Pending',
      registrationEmail: before.email || '',
      registrationId,
      registrationName: before.name || '',
      reviewDetails: {
        message: 'Square accepted the refund request and is completing it. '
          + 'The daily refund check will confirm it, or flag this for review if it has not completed by then.',
        // The comment the admin typed on the refund card, carried through so
        // this row says WHY the refund was issued. It was already going to
        // Square as the refund reason and onto the registration, but not
        // here - so an admin who reached Payment Review was asked for a note
        // about a refund whose note they had already written.
        refundComment: cleanText(paymentUpdate.paymentNote),
        squarePaymentId,
        squareRefundId: refund.id || '',
        squareRefundStatus: refund.status
      },
      squareEnvironment: getSquareEnvironment(),
      status: 'Processed'
    }, { merge: true });

    return {
      ...refund,
      payment_id: squarePaymentId
    };
  }

  if (refund.status !== 'COMPLETED') {
    await db.collection('squareWebhookEvents').doc(`refund-review-${refund.id || registrationId}`).set({
      createdAt: '',
      eventId: '',
      eventTitle: before.eventTitle || '',
      eventType: 'App Initiated Refund',
      merchantId: '',
      objectId: refund.id || '',
      objectType: 'refund',
      processedAt: FieldValue.serverTimestamp(),
      receivedAt: FieldValue.serverTimestamp(),
      reconciliationStatus: 'Refund Needs Review',
      registrationEmail: before.email || '',
      registrationId,
      registrationName: before.name || '',
      reviewDetails: {
        message: 'Square accepted the refund request but did not return COMPLETED.',
        refundComment: cleanText(paymentUpdate.paymentNote),
        squarePaymentId,
        squareRefundId: refund.id || '',
        squareRefundStatus: refund.status || 'Unknown'
      },
      squareEnvironment: getSquareEnvironment(),
      status: 'Processed'
    }, { merge: true });

    throw httpError(
      409,
      `Square refund status is ${refund.status || 'not complete'}. The registration was not marked refunded.`
    );
  }

  return {
    ...refund,
    payment_id: squarePaymentId
  };
}

async function getSquarePaymentIdForRegistration(db, registration, registrationId) {
  const squarePaymentId = cleanText(registration.squareTransactionId);

  if (squarePaymentId) {
    return squarePaymentId;
  }

  const paymentSnapshot = await db
    .collection('payments')
    .where('registrationId', '==', registrationId)
    .where('processor', '==', 'Square')
    .where('status', '==', 'Paid')
    .limit(1)
    .get();

  if (paymentSnapshot.empty) {
    return '';
  }

  return cleanText(paymentSnapshot.docs[0].data().squareTransactionId);
}

async function getPaymentSettings(db) {
  const snapshot = await db.collection('appSettings').doc('paymentSettings').get();

  return {
    allowAppInitiatedRefunds: snapshot.exists
      && snapshot.data().allowAppInitiatedRefunds === true
  };
}

async function createSquareRefund({
  amount,
  paymentId,
  reason,
  registrationId
}) {
  const accessToken = process.env.SQUARE_ACCESS_TOKEN || '';

  if (!accessToken) {
    throw httpError(500, 'Square access token is not configured.');
  }

  const endpoint = getSquareEnvironment() === 'production'
    ? 'https://connect.squareup.com/v2/refunds'
    : 'https://connect.squareupsandbox.com/v2/refunds';
  const response = await fetch(endpoint, {
    body: JSON.stringify({
      amount_money: {
        amount: Math.round(Number(amount || 0) * 100),
        currency: 'USD'
      },
      idempotency_key: `registration-refund-${registrationId}-${paymentId}`,
      payment_id: paymentId,
      reason
    }),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Square-Version': '2026-05-20'
    },
    method: 'POST'
  });
  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw httpError(response.status, getSquareRefundError(result));
  }

  return result.refund || {};
}

function getSquareEnvironment() {
  return process.env.SQUARE_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
}

function buildSquareRefundReason(paymentNote, actorProfile) {
  const actorName = actorProfile.name || actorProfile.email || 'Admin';
  const reason = `${cleanText(paymentNote)} Processed by ${actorName}.`.trim();

  return reason.slice(0, 192);
}

function getSquareRefundError(result) {
  const errors = result?.errors || [];
  const message = errors
    .map((error) => error.detail || error.message)
    .filter(Boolean)
    .join(' ');

  return message || 'Square refund could not be completed.';
}

function httpError(statusCode, message) {
  const error = new Error(message);

  error.statusCode = statusCode;
  return error;
}

async function resolvePaymentReview({
  actorProfile,
  actorUid,
  db,
  decodedToken,
  request,
  response
}) {
  const reviewId = cleanText(request.body?.reviewId);
  const resolutionNote = cleanText(request.body?.resolutionNote);

  if (!reviewId) {
    response.status(400).json({ error: 'Payment review ID is required.' });
    return;
  }

  if (!resolutionNote) {
    response.status(400).json({ error: 'Enter a short note explaining how this item was reviewed.' });
    return;
  }

  const reviewRef = db.collection('squareWebhookEvents').doc(reviewId);
  const reviewSnap = await reviewRef.get();

  if (!reviewSnap.exists) {
    response.status(404).json({ error: 'Payment review item could not be found.' });
    return;
  }

  await reviewRef.update({
    resolvedAt: FieldValue.serverTimestamp(),
    resolvedByEmail: actorProfile.email || decodedToken.email || '',
    resolvedByName: actorProfile.name || actorProfile.email || decodedToken.email || 'Admin',
    resolvedByUserId: actorProfile.userId || actorUid,
    resolutionNote,
    reconciliationStatus: 'Reviewed',
    status: 'Reviewed'
  });

  response.status(200).json({ status: 'Reviewed' });
}

async function cancelRegistrationWithoutRefund({
  actorProfile,
  actorUid,
  db,
  request,
  response
}) {
  const registrationId = cleanText(request.body?.registrationId);
  const cancelNote = cleanText(request.body?.paymentNote || request.body?.cancelNote);

  if (!registrationId) {
    response.status(400).json({ error: 'Registration ID is required.' });
    return;
  }

  const registrationRef = db.collection('registrations').doc(registrationId);
  const registrationSnap = await registrationRef.get();

  if (!registrationSnap.exists) {
    response.status(404).json({ error: 'Registration record could not be found.' });
    return;
  }

  const before = registrationSnap.data();
  const currentStatus = before.status || 'Registered';
  const paymentStatus = before.paymentStatus || 'Pending';

  if (!['Registered', 'Waitlisted', 'Pending Payment'].includes(currentStatus)) {
    response.status(400).json({ error: 'Only active registrations can be cancelled.' });
    return;
  }

  if (['Paid', 'Refund Pending'].includes(paymentStatus) && before.paymentMethod === 'Online') {
    response.status(400).json({
      error: 'Paid online registrations must be cancelled through the refund flow.'
    });
    return;
  }

  if (paymentStatus === 'Paid') {
    response.status(400).json({
      error: 'Paid registrations must be marked Refunded to cancel and return the seat.'
    });
    return;
  }

  const now = FieldValue.serverTimestamp();
  const paymentUpdate = {
    amountPaid: Number(before.amountPaid || 0),
    paymentMethod: before.paymentMethod || '',
    paymentNote: cancelNote || before.paymentNote || '',
    paymentStatus
  };
  const statusUpdate = { status: 'Cancelled' };
  const batch = db.batch();
  const paymentRef = db.collection('payments').doc();

  batch.update(registrationRef, {
    ...paymentUpdate,
    ...statusUpdate,
    paymentUpdatedDate: now
  });
  batch.set(paymentRef, buildPaymentRecord({
    actorProfile,
    actorUid,
    before,
    paymentId: paymentRef.id,
    paymentUpdate,
    registrationId,
    squareRefund: null,
    statusUpdate
  }));
  batch.set(db.collection('auditLogs').doc(), {
    action: 'Cancel',
    actorEmail: actorProfile.email || '',
    actorName: actorProfile.name || actorProfile.email || 'Unknown Admin',
    actorRole: actorProfile.role || '',
    actorUserId: actorProfile.userId || actorUid,
    after: {
      ...paymentUpdate,
      ...statusUpdate,
      paymentUpdatedDate: null
    },
    before,
    createdDate: now,
    entityId: registrationId,
    entityType: 'Registration',
    summary: `Cancelled registration "${before.name || before.email || registrationId}"`
  });

  await batch.commit();

  await promoteFromWaitlistIfSeatFreed(db, before);
  await syncEventRegistrantNames(db, before.eventId);
  await syncEventRegistrationSheet(db, before.eventId);

  const updatedRegistration = {
    ...before,
    ...paymentUpdate,
    ...statusUpdate
  };

  if (cleanText(updatedRegistration.email)) {
    await withTimeout(
      sendRefundNotificationEmail(db, {
        actorProfile,
        registration: updatedRegistration,
        squareRefund: null
      }),
      4000,
      'Cancellation notification email timed out'
    ).catch((emailError) => {
      console.error('Cancellation notification email failed', emailError);
    });
  }

  // Outside the email guard above: that one asks whether the REGISTRANT has an
  // address to write to, and a cancellation with no registrant email is still
  // one the coordinator should hear about.
  await withTimeout(
    sendRefundCoordinatorEmail(db, {
      actorProfile,
      registration: updatedRegistration,
      squareRefund: null
    }),
    4000,
    'Coordinator cancellation notification email timed out'
  ).catch((emailError) => {
    console.error('Coordinator cancellation notification email failed', emailError);
  });

  response.status(200).json({
    payment: paymentUpdate,
    registrationId,
    status: 'Cancelled'
  });
}

function getStatusUpdateForPayment({ before, paymentUpdate }) {
  const nextStatus = getRegistrationStatusForPayment(before, paymentUpdate.paymentStatus);

  if (!nextStatus || nextStatus === (before.status || 'Registered')) {
    return {};
  }

  return { status: nextStatus };
}

function getRegistrationStatusForPayment(registration, paymentStatus) {
  if (paymentStatus === 'Refunded' || paymentStatus === 'Failed') {
    return 'Cancelled';
  }

  if (paymentStatus === 'Refund Pending') {
    return 'Cancelled';
  }

  if (registration?.status === 'Waitlisted' && paymentStatus === 'Pending') {
    return 'Waitlisted';
  }

  if (['Pending', 'Paid', 'Waived', 'No Charge'].includes(paymentStatus)) {
    return 'Registered';
  }

  return '';
}

function buildAuditSummary(before, registrationId, paymentUpdate, statusUpdate) {
  const name = before.name || before.email || registrationId;
  const changes = [];

  if (statusUpdate.status) {
    changes.push(`status to ${statusUpdate.status}`);
  }

  if (paymentUpdate.paymentStatus !== (before.paymentStatus || 'Pending')) {
    changes.push(`payment to ${paymentUpdate.paymentStatus}`);
  }

  if (!changes.length) {
    changes.push(`payment details to ${paymentUpdate.paymentStatus}`);
  }

  return `Updated registration "${name}" ${changes.join(' and ')}`;
}

function getAuditAction(paymentUpdate, statusUpdate) {
  if (statusUpdate.status === 'Cancelled') {
    return 'Cancel';
  }

  if (paymentUpdate.paymentStatus === 'Refunded') {
    return 'Refund';
  }

  if (paymentUpdate.paymentStatus === 'Refund Pending') {
    return 'Update';
  }

  if (paymentUpdate.paymentStatus === 'Paid' || paymentUpdate.paymentStatus === 'Waived') {
    return 'Pay';
  }

  return 'Update';
}

// Whether this payment update is the refund-and-cancel that the notifications
// hang off. Split out from shouldSendRefundNotification so the coordinator
// email and the registrant email can ask different follow-up questions: the
// registrant's needs an address on the registration, the coordinator's does
// not.
function isRefundCancellationUpdate({ paymentUpdate, registration, statusUpdate }) {
  const nextStatus = statusUpdate.status || registration.status || '';

  return ['Refunded', 'Refund Pending'].includes(paymentUpdate.paymentStatus)
    && nextStatus === 'Cancelled';
}

function shouldSendRefundNotification({ paymentUpdate, registration, statusUpdate }) {
  return isRefundCancellationUpdate({ paymentUpdate, registration, statusUpdate })
    && Boolean(cleanText(registration.email));
}

async function sendRefundNotificationEmail(db, {
  actorProfile,
  registration,
  squareRefund
}) {
  const emailSettingsSnap = await db.collection('appSettings').doc('emailInstructions').get();
  const emailSettings = emailSettingsSnap.exists ? emailSettingsSnap.data() : {};

  if (emailSettings.sendRegistrationConfirmations !== true) {
    return;
  }

  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY is not configured. Skipping refund notification email.');
    return;
  }

  const area = getEmailInstructionArea(registration.eventType);
  const coordinatorContact = await getCoordinatorContact(db, area.areaId);
  const replyTo = coordinatorContact.email || actorProfile.email || '';
  const subject = `Village Quilters Registration Cancelled: ${registration.eventTitle || registration.eventType || 'Event'}`;

  await sendResendEmail({
    html: buildRefundNotificationHtml({
      coordinatorContact,
      registration,
      squareRefund
    }),
    replyTo,
    subject,
    text: buildRefundNotificationText({
      coordinatorContact,
      registration,
      squareRefund
    }),
    to: registration.email
  });
}

// The coordinator's side of a cancellation. The member's own email
// (sendRefundNotificationEmail above) has always existed; the coordinator was
// only ever its reply-to address, so the person who runs the area could be
// told about every arrival and never hear about a departure - which is what
// was asked for on 2026-11-21.
//
// Gated on a switch of its own rather than on Notify Coordinators Of New
// Registrations: that one is about signups, and a guild that wants arrival
// email does not necessarily want refund email (or the other way round -
// a refund is rare and worth hearing about even when every signup is not).
// Exported for tests: the gate (a switch of its own), the recipient (the
// area coordinator) and the silent no-op when no coordinator is assigned are
// all things a wrong answer would make invisible - nothing fails, an email
// simply never arrives.
export async function sendRefundCoordinatorEmail(db, {
  actorProfile,
  registration,
  squareRefund
}) {
  const emailSettingsSnap = await db.collection('appSettings').doc('emailInstructions').get();
  const emailSettings = emailSettingsSnap.exists ? emailSettingsSnap.data() : {};

  if (emailSettings.sendCoordinatorRefundNotifications !== true) {
    return;
  }

  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY is not configured. Skipping coordinator refund notification email.');
    return;
  }

  const area = getEmailInstructionArea(registration.eventType);
  const coordinatorContact = await getCoordinatorContact(db, area.areaId);

  if (!coordinatorContact.email) {
    return;
  }

  const eventTitle = registration.eventTitle || registration.eventType || 'Event';
  const isRefund = ['Refunded', 'Refund Pending'].includes(registration.paymentStatus);

  await sendResendEmail({
    html: buildRefundCoordinatorHtml({ actorProfile, registration, squareRefund }),
    // The member, so a coordinator can reply straight to the person whose
    // registration this was.
    replyTo: cleanText(registration.email) || actorProfile.email || '',
    subject: `${isRefund ? 'Refund Issued' : 'Registration Cancelled'}: ${eventTitle}`,
    text: buildRefundCoordinatorText({ actorProfile, registration, squareRefund }),
    to: coordinatorContact.email
  });
}

function buildRefundCoordinatorHtml({ actorProfile, registration, squareRefund }) {
  const logoUrl = `${getAppOrigin()}/assets/village-quilters-logo.png`;
  const eventTitle = registration.eventTitle || registration.eventType || 'Event';
  const isRefund = ['Refunded', 'Refund Pending'].includes(registration.paymentStatus);
  const heading = isRefund ? 'Refund Issued' : 'Registration Cancelled';
  const intro = isRefund
    ? 'A refund has been issued on one of your registrations. The details are below.'
    : 'A registration has been cancelled. The details are below.';

  return `<!doctype html>
<html>
  <body style="margin:0;background:#f3eee8;color:#1d2927;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" style="width:100%;border-collapse:collapse;background:#f3eee8;padding:28px 0;">
      <tr>
        <td align="center">
          <table role="presentation" style="width:100%;max-width:680px;border-collapse:collapse;background:#fffdfa;border:1px solid #ded5ca;border-radius:8px;overflow:hidden;">
            <tr>
              <td style="padding:24px 28px;background:#225c56;color:#fffaf5;">
                <table role="presentation" style="width:100%;border-collapse:collapse;">
                  <tr>
                    <td style="width:58px;vertical-align:middle;">
                      <img alt="Village Quilters" src="${escapeHtml(logoUrl)}" width="48" height="48" style="display:block;border-radius:10px;" />
                    </td>
                    <td style="vertical-align:middle;">
                      <p style="margin:0 0 5px;color:#f3c6a8;font-size:13px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;">The Village Quilters, Inc.</p>
                      <h1 style="margin:0;color:#fffaf5;font-size:24px;line-height:1.25;">${escapeHtml(heading)}</h1>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px;">
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">${escapeHtml(intro)}</p>
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#fbf8f3;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">${escapeHtml(eventTitle)}</h2>
                  ${buildDetailRowHtml('Registrant', registration.name || registration.email || 'Not recorded')}
                  ${registration.email ? buildDetailRowHtml('Email', registration.email) : ''}
                  ${hasEventDate(registration) ? buildDetailRowHtml('Event Date', formatEventDate(registration.eventDate)) : ''}
                  ${buildDetailRowHtml('Registration Status', registration.status || 'Cancelled')}
                  ${buildDetailRowHtml(isRefund ? 'Refund Status' : 'Payment Status', getRefundStatusText(registration, squareRefund))}
                  ${buildDetailRowHtml('Amount', formatCurrency(registration.amountPaid || registration.amountDue || 0))}
                  ${registration.squareRefundId ? buildDetailRowHtml('Square Refund ID', registration.squareRefundId) : ''}
                  ${buildDetailRowHtml('Recorded By', actorProfile?.name || actorProfile?.email || 'Unknown admin')}
                </section>
                <p style="margin:0;font-size:14px;line-height:1.5;color:#4c5a57;">The seat this freed has already been offered to the waiting list if the event has one.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 28px;background:#225c56;color:#fffaf5;">
                <p style="margin:0;color:#fffaf5;font-size:13px;line-height:1.5;">The Village Quilters, Inc.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function buildRefundCoordinatorText({ actorProfile, registration, squareRefund }) {
  const isRefund = ['Refunded', 'Refund Pending'].includes(registration.paymentStatus);

  return [
    `The Village Quilters, Inc. ${isRefund ? 'Refund Issued' : 'Registration Cancelled'}`,
    '',
    isRefund
      ? 'A refund has been issued on one of your registrations.'
      : 'A registration has been cancelled.',
    '',
    `Event: ${registration.eventTitle || registration.eventType || 'Event'}`,
    `Registrant: ${registration.name || registration.email || 'Not recorded'}`,
    registration.email ? `Email: ${registration.email}` : '',
    hasEventDate(registration) ? `Event Date: ${formatEventDate(registration.eventDate)}` : '',
    `Registration Status: ${registration.status || 'Cancelled'}`,
    `${isRefund ? 'Refund Status' : 'Payment Status'}: ${getRefundStatusText(registration, squareRefund)}`,
    `Amount: ${formatCurrency(registration.amountPaid || registration.amountDue || 0)}`,
    registration.squareRefundId ? `Square Refund ID: ${registration.squareRefundId}` : '',
    `Recorded By: ${actorProfile?.name || actorProfile?.email || 'Unknown admin'}`,
    '',
    'The seat this freed has already been offered to the waiting list if the event has one.'
  ].filter((line) => line !== '').join('\n');
}

async function sendResendEmail({ html, replyTo, subject, text, to }) {
  const from = process.env.RESEND_FROM_EMAIL || 'The Village Quilters <no-reply@villagequilters.com>';
  const payload = {
    from,
    html,
    subject,
    text,
    to: [to]
  };

  if (replyTo) {
    payload.reply_to = replyTo;
  }

  const resendResponse = await fetch('https://api.resend.com/emails', {
    body: JSON.stringify(payload),
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const textResponse = await resendResponse.text();
  const result = textResponse ? safeJsonParse(textResponse) : {};

  if (!resendResponse.ok) {
    const message = result.message || result.error || 'Resend could not send the refund notification email.';
    const error = new Error(message);

    error.statusCode = resendResponse.status;
    throw error;
  }

  return result;
}

function buildRefundNotificationHtml({ coordinatorContact, registration, squareRefund }) {
  const logoUrl = `${getAppOrigin()}/assets/village-quilters-logo.png`;
  const eventTitle = registration.eventTitle || registration.eventType || 'Event';
  const refundStatus = getRefundStatusText(registration, squareRefund);
  const contactHtml = buildCoordinatorContactHtml(coordinatorContact);
  const introText = ['Refunded', 'Refund Pending'].includes(registration.paymentStatus)
    ? 'Your registration has been cancelled. The payment refund status is shown below.'
    : 'Your registration has been cancelled. Current payment details are shown below.';

  return `<!doctype html>
<html>
  <body style="margin:0;background:#f3eee8;color:#1d2927;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" style="width:100%;border-collapse:collapse;background:#f3eee8;padding:28px 0;">
      <tr>
        <td align="center">
          <table role="presentation" style="width:100%;max-width:680px;border-collapse:collapse;background:#fffdfa;border:1px solid #ded5ca;border-radius:8px;overflow:hidden;">
            <tr>
              <td style="padding:24px 28px;background:#225c56;color:#fffaf5;">
                <table role="presentation" style="width:100%;border-collapse:collapse;">
                  <tr>
                    <td style="width:58px;vertical-align:middle;">
                      <img alt="Village Quilters" src="${escapeHtml(logoUrl)}" width="48" height="48" style="display:block;border-radius:10px;" />
                    </td>
                    <td style="vertical-align:middle;">
                      <p style="margin:0 0 5px;color:#f3c6a8;font-size:13px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;">The Village Quilters, Inc.</p>
                      <h1 style="margin:0;color:#fffaf5;font-size:24px;line-height:1.25;">Registration Cancelled</h1>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px;">
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">Hello ${escapeHtml(registration.name || registration.email)},</p>
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">${escapeHtml(introText)}</p>
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#fbf8f3;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">${escapeHtml(eventTitle)}</h2>
                  ${buildDetailRowHtml('Registration Status', registration.status || 'Cancelled')}
                  ${buildDetailRowHtml(
                    ['Refunded', 'Refund Pending'].includes(registration.paymentStatus) ? 'Refund Status' : 'Payment Status',
                    refundStatus
                  )}
                  ${hasEventDate(registration) ? buildDetailRowHtml('Event Date', formatEventDate(registration.eventDate)) : ''}
                  ${buildDetailRowHtml('Amount', formatCurrency(registration.amountPaid || registration.amountDue || 0))}
                  ${registration.squareRefundId ? buildDetailRowHtml('Square Refund ID', registration.squareRefundId) : ''}
                </section>
                ${contactHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:18px 28px;background:#225c56;color:#fffaf5;">
                <p style="margin:0;color:#fffaf5;font-size:13px;line-height:1.5;">The Village Quilters, Inc.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function buildRefundNotificationText({ coordinatorContact, registration, squareRefund }) {
  const isRefundCancellation = ['Refunded', 'Refund Pending'].includes(registration.paymentStatus);

  return [
    'The Village Quilters, Inc. Registration Cancelled',
    '',
    `Hello ${registration.name || registration.email},`,
    '',
    isRefundCancellation
      ? 'Your registration has been cancelled. The payment refund status is shown below.'
      : 'Your registration has been cancelled. Current payment details are shown below.',
    '',
    `Event: ${registration.eventTitle || registration.eventType || 'Event'}`,
    `Registration Status: ${registration.status || 'Cancelled'}`,
    `${isRefundCancellation ? 'Refund Status' : 'Payment Status'}: ${getRefundStatusText(registration, squareRefund)}`,
    hasEventDate(registration) ? `Event Date: ${formatEventDate(registration.eventDate)}` : '',
    `Amount: ${formatCurrency(registration.amountPaid || registration.amountDue || 0)}`,
    registration.squareRefundId ? `Square Refund ID: ${registration.squareRefundId}` : '',
    ...buildCoordinatorContactText(coordinatorContact)
  ].filter((line) => line !== '').join('\n');
}

function getRefundStatusText(registration, squareRefund) {
  if (registration.paymentStatus === 'Refund Pending') {
    return squareRefund?.status
      ? `Refund submitted to Square. Square status: ${squareRefund.status}.`
      : 'Refund submitted and pending completion.';
  }

  if (registration.paymentStatus === 'Refunded') {
    return squareRefund?.status
      ? `Refund completed. Square status: ${squareRefund.status}.`
      : 'Refund recorded.';
  }

  if (registration.paymentStatus === 'No Charge') {
    return 'No payment was charged for this registration.';
  }

  if (['Pending', 'Waived', 'Failed'].includes(registration.paymentStatus)) {
    return `Payment status: ${registration.paymentStatus}.`;
  }

  return registration.paymentStatus || 'Refund status unavailable';
}

async function getCoordinatorContact(db, areaId) {
  const snapshot = await db.collection('coordinatorAssignments').doc(areaId).get();

  if (!snapshot.exists) {
    return { email: '', name: '' };
  }

  const assignment = snapshot.data();

  if (assignment.isActive === false) {
    return { email: '', name: '' };
  }

  return {
    email: cleanText(assignment.contactEmailOverride || assignment.assignedUserEmail),
    name: cleanText(assignment.assignedUserName)
  };
}

function buildCoordinatorContactHtml(contact = {}) {
  const name = cleanText(contact.name);
  const email = cleanText(contact.email);

  if (!name && !email) {
    return '';
  }

  return `
                <section style="margin:0 0 18px;padding:16px;border:1px solid #d6e3df;background:#f2f8f6;">
                  <h2 style="margin:0 0 8px;color:#225c56;font-size:17px;line-height:1.3;">For questions contact:</h2>
                  ${name ? `<p style="margin:0 0 6px;font-size:15px;line-height:1.45;"><strong style="color:#1d2927;">Name:</strong> ${escapeHtml(name)}</p>` : ''}
                  ${email ? `<p style="margin:0;font-size:15px;line-height:1.45;"><strong style="color:#1d2927;">Email:</strong> <a href="mailto:${escapeHtml(email)}" style="color:#225c56;font-weight:700;">${escapeHtml(email)}</a></p>` : ''}
                </section>`;
}

function buildCoordinatorContactText(contact = {}) {
  const name = cleanText(contact.name);
  const email = cleanText(contact.email);

  if (!name && !email) {
    return [];
  }

  return [
    '',
    'For questions contact:',
    name ? `Name: ${name}` : '',
    email ? `Email: ${email}` : ''
  ].filter(Boolean);
}

export function getEmailInstructionArea(eventType) {
  if (['Class (Half Day)', 'Class (Full Day)', 'Class (Half-Day)', 'Class (Full-Day)', 'Lecture', 'Retreat'].includes(eventType)) {
    return { areaId: 'programs', areaLabel: 'Programs' };
  }

  if (eventType === 'Workshop') {
    return { areaId: 'workshops', areaLabel: 'Workshops' };
  }

  if (eventType === 'Challenges') {
    return { areaId: 'challenges', areaLabel: 'Challenges' };
  }

  // COORDINATOR_ASSIGNMENT_AREAS and EMAIL_INSTRUCTION_AREAS have both carried
  // a 'membership' area since before the Membership event type existed, the
  // first of them declaring coveredTypes: ['Membership']. Without this line
  // the mapping stopped short of them: a membership signup fell through to
  // Programs, so the Membership instruction box and the Membership
  // coordinator assignment were both configured and both unreachable.
  if (eventType === 'Membership') {
    return { areaId: 'membership', areaLabel: 'Membership' };
  }

  return { areaId: 'programs', areaLabel: 'Programs' };
}

function buildDetailRowHtml(label, value) {
  return `<p style="margin:0 0 8px;font-size:15px;line-height:1.45;"><strong style="color:#1d2927;">${escapeHtml(label)}:</strong> ${escapeHtml(value || '')}</p>`;
}

// A challenge runs over a season rather than on a day, and a membership signup
// does not happen on a day at all, so neither has a date - printing "Date TBD"
// implies one is still coming. Any other type with a missing date does still
// keep the row, where TBD is accurate.
export function hasEventDate(registration) {
  return !['Challenges', 'Membership'].includes(registration.eventType);
}

function formatEventDate(value) {
  if (!value) {
    return 'Date TBD';
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-');
    return `${month}/${day}/${year}`;
  }

  const parsed = new Date(value);

  return Number.isNaN(parsed.getTime())
    ? value
    : new Intl.DateTimeFormat('en-US', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      }).format(parsed);
}

function formatCurrency(value) {
  return new Intl.NumberFormat('en-US', {
    currency: 'USD',
    style: 'currency'
  }).format(Number(value || 0));
}

function getAppOrigin() {
  return process.env.APP_ORIGIN
    || process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    || process.env.VERCEL_URL && `https://${process.env.VERCEL_URL}`
    || 'https://vq-event-management.vercel.app';
}

function withTimeout(promise, timeoutMs, timeoutMessage) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    })
  ]);
}

// `before` is the registration snapshot from immediately before it was
// cancelled - only a registration that was actually holding a seat (a plain
// Registered/Pending Payment registration, or a Waitlisted one with an
// active offer) frees one up worth re-offering.
async function promoteFromWaitlistIfSeatFreed(db, before) {
  if (!isSeatHoldingRegistration(before) || !before.eventId) {
    return;
  }

  await withTimeout(
    (async () => {
      const eventSnap = await db.collection('events').doc(before.eventId).get();

      if (eventSnap.exists) {
        await createNextWaitlistOffer(db, { id: eventSnap.id, ...eventSnap.data() });
      }
    })(),
    4000,
    'Waitlist offer creation timed out'
  ).catch((error) => {
    console.error('Waitlist offer creation failed', error);
  });
}

function getBearerToken(request) {
  const authHeader = request.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : '';
}

function canUpdateRegistrationPayments(actorProfile) {
  if (actorProfile.status !== 'Active') {
    return false;
  }

  if (actorProfile.role === 'Super User') {
    return true;
  }

  return actorProfile.role === 'Admin'
    && (
      actorProfile.permissions?.viewRegistrations === true
      || actorProfile.permissions?.managePayments === true
    );
}

function sanitizePaymentUpdate(payload, registration) {
  const paymentMethod = PAYMENT_METHODS.includes(payload.paymentMethod)
    ? payload.paymentMethod
    : '';
  const paymentStatus = PAYMENT_STATUSES.includes(payload.paymentStatus)
    ? payload.paymentStatus
    : 'Pending';
  const paymentNote = cleanText(payload.paymentNote);
  const isPaidPayment = registration?.paymentStatus === 'Paid';

  if (isPaidPayment) {
    if (paymentStatus === 'Paid') {
      return {
        amountPaid: Number(registration.amountPaid || 0),
        paymentMethod: registration.paymentMethod === 'None' ? '' : registration.paymentMethod || '',
        paymentNote: registration.paymentNote || '',
        paymentStatus: 'Paid'
      };
    }

    if (paymentStatus !== 'Refunded') {
      throw new Error('Paid registrations can only be marked refunded.');
    }

    if (!paymentNote) {
      throw new Error('Enter refund details: when, who approved it, and why.');
    }

    return {
      amountPaid: Number(registration.amountPaid || 0),
      paymentMethod: registration.paymentMethod === 'None' ? '' : registration.paymentMethod || '',
      paymentNote,
      paymentStatus: 'Refunded'
    };
  }

  if (paymentStatus === 'Pending') {
    return {
      amountPaid: 0,
      paymentMethod: '',
      paymentNote,
      paymentStatus: 'Pending'
    };
  }

  if (paymentStatus === 'No Charge') {
    if (Number(registration.amountDue || 0) > 0) {
      throw new Error('No Charge can only be used for registrations with no amount due.');
    }

    return {
      amountPaid: 0,
      paymentMethod: '',
      paymentNote,
      paymentStatus: 'No Charge'
    };
  }

  if (paymentStatus === 'Waived') {
    return {
      amountPaid: 0,
      paymentMethod: 'Comped',
      paymentNote,
      paymentStatus: 'Waived'
    };
  }

  if (paymentStatus === 'Refunded') {
    if (!paymentNote) {
      throw new Error('Enter refund details: when, who approved it, and why.');
    }

    return {
      amountPaid: Number(registration.amountPaid || 0),
      paymentMethod: registration.paymentMethod === 'None' ? '' : registration.paymentMethod || '',
      paymentNote,
      paymentStatus: 'Refunded'
    };
  }

  if (paymentStatus === 'Paid') {
    if (!['Cash', 'Check'].includes(paymentMethod)) {
      throw new Error('Manual paid registrations must use Cash or Check.');
    }

    const amountPaid = Number(payload.amountPaid || 0);

    if (amountPaid <= 0) {
      throw new Error('Enter the amount received for a cash or check payment.');
    }

    return {
      amountPaid,
      paymentMethod,
      paymentNote,
      paymentStatus: 'Paid'
    };
  }

  return {
    amountPaid: Number(payload.amountPaid || 0),
    paymentMethod,
    paymentNote,
    paymentStatus
  };
}

function buildPaymentRecord({
  actorProfile,
  actorUid,
  before,
  paymentId,
  paymentUpdate,
  registrationId,
  squareRefund,
  statusUpdate
}) {
  const squareRefundId = squareRefund?.id || '';

  return {
    amount: Number(paymentUpdate.amountPaid || 0),
    amountDue: Number(before.amountDue || 0),
    createdBy: actorProfile.userId || actorUid,
    createdByEmail: actorProfile.email || '',
    createdByName: actorProfile.name || actorProfile.email || 'Unknown Admin',
    createdDate: FieldValue.serverTimestamp(),
    entityId: registrationId,
    entityType: 'Registration',
    eventId: before.eventId || '',
    method: paymentUpdate.paymentMethod || '',
    note: squareRefundId
      ? `${paymentUpdate.paymentNote || ''} Square refund id: ${squareRefundId}.`.trim()
      : paymentUpdate.paymentNote || '',
    paymentId,
    processor: paymentUpdate.paymentMethod === 'Online' ? 'Square' : 'Manual',
    registrationId,
    registrationStatus: statusUpdate.status || before.status || '',
    squareRefundId,
    squareTransactionId: before.squareTransactionId || squareRefund?.payment_id || '',
    status: paymentUpdate.paymentStatus || 'Pending',
    userId: before.userId || '',
    updatedRegistrationSnapshot: {
      amountPaid: Number(paymentUpdate.amountPaid || 0),
      paymentMethod: paymentUpdate.paymentMethod || '',
      paymentStatus: paymentUpdate.paymentStatus || 'Pending',
      status: statusUpdate.status || before.status || ''
    }
  };
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function parseServiceAccountJson(serviceAccountJson) {
  const trimmed = String(serviceAccountJson || '').trim();

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    try {
      return JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
    } catch {
      throw new Error(`Unable to parse FIREBASE_SERVICE_ACCOUNT_JSON: ${error.message}`);
    }
  }
}
