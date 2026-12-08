import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import {
  getExternalRegistrationUrl,
  getRegistrationWindowState,
  isWaitlistEnabled
} from '../shared/registrationWindow.js';
import { getEventCostOn, isMembershipEvent } from '../shared/membershipDues.js';
import {
  getMembershipAddressErrors,
  getMembershipAnswerErrors,
  getMembershipPhoneTypeLabel,
  getMembershipRenewalTypeLabel,
  getMembershipVeteranLabel,
  sanitizeMembershipAnswers
} from '../shared/membershipQuestions.js';
import { getMembershipSettings, getRequireMembershipCheck } from './_lib/membership-settings.js';
import { syncEventRegistrantNames } from './_lib/event-registrant-names.js';
import {
  getManualSignupCount,
  syncEventRegistrationSheet
} from './_lib/event-registration-sheet.js';
import {
  activatePaidMembership,
  revertRefundedMembership
} from './_lib/membership-activation.js';
import { initializeAdminApp } from './_lib/public-event-feed.js';
import { verifyFirebaseIdToken } from './_lib/firebase-token.js';
import { enforceRateLimit } from './_lib/rate-limit.js';
import {
  getTimestampMillis,
  generateRegistrationToken,
  hashVerificationSecret,
  normalizeEmail,
  verificationSecretsMatch
} from './_lib/registration-verification.js';
import { applyMemberDirectorySync } from './_lib/member-directory-profile.js';
import { isServiceAccount } from '../shared/profileTags.js';
import {
  describePossibleMemberRecords,
  findPossibleMemberRecords
} from './_lib/member-match.js';
// The only server-side source of the permission key set - api/ cannot import
// src/data/userRoles.js, and a third copy of that list is a third place to
// forget when a permission is added.
import { getPermissionsForRole } from './admin-update-user-profile.js';
import {
  PAYMENT_RESERVATION_EXPIRATION_MS,
  computeRegistrationSummary,
  resolveAssumedPaymentAtEvent,
  getInitialPaymentStatus,
  getInitialRegistrationStatus,
  getReservationExpiryMillis,
  hasActiveWaitlistOffer,
  hasAvailableSeat,
  isActiveReservation,
  isCashCheckPaymentAllowed,
  isSeatHoldingRegistration,
  reservationMatchesRequest,
  resolveAdminCollectedPayment
} from './_lib/registration-capacity.js';
import {
  createNextWaitlistOffer,
  expireStaleWaitlistOffers,
  waitlistOfferTokenMatches
} from './_lib/waitlist.js';
import { sweepPendingSquareRefunds } from './_lib/square-refund-sweep.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');

  // Vercel Cron always invokes via GET. Handled ahead of the POST-only gate
  // below since this is the only action Vercel itself ever calls this way -
  // everything else on this endpoint remains POST.
  if (request.method === 'GET') {
    await handleDailyCronRequest(request, response);
    return;
  }

  if (request.method !== 'POST') {
    response.setHeader('Allow', 'GET, POST');
    response.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  try {
    const app = initializeAdminApp();
    const db = getFirestore();

    if (request.body?.action === 'claimWaitlistOffer') {
      await enforceRateLimit(db, {
        limit: 20,
        message: 'Too many waitlist claim attempts.',
        request,
        scope: 'waitlist-claim-ip',
        windowMs: 10 * 60 * 1000
      });
      await handleClaimWaitlistOffer(request, response, db);
      return;
    }

    if (request.body?.action === 'declineWaitlistOffer') {
      await enforceRateLimit(db, {
        limit: 20,
        message: 'Too many waitlist requests.',
        request,
        scope: 'waitlist-decline-ip',
        windowMs: 10 * 60 * 1000
      });
      await handleDeclineWaitlistOffer(request, response, db);
      return;
    }

    if (request.body?.action === 'passWaitlistOffer') {
      await enforceRateLimit(db, {
        limit: 40,
        message: 'Too many waitlist requests.',
        request,
        scope: 'waitlist-pass-ip',
        windowMs: 10 * 60 * 1000
      });
      await handlePassWaitlistOffer(request, response, db, app.options.projectId);
      return;
    }

    if (request.body?.action === 'manuallyPromoteWaitlisted') {
      await enforceRateLimit(db, {
        limit: 40,
        message: 'Too many waitlist promotion requests.',
        request,
        scope: 'waitlist-promote-ip',
        windowMs: 10 * 60 * 1000
      });
      await handleManuallyPromoteWaitlisted(request, response, db, app.options.projectId);
      return;
    }

    if (request.body?.action === 'squareConfig') {
      await enforceRateLimit(db, {
        limit: 120,
        message: 'Too many payment setup requests.',
        request,
        scope: 'square-config-ip',
        windowMs: 10 * 60 * 1000
      });
      response.status(200).json(await getSquarePaymentConfig(db));
      return;
    }

    if (request.body?.action === 'sendMembershipConfirmation') {
      await enforceRateLimit(db, {
        limit: 6,
        message: 'Too many membership confirmation email requests.',
        request,
        scope: 'membership-confirmation-email-ip',
        windowMs: 60 * 60 * 1000
      });
      await handleMembershipConfirmationRequest(request, response, db, app.options.projectId);
      return;
    }

    if (request.body?.action === 'beginSquareReservation') {
      const payload = sanitizeRegistrationPayload(request.body || {});
      await enforceRegistrationRateLimit(db, request, 'beginSquareReservation', payload);
      const authorization = await authorizeRegistrationRequest(
        request,
        payload,
        app.options.projectId
      );
      const reservation = await beginSquarePaymentReservation(db, payload, authorization);

      response.status(200).json(reservation);
      return;
    }

    if (request.body?.action === 'releaseReservation') {
      await enforceRateLimit(db, {
        limit: 40,
        message: 'Too many requests.',
        request,
        scope: 'release-reservation-ip',
        windowMs: 10 * 60 * 1000
      });
      await releaseReservation(db, request.body || {});
      response.status(200).json({ ok: true });
      return;
    }

    const isAdminRegister = request.body?.action === 'adminRegister';
    const payload = sanitizeRegistrationPayload(request.body || {});
    await enforceRegistrationRateLimit(db, request, 'submitRegistration', payload);

    if (!payload.eventId) {
      response.status(400).json({ error: 'Select an event before registering.' });
      return;
    }

    const contactError = getContactDetailsError(payload, isAdminRegister);

    if (contactError) {
      response.status(400).json({ error: contactError });
      return;
    }

    // An admin registration with no profileUserId is the walk-in a coordinator
    // takes at the door: somebody the guild has no record for yet. v1 refused
    // it outright, which left the coordinators no way to record one at all -
    // the whole point of putting them on the system rather than on paper.
    //
    // The question that refusal sidestepped - whether an admin may accept the
    // guild's terms on a stranger's behalf - is answered in
    // createRegistration instead, where the event type is known: no, so a
    // Membership signup still has to be completed by the member. Everything
    // else needs only a name and an email, which getContactDetailsError above
    // already requires.

    const authorization = isAdminRegister
      ? await authorizeAdminRegistrationRequest(request, db, app.options.projectId)
      : await authorizeRegistrationRequest(request, payload, app.options.projectId);

    if (isAdminRegister) {
      // Separate from the target-scoped limiter above, which is keyed on
      // email/eventId/profileUserId: this one is keyed on the admin's own
      // uid, so one admin session cannot loop through many different
      // members quickly, regardless of which member or event each request
      // targets.
      await enforceRateLimit(db, {
        keyParts: [authorization.actorUserId],
        limit: 30,
        message: 'Too many admin-initiated registrations.',
        scope: 'admin-register-actor',
        windowMs: 10 * 60 * 1000
      });
    }

    const result = await createRegistration(db, payload, authorization);

    // One place for the whole create path: createRegistration returns through
    // several branches (waitlisted, cash/check, paid online, payment failure
    // recovery) and the rebuild is a full one, so doing it here once covers
    // every branch rather than needing a call in each.
    await syncEventRegistrantNames(db, payload.eventId);
    await syncEventRegistrationSheet(db, payload.eventId);
    // Paying the dues is what makes somebody a member, so a membership whose
    // money has arrived activates the profile. One call covers both ways that
    // can have happened by now: an admin collecting cash at signup, which
    // lands Paid in the transaction above, and a card payment, which
    // createRegistration takes and finalizes before it returns. A registrant
    // who chose to pay later is not paid yet and is activated by Payment
    // Review instead, through the same function.
    await activatePaidMembership(db, result.registrationId);
    await revertRefundedMembership(db, result.registrationId);
    const confirmationContext = result.confirmationContext;

    delete result.confirmationContext;

    if (confirmationContext) {
      await withTimeout(
        sendRegistrationConfirmationEmail(db, confirmationContext),
        4000,
        'Registration confirmation email timed out'
      ).catch((emailError) => {
        console.error('Registration confirmation email failed', emailError);
      });

      await withTimeout(
        sendCoordinatorRegistrationEmail(db, confirmationContext),
        4000,
        'Coordinator registration notification email timed out'
      ).catch((emailError) => {
        console.error('Coordinator registration notification email failed', emailError);
      });

      if (confirmationContext.profileReactivated) {
        await withTimeout(
          sendMembershipConfirmationEmail(db, {
            kind: 'reactivation',
            profile: confirmationContext.profile
          }),
          4000,
          'Membership reactivation confirmation email timed out'
        ).catch((emailError) => {
          console.error('Membership reactivation confirmation email failed', emailError);
        });
      }
    }

    response.status(200).json(result);
  } catch (error) {
    response.status(error.statusCode || 500).json({
      error: error.message || 'Registration could not be completed.'
    });
  }
}

// The one daily cron Vercel calls, and now it does two unrelated jobs. Kept
// on one schedule rather than adding a second entry because the Hobby plan
// caps both cron entries and API functions, and because neither sweep is
// urgent to the minute.
//
// The refund sweep runs even if the waitlist sweep throws, and the response
// reports both. A pair of sweeps where one failure silently cancels the other
// is the kind of thing that only shows up as "why is this still pending".
async function handleDailyCronRequest(request, response) {
  const cronSecret = process.env.CRON_SECRET || '';
  const authHeader = request.headers.authorization || '';

  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    response.status(401).json({ error: 'Unauthorized.' });
    return;
  }

  let waitlist = null;
  let refunds = null;
  const errors = [];

  try {
    initializeAdminApp();
    const db = getFirestore();

    try {
      waitlist = await expireStaleWaitlistOffers(db);
    } catch (error) {
      console.error('Waitlist cron sweep failed', error);
      errors.push(`waitlist: ${error.message || 'sweep failed'}`);
    }

    try {
      refunds = await sweepPendingSquareRefunds(db);
    } catch (error) {
      console.error('Square refund cron sweep failed', error);
      errors.push(`refunds: ${error.message || 'sweep failed'}`);
    }
  } catch (error) {
    console.error('Daily cron sweep could not start', error);
    response.status(error.statusCode || 500).json({
      error: error.message || 'Daily cron sweep failed.'
    });
    return;
  }

  response.status(errors.length ? 500 : 200).json({
    ok: errors.length === 0,
    ...(waitlist || {}),
    refunds: refunds
      ? {
          checked: refunds.checked,
          completed: refunds.completed,
          errors: refunds.errors,
          stillPending: refunds.stillPending
        }
      : null,
    ...(errors.length ? { errors } : {})
  });
}

async function handleClaimWaitlistOffer(request, response, db) {
  const registrationId = cleanText(request.body?.registrationId);
  const token = cleanText(request.body?.token);
  const squarePaymentToken = cleanText(request.body?.squarePaymentToken);
  const confirmed = request.body?.confirmed === true;

  if (!registrationId || !token) {
    throw httpError(400, 'This claim link is invalid.');
  }

  const registrationRef = db.collection('registrations').doc(registrationId);
  const registrationSnap = await registrationRef.get();

  if (!registrationSnap.exists) {
    throw httpError(404, 'This offer is no longer available.');
  }

  const registration = { id: registrationSnap.id, ...registrationSnap.data() };
  const offerValid = registration.status === 'Waitlisted'
    && hasActiveWaitlistOffer(registration)
    && waitlistOfferTokenMatches(registrationId, token, registration.waitlistOfferTokenHash);

  if (!offerValid) {
    throw httpError(400, 'This offer is no longer available. It may have expired or already been claimed by someone else.');
  }

  const requiresPayment = Boolean(registration.eventPaymentRequired)
    && registration.paymentPreference !== 'cash-check-later';

  // Neither branch finalizes anything on a bare lookup: a paid claim always
  // needs a real Square token, and a free/cash-check claim only finalizes
  // once the member has explicitly confirmed - a page load alone (e.g. an
  // email client's link-preview bot) must never be enough to claim a spot.
  if ((requiresPayment && !squarePaymentToken) || (!requiresPayment && !confirmed)) {
    response.status(200).json({
      amountDue: registration.amountDue,
      claimed: false,
      eventTitle: registration.eventTitle,
      paymentRequired: requiresPayment
    });
    return;
  }

  if (requiresPayment) {
    const squarePayment = await createSquarePayment({
      amountDue: registration.amountDue,
      eventTitle: registration.eventTitle,
      idempotencyKey: registrationId,
      registrationId,
      sourceId: squarePaymentToken
    });

    await finalizeWaitlistClaimPayment(db, registration, squarePayment);
  } else {
    await finalizeWaitlistClaimWithoutPayment(db, registration);
  }

  const eventSnap = await db.collection('events').doc(registration.eventId).get();

  if (eventSnap.exists) {
    const confirmationContext = {
      event: { id: eventSnap.id, ...eventSnap.data() },
      registration: { ...registration, status: 'Registered' }
    };

    await withTimeout(
      sendRegistrationConfirmationEmail(db, confirmationContext),
      4000,
      'Waitlist claim confirmation email timed out'
    ).catch((emailError) => {
      console.error('Waitlist claim confirmation email failed', emailError);
    });

    // Claiming a waitlist seat IS a registration, so the coordinator hears
    // about it the same way they hear about any other one. Until now this was
    // the one route onto an event roster that notified nobody but the member:
    // someone could join a class through the waitlist and the coordinator
    // planning supplies for it would never be told.
    await withTimeout(
      sendCoordinatorRegistrationEmail(db, confirmationContext),
      4000,
      'Waitlist claim coordinator notification email timed out'
    ).catch((emailError) => {
      console.error('Waitlist claim coordinator notification email failed', emailError);
    });
  }

  response.status(200).json({ claimed: true });
}

async function finalizeWaitlistClaimWithoutPayment(db, registration) {
  const batch = db.batch();

  batch.update(db.collection('registrations').doc(registration.id), {
    claimedDate: FieldValue.serverTimestamp(),
    status: 'Registered',
    waitlistOfferedAt: FieldValue.delete(),
    waitlistOfferExpiresAt: FieldValue.delete(),
    waitlistOfferTokenHash: FieldValue.delete()
  });
  batch.set(db.collection('auditLogs').doc(), {
    action: 'ClaimWaitlistOffer',
    actorEmail: registration.email,
    actorName: registration.name,
    actorRole: 'Registrant',
    actorUserId: registration.userId || '',
    after: { status: 'Registered' },
    before: { status: 'Waitlisted' },
    createdDate: FieldValue.serverTimestamp(),
    entityId: registration.id,
    entityType: 'Registration',
    summary: `${registration.name} claimed their waitlist spot for "${registration.eventTitle}"`
  });

  await batch.commit();
  await syncEventRegistrantNames(db, registration.eventId);
  await syncEventRegistrationSheet(db, registration.eventId);
}

// Payment failures never reach here - createSquarePayment throws before any
// write happens, so a declined card simply leaves the registration
// Waitlisted with its offer (and claim window) untouched, free to retry.
async function finalizeWaitlistClaimPayment(db, registration, squarePayment) {
  const paymentSnapshot = await db.collection('payments')
    .where('registrationId', '==', registration.id)
    .limit(1)
    .get();
  const squareTransactionId = squarePayment.id || '';
  const batch = db.batch();

  batch.update(db.collection('registrations').doc(registration.id), {
    amountPaid: registration.amountDue,
    claimedDate: FieldValue.serverTimestamp(),
    paymentMethod: 'Online',
    paymentNote: 'Paid online through Square.',
    paymentPreference: 'online',
    paymentStatus: 'Paid',
    paymentUpdatedDate: FieldValue.serverTimestamp(),
    squareTransactionId,
    status: 'Registered',
    waitlistOfferedAt: FieldValue.delete(),
    waitlistOfferExpiresAt: FieldValue.delete(),
    waitlistOfferTokenHash: FieldValue.delete()
  });

  if (!paymentSnapshot.empty) {
    batch.update(paymentSnapshot.docs[0].ref, {
      amount: registration.amountDue,
      method: 'Online',
      note: 'Paid online through Square.',
      processor: 'Square',
      registrationStatus: 'Registered',
      squareTransactionId,
      status: 'Paid',
      updatedRegistrationSnapshot: {
        amountPaid: registration.amountDue,
        paymentMethod: 'Online',
        paymentPreference: 'online',
        paymentStatus: 'Paid',
        squareTransactionId,
        status: 'Registered'
      }
    });
  }

  batch.set(db.collection('auditLogs').doc(), {
    action: 'Pay',
    actorEmail: registration.email,
    actorName: registration.name,
    actorRole: 'Registrant',
    actorUserId: registration.userId || '',
    after: { paymentStatus: 'Paid', squareTransactionId, status: 'Registered' },
    before: { paymentStatus: registration.paymentStatus, status: 'Waitlisted' },
    createdDate: FieldValue.serverTimestamp(),
    entityId: registration.id,
    entityType: 'Registration',
    summary: `${registration.name} paid online to claim their waitlist spot for "${registration.eventTitle}"`
  });

  await batch.commit();
  await syncEventRegistrantNames(db, registration.eventId);
  await syncEventRegistrationSheet(db, registration.eventId);
}

// A member turning the seat down, from the link in their own offer email -
// authorized by that link's token exactly as claiming is, with no sign-in.
//
// Worth having its own route rather than leaving them to ignore the email:
// an ignored offer ties the seat up for the whole claim window plus however
// long it takes the daily sweep to come round, while a declined one frees it
// in seconds. That gap is the entire reason this exists.
async function handleDeclineWaitlistOffer(request, response, db) {
  const registrationId = cleanText(request.body?.registrationId);
  const token = cleanText(request.body?.token);

  if (!registrationId || !token) {
    throw httpError(400, 'This link is invalid.');
  }

  const registrationSnap = await db.collection('registrations').doc(registrationId).get();

  if (!registrationSnap.exists) {
    throw httpError(404, 'This offer is no longer available.');
  }

  const registration = { id: registrationSnap.id, ...registrationSnap.data() };
  const offerValid = registration.status === 'Waitlisted'
    && hasActiveWaitlistOffer(registration)
    && waitlistOfferTokenMatches(registrationId, token, registration.waitlistOfferTokenHash);

  if (!offerValid) {
    throw httpError(400, 'This offer is no longer available. It may have expired or already been claimed by someone else.');
  }

  await releaseWaitlistOffer(db, registration, {
    actorEmail: registration.email,
    actorName: registration.name,
    actorRole: 'Registrant',
    actorUserId: registration.userId || '',
    auditAction: 'DeclineWaitlistOffer',
    summary: `${registration.name} declined their waitlist offer for "${registration.eventTitle}"`
  });

  response.status(200).json({ declined: true });
}

// The same act, recorded by an admin on the member's behalf - the coordinator
// rings the person whose offer is outstanding, hears "not this one", and says
// so here rather than having to cancel the registration and hope the side
// effect does the right thing.
//
// Deliberately NOT a reordering of the queue. Someone who turns down a seat on
// this event has turned down the only thing this event's waitlist is for, so
// "pass" and "decline" are the same operation and share one implementation.
async function handlePassWaitlistOffer(request, response, db, projectId) {
  const actorProfile = await authorizeWaitlistManager(request, db, projectId);
  const registrationId = cleanText(request.body?.registrationId);

  if (!registrationId) {
    throw httpError(400, 'Registration ID is required.');
  }

  const registrationSnap = await db.collection('registrations').doc(registrationId).get();

  if (!registrationSnap.exists) {
    throw httpError(404, 'Registration record could not be found.');
  }

  const registration = { id: registrationSnap.id, ...registrationSnap.data() };

  // Gated on there being a live offer, not merely on being waitlisted: with no
  // outstanding offer there is no seat to pass on, and running this would
  // silently drop someone off the waitlist for nothing.
  if (registration.status !== 'Waitlisted' || !hasActiveWaitlistOffer(registration)) {
    throw httpError(400, 'This registration has no offer outstanding to pass on.');
  }

  await releaseWaitlistOffer(db, registration, {
    actorEmail: actorProfile.email || '',
    actorName: actorProfile.name || actorProfile.email || 'Unknown Admin',
    actorRole: actorProfile.role || '',
    actorUserId: actorProfile.userId || '',
    auditAction: 'PassWaitlistOffer',
    summary: `${actorProfile.name || 'An admin'} passed ${registration.name}'s waitlist offer for "${registration.eventTitle}" to the next person`
  });

  response.status(200).json({ passed: true });
}

// Takes the seat back off a declined offer and hands it straight to the next
// person, rather than leaving it for the daily sweep.
//
// The registration is Cancelled rather than returned to the waitlist. A
// waitlist belongs to one event, so turning down its seat is turning down the
// only thing being queued for - leaving them Waitlisted would make them the
// front of the queue again on the very next opening, which is not what either
// a member clicking "No thanks" or an admin recording one means.
async function releaseWaitlistOffer(db, registration, audit) {
  const batch = db.batch();

  batch.update(db.collection('registrations').doc(registration.id), {
    status: 'Cancelled',
    waitlistDeclinedDate: FieldValue.serverTimestamp(),
    waitlistOfferedAt: FieldValue.delete(),
    waitlistOfferExpiresAt: FieldValue.delete(),
    waitlistOfferTokenHash: FieldValue.delete()
  });
  batch.set(db.collection('auditLogs').doc(), {
    action: audit.auditAction,
    actorEmail: audit.actorEmail,
    actorName: audit.actorName,
    actorRole: audit.actorRole,
    actorUserId: audit.actorUserId,
    after: { status: 'Cancelled' },
    before: { status: 'Waitlisted' },
    createdDate: FieldValue.serverTimestamp(),
    entityId: registration.id,
    entityType: 'Registration',
    summary: audit.summary
  });

  await batch.commit();
  await syncEventRegistrantNames(db, registration.eventId);
  await syncEventRegistrationSheet(db, registration.eventId);

  // Non-fatal: the decline itself has committed and the seat is already free,
  // so a failure here costs only the immediacy - the daily sweep still finds
  // this event and offers the seat on.
  const eventSnap = await db.collection('events').doc(registration.eventId).get();

  if (eventSnap.exists) {
    await withTimeout(
      createNextWaitlistOffer(db, { id: eventSnap.id, ...eventSnap.data() }),
      6000,
      'Next waitlist offer timed out'
    ).catch((offerError) => {
      console.error('Next waitlist offer failed', offerError);
    });
  }
}

// Shared by the two admin waitlist routes so they cannot drift on who is
// allowed to touch a waitlist.
async function authorizeWaitlistManager(request, db, projectId) {
  const idToken = getBearerToken(request);

  if (!idToken) {
    throw httpError(401, 'You must be signed in to manage the waitlist.');
  }

  let decodedToken;

  try {
    decodedToken = await verifyFirebaseIdToken(idToken, projectId);
  } catch {
    throw httpError(401, 'Your sign-in has expired. Please sign in again.');
  }

  const actorUserId = decodedToken.user_id || decodedToken.sub || decodedToken.uid || '';

  if (!actorUserId) {
    throw httpError(401, 'Invalid authorization token.');
  }

  const actorSnap = await db.collection('users').doc(actorUserId).get();
  const actorProfile = actorSnap.exists ? actorSnap.data() : {};

  if (!canManageWaitlist(actorProfile)) {
    throw httpError(403, 'This account cannot manage the waitlist.');
  }

  return { ...actorProfile, userId: actorUserId };
}

async function handleManuallyPromoteWaitlisted(request, response, db, projectId) {
  const actorProfile = await authorizeWaitlistManager(request, db, projectId);
  const actorUserId = actorProfile.userId;
  const registrationId = cleanText(request.body?.registrationId);

  if (!registrationId) {
    throw httpError(400, 'Registration ID is required.');
  }

  const registrationRef = db.collection('registrations').doc(registrationId);
  const registrationSnap = await registrationRef.get();

  if (!registrationSnap.exists) {
    throw httpError(404, 'Registration record could not be found.');
  }

  const registration = { id: registrationSnap.id, ...registrationSnap.data() };

  if (registration.status !== 'Waitlisted') {
    throw httpError(400, 'Only a waitlisted registration can be promoted.');
  }

  const batch = db.batch();

  batch.update(registrationRef, {
    claimedDate: FieldValue.serverTimestamp(),
    status: 'Registered',
    waitlistOfferedAt: FieldValue.delete(),
    waitlistOfferExpiresAt: FieldValue.delete(),
    waitlistOfferTokenHash: FieldValue.delete()
  });
  batch.set(db.collection('auditLogs').doc(), {
    action: 'ManuallyPromoteWaitlisted',
    actorEmail: actorProfile.email || '',
    actorName: actorProfile.name || actorProfile.email || 'Unknown Admin',
    actorRole: actorProfile.role || '',
    actorUserId,
    after: { status: 'Registered' },
    before: { status: 'Waitlisted' },
    createdDate: FieldValue.serverTimestamp(),
    entityId: registrationId,
    entityType: 'Registration',
    summary: `${actorProfile.name || 'An admin'} manually promoted ${registration.name} off the waitlist for "${registration.eventTitle}"`
  });

  await batch.commit();
  await syncEventRegistrantNames(db, registration.eventId);
  await syncEventRegistrationSheet(db, registration.eventId);

  response.status(200).json({ registrationId, status: 'Registered' });
}

// Phone is required of someone filling the form in themselves - they are
// typing their own details and can supply it. It is NOT required of an admin
// registering a matched member: that form shows the phone read-only from the
// stored profile and offers no way to enter one, so a member who never gave
// the guild a number made the registration impossible rather than merely
// incomplete. The gap is real - the guild does ring people - but it belongs
// in User Controls, which is where it can actually be fixed.
//
// Name and email stay required of both, because a registration record without
// them cannot be acted on at all: nothing to put on a roster, nowhere to send
// a confirmation.
export function getContactDetailsError(payload = {}, isAdminRegister = false) {
  if (!payload.name || !payload.email) {
    return 'Name and email are required.';
  }

  if (!isAdminRegister && !payload.phone) {
    return 'Name, email, and phone are required.';
  }

  return '';
}

export function canManageWaitlist(actorProfile) {
  if (!actorProfile || actorProfile.status !== 'Active') {
    return false;
  }

  if (actorProfile.role === 'Super User') {
    return true;
  }

  return actorProfile.role === 'Admin' && actorProfile.permissions?.manageWaitlist === true;
}

async function enforceRegistrationRateLimit(db, request, action, payload) {
  const tenMinutes = 10 * 60 * 1000;
  const oneHour = 60 * 60 * 1000;
  const targetKey = [
    payload.email,
    payload.eventId,
    payload.profileUserId
  ].filter(Boolean);

  if (action === 'beginSquareReservation') {
    await enforceRateLimit(db, {
      limit: 40,
      message: 'Too many seat hold requests.',
      request,
      scope: 'square-seat-reservation-ip',
      windowMs: tenMinutes
    });
    await enforceRateLimit(db, {
      keyParts: targetKey,
      limit: 8,
      message: 'Too many seat hold requests for this registration.',
      scope: 'square-seat-reservation-target',
      windowMs: tenMinutes
    });
    return;
  }

  await enforceRateLimit(db, {
    limit: 30,
    message: 'Too many registration submissions.',
    request,
    scope: 'registration-submit-ip',
    windowMs: tenMinutes
  });
  await enforceRateLimit(db, {
    keyParts: targetKey,
    limit: 6,
    message: 'Too many registration submissions for this event.',
    scope: 'registration-submit-target',
    windowMs: oneHour
  });
}

function withTimeout(promise, timeoutMs, timeoutMessage) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    })
  ]);
}

async function getSquarePaymentConfig(db) {
  const applicationId = process.env.SQUARE_APPLICATION_ID || '';
  const locationId = process.env.SQUARE_LOCATION_ID || '';
  const environment = process.env.SQUARE_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
  const expectedApplicationPrefix = environment === 'production'
    ? 'sq0idp-'
    : 'sandbox-sq0idb-';
  const configured = applicationId.startsWith(expectedApplicationPrefix)
    && locationId.length > 0
    && !locationId.includes('Square Developer Dashboard');
  const settings = await getPaymentSettings(db);
  const enableCardPayments = settings.enableCardPayments !== false;
  const enableApplePay = Boolean(settings.enableApplePay);
  const enableGooglePay = Boolean(settings.enableGooglePay);

  return {
    applicationId,
    enabled: configured && (enableCardPayments || enableApplePay || enableGooglePay),
    enableApplePay,
    enableCardPayments,
    enableGooglePay,
    environment,
    locationId,
    scriptUrl: environment === 'production'
      ? 'https://web.squarecdn.com/v1/square.js'
      : 'https://sandbox.web.squarecdn.com/v1/square.js'
  };
}

async function getPaymentSettings(db) {
  const snapshot = await db.collection('appSettings').doc('paymentSettings').get();

  if (!snapshot.exists) {
    return {
      enableApplePay: false,
      enableCardPayments: true,
      enableGooglePay: false
    };
  }

  return {
    enableApplePay: Boolean(snapshot.data().enableApplePay),
    enableCardPayments: snapshot.data().enableCardPayments !== false,
    enableGooglePay: Boolean(snapshot.data().enableGooglePay)
  };
}

async function createRegistration(db, payload, authorization) {
  const eventRef = db.collection('events').doc(payload.eventId);
  const registrationRef = db.collection('registrations').doc();
  const paymentRef = db.collection('payments').doc();
  const auditRef = db.collection('auditLogs').doc();
  const attemptRef = payload.idempotencyKey
    ? db.collection('registrationAttempts').doc(payload.idempotencyKey)
    : null;
  const { requireMembershipCheck, termsVersion: settingsTermsVersion } =
    await getMembershipSettings(db);
  // Outside the transaction on purpose: this is an HTTP call to Google, and a
  // transaction that retries would make it again. It is read here rather than
  // taken from the last sync so the seats a coordinator has filled by hand are
  // counted as they stand at this moment - see getManualSignupCount.
  const manualSeatCount = await getManualSignupCount(db, payload.eventId);

  const result = await db.runTransaction(async (transaction) => {
    const existingAttempt = attemptRef
      ? await getExistingRegistrationAttempt(transaction, db, attemptRef, payload)
      : null;

    if (existingAttempt) {
      return existingAttempt;
    }

    const verificationChallenge = authorization.kind === 'email-code'
      ? await getVerificationChallenge(transaction, db, payload, authorization)
      : null;
    const eventSnap = await transaction.get(eventRef);

    if (!eventSnap.exists) {
      throw httpError(404, 'This event is no longer available.');
    }

    const event = { id: eventSnap.id, ...eventSnap.data() };
    const profile = payload.profileUserId
      ? await getProfileById(transaction, db, payload.profileUserId, payload.email)
      : await findUserProfileByEmail(db, payload.email);
    const membershipStatus = getMembershipStatus(profile);
    const profileStatus = getProfileStatus(profile);

    if (authorization.kind === 'firebase' && profile) {
      const profileUserId = profile.userId || profile.id;

      if (profileUserId !== authorization.userId) {
        throw httpError(403, 'The signed-in account is not linked to this member profile.');
      }
    }

    validateRegistrationEligibility(event, {
      adminRegistration: authorization.kind === 'admin',
      membershipStatus,
      profile,
      profileStatus,
      reactivateProfile: payload.reactivateProfile,
      requireMembershipCheck
    });

    if (profile && payload.reactivateProfile && profileStatus !== 'Active') {
      validateReactivationTerms(payload);
    }

    const existingSnapshot = await transaction.get(
      db.collection('registrations').where('eventId', '==', payload.eventId)
    );
    const existingRegistrations = existingSnapshot.docs.map((docSnapshot) => ({
      id: docSnapshot.id,
      ...docSnapshot.data()
    }));
    const alreadyRegistered = existingRegistrations.some((registration) =>
      ['Pending Payment', 'Registered', 'Waitlisted'].includes(registration.status)
        && (
          normalizeEmail(registration.email) === payload.email
          || (profile?.id && registration.userId === (profile.userId || profile.id))
        )
    );

    if (alreadyRegistered) {
      throw httpError(409, describeDuplicateRegistration(event));
    }

    // getEventCostOn, not event.cost: a Membership event is priced by the day
    // the member signs up. This and the reservation below are the two places
    // that decide what Square is actually told to charge, so they must agree -
    // validatePaymentReservation rejects the registration if they do not.
    const eventCost = getEventCostOn(event, { now: Date.now() });
    const isPaidEvent = Boolean(event.isPaid) && eventCost > 0;
    const payLaterByCashCheck = isPaidEvent && isCashCheckPaymentAllowed({
      allowCashCheckOverride: payload.allowCashCheckOverride,
      authorizationKind: authorization.kind,
      event,
      paymentPreference: payload.paymentPreference
    });

    // Defense in depth: the admin UI should never let this be reached (it
    // only offers cash/check, with or without the override above), but the
    // server must not rely on the client to enforce that - admin-initiated
    // registration has no card-entry path at all, so a paid event that ends
    // up neither event-supported nor admin-overridden cannot be completed
    // this way.
    if (authorization.kind === 'admin' && isPaidEvent && !payLaterByCashCheck) {
      throw httpError(400, 'This event requires online card payment, which admin-initiated registration does not support. Enable cash or check payment for this event, use the cash/check override, or have the member register themselves.');
    }

    const eventServiceFee = Number(event.serviceFee || 0);
    const amountDue = isPaidEvent ? eventCost + eventServiceFee : 0;
    // Every registration now takes a seat hold before this final submit,
    // regardless of payment type, so this always looks for one to exclude
    // from the capacity count and later mark consumed. Only a genuine
    // online-payment registration needs that hold to still be valid -
    // everyone else is a soft lookup (findMatchingReservation returns null
    // instead of throwing), since their seat is decided by the live capacity
    // check below either way.
    const requiresValidReservation = isPaidEvent && !payLaterByCashCheck;
    const reservationExpectation = { amountDue, email: payload.email, eventId: payload.eventId };
    const matchedReservation = requiresValidReservation
      ? await validatePaymentReservation(transaction, db, payload, reservationExpectation)
      : await findMatchingReservation(transaction, db, payload, reservationExpectation, {
        requireAmountMatch: false
      });
    const registeredCount = existingRegistrations.filter(
      (registration) => registration.status === 'Registered'
    ).length;
    const activeSeatCount = existingRegistrations.filter(
      (registration) => isSeatHoldingRegistration(registration)
    ).length;
    const activeReservationCount = await getActiveReservationCount(
      transaction,
      db,
      payload.eventId,
      Date.now(),
      matchedReservation?.id || payload.paymentReservationId
    );
    const hasCapacity = hasAvailableSeat({
      activeReservationCount,
      activeSeatCount,
      event,
      manualSeatCount
    });
    // Refused rather than queued. A Waitlisted row on an event with no
    // waitlist is a promise nothing in the app will keep: no offer is ever
    // made against it, so the member waits for a call that cannot come.
    if (!hasCapacity && !isWaitlistEnabled(event)) {
      throw httpError(409, 'This event is full and is not taking a waitlist.');
    }

    const status = getInitialRegistrationStatus({
      hasCapacity,
      isPaidEvent,
      payLaterByCashCheck,
      waitlistEnabled: isWaitlistEnabled(event)
    });
    // Only offered when the registration actually lands as 'Registered' - a
    // waitlisted registrant has not secured a seat to collect payment for.
    const adminCollectedPayment = status === 'Registered'
      ? resolveAdminCollectedPayment({
        authorizationKind: authorization.kind,
        payLaterByCashCheck,
        paymentMethod: payload.paymentReceivedMethod,
        paymentReceived: payload.paymentReceived
      })
      : null;
    // A Cash/Check Only event that collects at the door records the
    // registration as paid rather than leaving a debt nobody is tracking. An
    // admin who says they took the cash themselves still wins, since their
    // note names them.
    const assumedPayment = adminCollectedPayment
      ? null
      : resolveAssumedPaymentAtEvent({ event, isPaidEvent, status });
    const collectedPayment = adminCollectedPayment || assumedPayment;
    const paymentStatus = collectedPayment ? 'Paid' : getInitialPaymentStatus({ isPaidEvent });
    const requiresSquarePayment = isPaidEvent && status === 'Pending Payment' && !payLaterByCashCheck;

    if (requiresSquarePayment && !payload.squarePaymentToken) {
      throw httpError(400, 'Enter card payment details before submitting registration.');
    }

    const profileUpdates = payload.profileUpdates || {};
    const registrantFirstName = profileUpdates.firstName || profile?.firstName || getFirstName(payload.name);
    const registrantLastName = profileUpdates.lastName || profile?.lastName || getLastName(payload.name);
    const membershipRegistration = isMembershipEvent(event);
    // Resolved up here because two things need it: the check below that a
    // membership carries an address at all, and the profile created further
    // down for somebody who does not have one yet.
    //
    // Computed for every registration, not only a membership. A paid class
    // collects a billing address for the card, and for a registrant with no
    // profile that address used to be handed to Square and then dropped -
    // profileUpdates are only applied to a profile that already exists. Now
    // that a members-only registration creates the profile, it may as well
    // keep what they typed.
    // An admin's typed details are never written onto a profile the guild
    // already holds - see the profileUpdates block further down - so they must
    // not stand in for its address either, or a membership would be checked
    // against an address the profile will not end up carrying. For a walk-in
    // with no profile there is nothing to overwrite and the typed address is
    // the only one there is.
    const adminTypedDetailsApply = !(profile && authorization.kind === 'admin');
    const resolvedBillingAddress = resolveMembershipAddress(
      profile,
      adminTypedDetailsApply ? profileUpdates : {}
    );

    // Checked here as well as in the browser. The browser's copy is what makes
    // the form usable; this is what makes the answers trustworthy, since the
    // request can be made without it.
    // Joining the guild means accepting its terms, and an admin cannot click
    // the member's checkbox for them. They attest instead: the coordinator
    // confirms the member has been given the terms and agrees to them, and the
    // record carries the version and the date exactly as a member's own signup
    // does, with registeredByAdmin/registeredByAdminName already saying
    // through whom it arrived. That is the pattern the CSV import set for a
    // membership taken on paper (buildImportedNewProfile writes the same three
    // fields with membershipMatchedBy 'csv').
    //
    // What is NOT allowed is an admin request sending termsAccepted: that is
    // the member's own act, and a record claiming it when nobody clicked it
    // would be a forged agreement on the guild's dues evidence.
    const adminAttestedTerms = authorization.kind === 'admin' && payload.adminTermsAttested;
    const memberAcceptedTerms = authorization.kind !== 'admin' && payload.termsAccepted;

    if (membershipRegistration && !adminAttestedTerms && !memberAcceptedTerms) {
      throw httpError(400, authorization.kind === 'admin'
        ? 'Confirm that this member has been given the Guild terms and agrees to them before recording their membership.'
        : 'You must agree to the Guild terms and conditions before signing up.');
    }

    if (membershipRegistration) {
      const answerErrors = getMembershipAnswerErrors({
        phoneType: payload.membershipAnswers.membershipPhoneType,
        renewalType: payload.membershipAnswers.membershipRenewalType,
        skills: payload.membershipAnswers.membershipSkills,
        veteran: payload.membershipAnswers.membershipVeteran
      });

      if (Object.keys(answerErrors).length) {
        throw httpError(400, 'Answer every required membership question before registering.');
      }

      // The guild posts to its members, so a membership is the one
      // registration that cannot be taken without a mailing address, and the
      // membership coordinator reads it off the registration sheet. Checked
      // against the address this registration LEAVES BEHIND on the profile -
      // what was typed today if anything was, otherwise what the returning
      // member's profile already carries - because that is the one the sheet
      // will show.
      const addressErrors = getMembershipAddressErrors(resolvedBillingAddress);

      if (Object.keys(addressErrors).length) {
        // An admin registering somebody else cannot type an address on their
        // behalf here - this endpoint takes no profile edits from that path -
        // so they are told where it can be fixed rather than which field is
        // short.
        throw httpError(400, authorization.kind === 'admin'
          ? 'This member has no complete mailing address on their profile. Add it in User Controls, then register them.'
          : 'Enter your full mailing address - street, city, state and ZIP - before signing up.');
      }
    }

    // A brand-new member joining through the membership card arrives with no
    // profile - allowNonMemberRegistration is forced true for a Membership
    // event precisely so that they can - and everything they typed used to be
    // dropped: the name and phone survived on this registration alone, and the
    // address went to Square as the card's billing contact and nowhere else.
    // The guild took dues from somebody it then held no member record for, and
    // the coordinator's sheet had no address to post to.
    //
    // So the profile is created here, in the same transaction as the
    // registration, which is what makes the registration's userId the id of
    // the profile it created - and means neither can exist without the other.
    // Membership only: joining the guild is what makes somebody a member, and
    // a non-member registering for a public workshop is not joining anything.
    // Which registrations imply the person is a member, and so deserve a
    // profile: a membership signup, obviously - and any event that does NOT
    // allow non-members, because a members-only event is one the guild expects
    // only members to be on. That is the user's rollout position while there
    // is no complete roster to import: assume a member, create the record,
    // and let membership checking sort it out later.
    //
    // An event that allows non-members creates nothing. There is nothing to
    // assume about who signs up for an open event, and filling User Controls
    // with one-off attendees would make the guild's own people list useless.
    const registrationAssumesMembership = membershipRegistration
      || !event.allowNonMemberRegistration;
    const newMemberProfileRef = registrationAssumesMembership && !profile
      ? db.collection('users').doc()
      : null;
    const userId = profile?.userId || profile?.id || newMemberProfileRef?.id || '';
    // The lookup matches by email alone, so a returning member who signs up
    // with a new address looks like a stranger - and before this check they
    // would have been given a second profile with nobody told, while the first
    // one kept their history and their past dues. The phone is the identifier
    // left to look at.
    //
    // A match does not stop the signup: a shared household phone is a genuine
    // match between two genuine members. It writes a note on the new profile
    // instead, which is what the coordinator sees in User Controls. Read
    // outside the transaction's guarantees, like the profile lookup above -
    // the answer is advisory, so a concurrent write cannot make it wrong in a
    // way that matters.
    const possibleDuplicates = newMemberProfileRef
      ? await findPossibleMemberRecords(db, {
        phoneValues: [profileUpdates.phone, payload.phone]
      })
      : [];

    const registration = {
      email: payload.email,
      eventId: payload.eventId,
      amountDue,
      amountPaid: collectedPayment ? amountDue : (isPaidEvent ? 0 : amountDue),
      eventCost,
      eventDate: event.date || '',
      eventPaymentRequired: isPaidEvent,
      eventServiceFee,
      eventTitle: event.title || '',
      eventType: event.eventType || '',
      paymentPreference: payLaterByCashCheck ? 'cash-check-later' : '',
      name: payload.name,
      membershipStatusAtRegistration: membershipStatus,
      // Membership only. Written as '' on every other type so the field set is
      // the same shape for every registration, which is what lets the
      // registration sheet and the admin panel read them without checking the
      // event type first.
      membershipPhoneType: membershipRegistration ? payload.membershipAnswers.membershipPhoneType : '',
      membershipRenewalType: membershipRegistration ? payload.membershipAnswers.membershipRenewalType : '',
      membershipSkills: membershipRegistration ? payload.membershipAnswers.membershipSkills : '',
      membershipVeteran: membershipRegistration ? payload.membershipAnswers.membershipVeteran : '',
      // What they agreed to and when, stored on the registration rather than
      // only on the profile. This row IS the dues record, and a membership
      // sold on terms the record cannot name is not evidence of anything.
      // Non-membership registrations write '' so the field set stays one
      // shape across every registration.
      // The admin panel sends no version - it does not subscribe to app
      // settings - so the one in force is read server-side rather than
      // recorded as the generic 'Membership Terms' this used to fall back to.
      termsAcceptedVersion: membershipRegistration
        ? (payload.termsVersion || settingsTermsVersion)
        : '',
      termsAcceptedDate: membershipRegistration ? FieldValue.serverTimestamp() : null,
      paymentMethod: collectedPayment?.method || '',
      paymentNote: adminCollectedPayment
        ? `Cash/check payment collected by ${authorization.actorName} at the time of registration.`
        : (assumedPayment?.note
          || (payLaterByCashCheck ? 'Registrant chose to pay later by cash/check.' : '')),
      paymentStatus,
      paymentUpdatedDate: FieldValue.serverTimestamp(),
      phone: payload.phone,
      profileMatchedAtRegistration: Boolean(profile),
      profileStatusAtRegistration: profileStatus || '',
      registeredByAdmin: authorization.kind === 'admin',
      registeredByAdminEmail: authorization.kind === 'admin' ? authorization.actorEmail : '',
      registeredByAdminName: authorization.kind === 'admin' ? authorization.actorName : '',
      registeredByAdminUserId: authorization.kind === 'admin' ? authorization.actorUserId : '',
      registrationDate: FieldValue.serverTimestamp(),
      registrationId: registrationRef.id,
      registrantFirstName,
      registrantLastName,
      status,
      userId
    };

    if (verificationChallenge) {
      transaction.update(verificationChallenge.ref, {
        consumedAt: FieldValue.serverTimestamp(),
        consumedRegistrationId: registrationRef.id,
        registrationTokenHash: ''
      });
    }

    if (matchedReservation) {
      transaction.update(matchedReservation.ref, {
        consumedAt: FieldValue.serverTimestamp(),
        registrationId: registrationRef.id,
        status: 'Consumed',
        tokenHash: ''
      });
    }

    if (attemptRef) {
      transaction.set(attemptRef, {
        amountDue,
        createdAt: FieldValue.serverTimestamp(),
        email: payload.email,
        eventId: payload.eventId,
        paymentId: paymentRef.id,
        registrationId: registrationRef.id,
        status: requiresSquarePayment ? 'Payment Pending' : 'Completed',
        updatedAt: FieldValue.serverTimestamp()
      });
    }

    let nextDirectoryProfile = profile
      ? {
          ...profile,
          status: profileStatus
        }
      : null;

    if (profile && payload.reactivateProfile && profileStatus !== 'Active') {
      transaction.update(db.collection('users').doc(profile.id), {
        archivedBy: FieldValue.delete(),
        archivedDate: FieldValue.delete(),
        status: 'Active',
        termsAccepted: true,
        termsAcceptedDate: FieldValue.serverTimestamp(),
        termsVersion: payload.termsVersion || 'Reactivation Agreement',
        updatedDate: FieldValue.serverTimestamp()
      });
      nextDirectoryProfile = {
        ...nextDirectoryProfile,
        status: 'Active'
      };
    }

    // Deliberately not reached by an admin request against an existing
    // profile. Register A Member registers somebody for an event; it does not
    // edit their profile, and a billingAddress-only update would arrive here
    // with firstName, lastName and phone sanitized to '' - wiping the member's
    // name and number. The panel steers the admin to the matched profile
    // instead; this is the structural half of the same rule.
    if (profile && payload.profileUpdates && adminTypedDetailsApply) {
      const profileUpdatePayload = {
        firstName: payload.profileUpdates.firstName,
        lastName: payload.profileUpdates.lastName,
        name: buildDisplayName(payload.profileUpdates.firstName, payload.profileUpdates.lastName),
        phone: payload.profileUpdates.phone,
        updatedDate: FieldValue.serverTimestamp()
      };

      if ('billingAddress' in payload.profileUpdates) {
        profileUpdatePayload.billingAddress = sanitizeBillingAddress(payload.profileUpdates.billingAddress);
      }

      transaction.update(db.collection('users').doc(profile.id), profileUpdatePayload);
      nextDirectoryProfile = {
        ...nextDirectoryProfile,
        ...profileUpdatePayload
      };
    }

    if (newMemberProfileRef) {
      transaction.set(newMemberProfileRef, buildNewMemberProfile({
        // Whatever they typed: required and complete for a membership,
        // whatever the card needed for a paid class, and empty for a free
        // event - written either way, so every profile has the same shape.
        billingAddress: resolvedBillingAddress,
        email: payload.email,
        firstName: registrantFirstName,
        lastName: registrantLastName,
        name: payload.name,
        // The formatted number the form sent, falling back to the raw one, so
        // the profile stores it the way every other profile does.
        phone: profileUpdates.phone || payload.phone,
        reviewNote: describePossibleMemberRecords(possibleDuplicates),
        source: membershipRegistration ? 'membership signup' : 'registration',
        // ONLY a membership signup takes the guild's terms. A class
        // registration asks for no agreement, so a profile created from one
        // must not claim it gave any.
        termsVersion: membershipRegistration ? payload.termsVersion : '',
        userId: newMemberProfileRef.id
      }));
      // Deliberately NOT synced into memberDirectoryProfiles: a Pending
      // membership is not eligible for the directory, so there is nothing to
      // write and nothing to remove. Activating the membership in User
      // Controls runs that sync.
    }

    if (
      nextDirectoryProfile
      && (payload.reactivateProfile || payload.profileUpdates)
    ) {
      applyMemberDirectorySync(
        db,
        transaction,
        profile.id,
        nextDirectoryProfile,
        FieldValue.serverTimestamp()
      );
    }

    transaction.set(registrationRef, registration);
    transaction.set(paymentRef, {
      amount: registration.amountPaid,
      amountDue,
      // createdBy* names who acted, not the registrant, matching the existing
      // convention in configurationService.js's CSV membership-payment
      // records - for an admin-initiated registration, that is the admin.
      createdBy: authorization.kind === 'admin' ? authorization.actorUserId : userId,
      createdByEmail: authorization.kind === 'admin' ? authorization.actorEmail : payload.email,
      createdByName: authorization.kind === 'admin' ? authorization.actorName : payload.name,
      createdDate: FieldValue.serverTimestamp(),
      entityId: registrationRef.id,
      entityType: 'Registration',
      eventId: payload.eventId,
      method: registration.paymentMethod,
      note: registration.paymentNote,
      paymentId: paymentRef.id,
      processor: 'Manual',
      registrationId: registrationRef.id,
      registrationStatus: status,
      squareTransactionId: '',
      status: registration.paymentStatus,
      userId,
      updatedRegistrationSnapshot: {
      amountPaid: registration.amountPaid,
      paymentMethod: registration.paymentMethod,
      paymentStatus: registration.paymentStatus,
      paymentPreference: registration.paymentPreference,
      status
      }
    });
    transaction.set(auditRef, {
      action: 'Register',
      actorEmail: authorization.kind === 'admin' ? authorization.actorEmail : payload.email,
      actorName: authorization.kind === 'admin' ? authorization.actorName : payload.name,
      actorRole: authorization.kind === 'admin' ? authorization.actorRole : (profile?.role || 'Guest'),
      actorUserId: authorization.kind === 'admin' ? authorization.actorUserId : userId,
      after: {
        ...registration,
        registrationDate: null
      },
      before: {},
      createdDate: FieldValue.serverTimestamp(),
      entityId: registrationRef.id,
      entityType: 'Registration',
      // The registration itself (captured in `after`) already names the
      // member; the summary only needs to disambiguate who acted.
      summary: authorization.kind === 'admin'
        ? `${authorization.actorName} registered ${payload.name} for "${event.title || event.eventType || payload.eventId}"`
        : `${payload.name} registered for "${event.title || event.eventType || payload.eventId}"`
    });

    return {
      eventTitle: event.title || '',
      membershipStatus,
      paymentRequired: isPaidEvent,
      paymentStatus: registration.paymentStatus,
      paymentPreference: registration.paymentPreference,
      squarePayment: requiresSquarePayment ? {
        amountDue,
        email: payload.email,
        eventTitle: event.title || event.eventType || payload.eventId,
        name: payload.name,
        idempotencyKey: payload.idempotencyKey || registrationRef.id,
        paymentId: paymentRef.id,
        registrationId: registrationRef.id,
        sourceId: payload.squarePaymentToken
      } : null,
      profileReactivated: Boolean(profile && payload.reactivateProfile && profileStatus !== 'Active'),
      registrationId: registrationRef.id,
      registeredCount: registeredCount + (status === 'Registered' ? 1 : 0),
      waitlistedCount: existingRegistrations.filter(
        (registrationRecord) => registrationRecord.status === 'Waitlisted'
      ).length + (status === 'Waitlisted' ? 1 : 0),
      status,
      confirmationContext: {
        event,
        profile: profile ? {
          email: profile.email || registration.email,
          membershipStatus: profile.membershipStatus || membershipStatus,
          name: profile.name || registration.name,
          phone: profile.phone || registration.phone
        } : null,
        profileReactivated: Boolean(profile && payload.reactivateProfile && profileStatus !== 'Active'),
        registration: {
          ...registration,
          registrationDate: new Date().toISOString()
        }
      }
    };
  });

  if (!result.squarePayment) {
    return result;
  }

  try {
    const squarePayment = await createSquarePayment(result.squarePayment);
    await finalizeSquareRegistrationPayment(db, result, squarePayment);

    result.status = 'Registered';
    result.paymentStatus = 'Paid';
    result.paymentPreference = 'online';
    result.registeredCount += 1;
    result.confirmationContext.registration.status = 'Registered';
    result.confirmationContext.registration.paymentStatus = 'Paid';
    result.confirmationContext.registration.paymentMethod = 'Online';
    result.confirmationContext.registration.paymentPreference = 'online';
    result.confirmationContext.registration.amountPaid = result.squarePayment.amountDue;
    delete result.squarePayment;

    return result;
  } catch (paymentError) {
    await markSquareRegistrationPaymentFailed(db, result, paymentError).catch((updateError) => {
      console.error('Failed to mark Square payment failure', updateError);
    });
    throw paymentError;
  }
}

async function beginSquarePaymentReservation(db, payload, authorization) {
  if (!payload.eventId) {
    throw httpError(400, 'Select an event before starting payment.');
  }

  if (!payload.email) {
    throw httpError(400, 'Enter an email address before starting payment.');
  }

  const eventRef = db.collection('events').doc(payload.eventId);
  const reservationRef = payload.idempotencyKey
    ? db.collection('registrationReservations').doc(payload.idempotencyKey)
    : db.collection('registrationReservations').doc();
  const now = Date.now();
  const expiresAtMillis = now + PAYMENT_RESERVATION_EXPIRATION_MS;
  const requireMembershipCheck = await getRequireMembershipCheck(db);
  // As in createRegistration: read before the transaction, never inside it.
  // The card form is only offered once a seat is held, so an event the
  // coordinator has filled by hand has to be refused here too - otherwise a
  // member reaches Square for a seat that does not exist.
  const manualSeatCount = await getManualSignupCount(db, payload.eventId);

  return db.runTransaction(async (transaction) => {
    if (authorization.kind === 'email-code') {
      await getVerificationChallenge(transaction, db, payload, authorization);
    }

    const eventSnap = await transaction.get(eventRef);

    if (!eventSnap.exists) {
      throw httpError(404, 'This event is no longer available.');
    }

    const event = { id: eventSnap.id, ...eventSnap.data() };
    const profile = payload.profileUserId
      ? await getProfileById(transaction, db, payload.profileUserId, payload.email)
      : await findUserProfileByEmail(db, payload.email);
    const membershipStatus = getMembershipStatus(profile);
    const profileStatus = getProfileStatus(profile);

    if (authorization.kind === 'firebase' && profile) {
      const profileUserId = profile.userId || profile.id;

      if (profileUserId !== authorization.userId) {
        throw httpError(403, 'The signed-in account is not linked to this member profile.');
      }
    }

    validateRegistrationEligibility(event, {
      adminRegistration: authorization.kind === 'admin',
      membershipStatus,
      profile,
      profileStatus,
      reactivateProfile: payload.reactivateProfile,
      requireMembershipCheck
    });

    const isPaidEvent = Boolean(event.isPaid) && getEventCostOn(event, { now }) > 0;
    // Only ever reached via the self-service Square reservation flow, so
    // authorization.kind here is never 'admin' - the cash/check override has
    // no effect on this path, same as isCashCheckPaymentAllowed intends.
    const payLaterByCashCheck = isPaidEvent && isCashCheckPaymentAllowed({
      allowCashCheckOverride: payload.allowCashCheckOverride,
      authorizationKind: authorization.kind,
      event,
      paymentPreference: payload.paymentPreference
    });
    // Every registration reserves its seat the same way regardless of how
    // it's paid for - only the card-entry step is conditional on this.
    const paymentRequired = isPaidEvent && !payLaterByCashCheck;

    const existingSnapshot = await transaction.get(
      db.collection('registrations').where('eventId', '==', payload.eventId)
    );
    const existingRegistrations = existingSnapshot.docs.map((docSnapshot) => ({
      id: docSnapshot.id,
      ...docSnapshot.data()
    }));
    const alreadyRegistered = existingRegistrations.some((registration) =>
      ['Pending Payment', 'Registered', 'Waitlisted'].includes(registration.status)
        && (
          normalizeEmail(registration.email) === payload.email
          || (profile?.id && registration.userId === (profile.userId || profile.id))
        )
    );

    if (alreadyRegistered) {
      throw httpError(409, describeDuplicateRegistration(event));
    }

    const activeSeatCount = existingRegistrations.filter(
      (registration) => isSeatHoldingRegistration(registration)
    ).length;
    const activeReservationCount = await getActiveReservationCount(
      transaction,
      db,
      payload.eventId,
      now,
      reservationRef.id
    );
    const seatsAvailable = hasAvailableSeat({
      activeReservationCount,
      activeSeatCount,
      event,
      manualSeatCount
    });

    if (!seatsAvailable) {
      // The browser asks for a hold before showing the card form, so this is
      // where it learns the event is full. 'Full' rather than 'Waitlisted'
      // keeps the two cases distinguishable client-side.
      return {
        amountDue: 0,
        paymentRequired: false,
        reservationId: '',
        reservationToken: '',
        status: isWaitlistEnabled(event) ? 'Waitlisted' : 'Full'
      };
    }

    const amountDue = getEventCostOn(event, { now }) + Number(event.serviceFee || 0);
    const existingReservationSnap = payload.idempotencyKey
      ? await transaction.get(reservationRef)
      : null;

    if (existingReservationSnap?.exists) {
      const existingReservation = existingReservationSnap.data();
      const existingExpiresAtMillis = getReservationExpiryMillis(existingReservation);

      if (
        existingReservation.status === 'Active'
        && existingReservation.eventId === payload.eventId
        && existingReservation.email === payload.email
        && existingExpiresAtMillis > now
      ) {
        return {
          amountDue: Number(existingReservation.amountDue || amountDue),
          expiresAt: new Date(existingExpiresAtMillis).toISOString(),
          paymentRequired,
          reservationId: reservationRef.id,
          reservationToken: payload.idempotencyKey,
          status: 'Reserved'
        };
      }
    }

    const reservationToken = payload.idempotencyKey || generateRegistrationToken();

    transaction.set(reservationRef, {
      amountDue,
      createdAt: FieldValue.serverTimestamp(),
      email: payload.email,
      eventId: payload.eventId,
      expiresAt: new Date(expiresAtMillis),
      registrationId: '',
      status: 'Active',
      tokenHash: hashVerificationSecret(reservationRef.id, reservationToken),
      userId: profile?.userId || profile?.id || ''
    });

    return {
      amountDue,
      expiresAt: new Date(expiresAtMillis).toISOString(),
      paymentRequired,
      reservationId: reservationRef.id,
      reservationToken,
      status: 'Reserved'
    };
  });
}

async function getExistingRegistrationAttempt(transaction, db, attemptRef, payload) {
  const attemptSnap = await transaction.get(attemptRef);

  if (!attemptSnap.exists) {
    return null;
  }

  const attempt = attemptSnap.data();

  if (attempt.eventId !== payload.eventId || attempt.email !== payload.email) {
    throw httpError(409, 'This registration attempt is already being used. Refresh and start registration again.');
  }

  if (!attempt.registrationId) {
    throw httpError(409, 'This registration is already being processed. Please wait a moment before trying again.');
  }

  const registrationRef = db.collection('registrations').doc(attempt.registrationId);
  const registrationSnap = await transaction.get(registrationRef);

  if (!registrationSnap.exists) {
    throw httpError(409, 'This registration is already being processed. Please wait a moment before trying again.');
  }

  const registration = { id: registrationSnap.id, ...registrationSnap.data() };

  if (registration.status === 'Cancelled' && registration.paymentStatus === 'Failed') {
    throw httpError(409, 'The previous payment attempt failed. Refresh and start registration again.');
  }

  const eventSnap = await transaction.get(db.collection('events').doc(payload.eventId));
  const event = eventSnap.exists ? { id: eventSnap.id, ...eventSnap.data() } : {};
  const existingSnapshot = await transaction.get(
    db.collection('registrations').where('eventId', '==', payload.eventId)
  );
  const existingRegistrations = existingSnapshot.docs.map((docSnapshot) => docSnapshot.data());

  return {
    eventTitle: registration.eventTitle || event.title || '',
    idempotentReplay: true,
    membershipStatus: registration.membershipStatusAtRegistration || 'Unknown',
    paymentPreference: registration.paymentPreference || '',
    paymentRequired: Boolean(registration.eventPaymentRequired),
    paymentStatus: registration.paymentStatus || 'Pending',
    profileReactivated: false,
    registrationId: registration.registrationId || registration.id,
    registeredCount: existingRegistrations.filter(
      (registrationRecord) => registrationRecord.status === 'Registered'
    ).length,
    status: registration.status || 'Registered',
    waitlistedCount: existingRegistrations.filter(
      (registrationRecord) => registrationRecord.status === 'Waitlisted'
    ).length
  };
}

async function getProfileById(transaction, db, profileUserId, email) {
  const profileRef = db.collection('users').doc(profileUserId);
  const profileSnap = await transaction.get(profileRef);

  if (!profileSnap.exists) {
    throw httpError(404, 'The matched profile could not be found.');
  }

  const profile = { id: profileSnap.id, ...profileSnap.data() };

  if (normalizeEmail(profile.email) !== email) {
    throw httpError(400, 'The matched profile does not match this email.');
  }

  return profile;
}

async function findUserProfileByEmail(db, email) {
  const snapshot = await db.collection('users').where('email', '==', email).limit(1).get();

  if (snapshot.empty) {
    return null;
  }

  const docSnapshot = snapshot.docs[0];
  return { id: docSnapshot.id, ...docSnapshot.data() };
}

export function validateRegistrationEligibility(
  event,
  {
    adminRegistration = false,
    membershipStatus,
    profile,
    profileStatus,
    reactivateProfile,
    requireMembershipCheck = true
  }
) {
  if (!isEventVisible(event)) {
    throw httpError(404, 'This event is not currently available.');
  }

  // The registration window is enforced here, not just in the browser: the
  // client gate only hides the form. Both sides call the same shared module so a
  // closed event cannot be registered for by replaying a request. Note the
  // window is resolved in guild-local time deliberately - this runtime is UTC,
  // and reading the admin's naive datetime strings as UTC would shut
  // registration hours early.
  // Go-live transition: the previous system owns this event, so a request
  // reaching here is a stale page or a replay. Refuse it rather than take a
  // registration the coordinator will never see.
  if (getExternalRegistrationUrl(event)) {
    throw httpError(400, 'Please register for this event using the registration link shown on the event.');
  }

  const { state } = getRegistrationWindowState(event);

  if (state === 'not-registrable') {
    throw httpError(400, 'This listing does not accept registrations.');
  }

  if (state === 'not-yet-open') {
    throw httpError(400, 'Registration for this event has not opened yet.');
  }

  if (state === 'closed') {
    throw httpError(400, 'Registration for this event has closed.');
  }

  if (state !== 'open') {
    throw httpError(400, 'Registration is not currently open for this event.');
  }

  if (profile && profileStatus !== 'Active' && !reactivateProfile) {
    throw httpError(400, 'Please confirm whether you want to reactivate the matched profile.');
  }

  // A role mailbox is not an attendee. programs@ and workshops@ exist so a
  // coordinator can record OTHER people's signups through the system, which
  // keeps the seat count and the payment total right - registering the mailbox
  // itself would take a seat and raise a charge against an account nobody
  // attends as.
  //
  // This looks at who is being registered, never at who is doing the
  // registering: an admin-authorized request carries the actor's identity
  // separately (see authorizeAdminRegistrationRequest), so a service account
  // signing a walk-in up is unaffected. It also blocks the reverse - nobody
  // can be signed up AS the mailbox, by themselves or by an admin.
  if (isServiceAccount(profile)) {
    throw httpError(403, 'This is a Guild service account rather than a member profile, so it cannot be registered for an event. Use Register A Member to sign up the person attending.');
  }

  if (event.allowNonMemberRegistration && !profile) {
    return;
  }

  // No record of this person at all.
  //
  // Refused only while membership checking is ON. With it off - the guild's
  // position during the rollout, since there is no complete membership roster
  // to import yet - a registration on a members-only event is taken as coming
  // from a member, and createRegistration creates their profile rather than
  // turning away somebody who really is one. That gate used to be
  // unconditional, so a real member missing from the roster was told to
  // contact an administrator.
  //
  // An event that ALLOWS non-members never reaches this line, and no profile
  // is created for those: there is nothing to assume about who registers for
  // an open event.
  // An admin registering a walk-in IS the membership check - they are standing
  // in front of the person. The message below is written for a self-registrant
  // and tells an admin to contact an administrator, which is nobody but them.
  // The gate is off in production anyway; this is so turning it on does not
  // quietly take the walk-in path away again.
  if (!profile && requireMembershipCheck && !adminRegistration) {
    throw httpError(403, 'We could not find a Guild membership record for this email address. Guild membership is required to register. Please contact an administrator for assistance.');
  }

  if (!profile) {
    return;
  }

  if (!event.allowNonMemberRegistration && requireMembershipCheck && membershipStatus !== 'Active') {
    // The page offers a renewal link alongside this (LookupResult in
    // RegisterPage.jsx reads membershipSignupEventId from the lookup), so the
    // message names renewing rather than sending them to find a person.
    throw httpError(403, 'Your Guild membership is not currently active. Renew your membership to register for this event.');
  }
}

function getMembershipStatus(profile) {
  return profile?.membershipStatus || 'Unknown';
}

// Mirrors the Super User exception UserControlPanel.jsx and
// configurationService.js already apply when displaying/saving a profile's
// status (`role === 'Super User' ? 'Active' : ...`) - Super User accounts are
// not managed through the ordinary status field at all, so without this a
// Super User whose `status` was never explicitly set (e.g. the very first
// admin account, bootstrapped outside the normal Add User flow) reads as not
// Active here and gets refused with a reactivation prompt that makes no
// sense for an account that was never deactivated in the first place.
export function getProfileStatus(profile) {
  if (!profile) {
    return '';
  }

  if (profile.role === 'Super User') {
    return 'Active';
  }

  if (profile.archivedBy || profile.archivedDate || profile.status === 'Archived') {
    return 'Archived';
  }

  return profile.status || 'Unknown';
}

function isEventVisible(event) {
  if (event.status !== 'Published') {
    return false;
  }

  const now = Date.now();
  const visibleFrom = event.visibleFrom ? Date.parse(event.visibleFrom) : null;
  const visibleUntil = event.visibleUntil ? Date.parse(event.visibleUntil) : null;

  if (visibleFrom && visibleFrom > now) {
    return false;
  }

  if (visibleUntil && visibleUntil < now) {
    return false;
  }

  return true;
}

function sanitizeRegistrationPayload(payload) {
  return {
    allowCashCheckOverride: Boolean(payload.allowCashCheckOverride),
    email: normalizeEmail(payload.email),
    eventId: String(payload.eventId || '').trim(),
    idempotencyKey: sanitizeIdempotencyKey(payload.idempotencyKey),
    // Always sanitized, never conditionally - the event type decides whether
    // these are STORED, but an answer arriving on a non-Membership request is
    // dropped here rather than being trusted as far as that check.
    membershipAnswers: sanitizeMembershipAnswers(payload.membershipAnswers || {}),
    name: normalizeName(payload.name || ''),
    paymentPreference: payload.paymentPreference === 'cash-check-later' ? 'cash-check-later' : '',
    paymentReceived: Boolean(payload.paymentReceived),
    paymentReceivedMethod: ['Cash', 'Check'].includes(payload.paymentReceivedMethod)
      ? payload.paymentReceivedMethod
      : '',
    paymentReservationId: cleanText(payload.paymentReservationId),
    paymentReservationToken: cleanText(payload.paymentReservationToken),
    phone: String(payload.phone || '').trim(),
    profileUserId: String(payload.profileUserId || '').trim(),
    profileUpdates: sanitizeProfileUpdates(payload.profileUpdates || {}),
    reactivateProfile: Boolean(payload.reactivateProfile),
    reactivationTermsAccepted: Boolean(payload.reactivationTermsAccepted),
    squarePaymentToken: String(payload.squarePaymentToken || '').trim(),
    // An admin confirming the member has been given the terms and agrees to
    // them. Kept as its own field rather than letting the admin panel send
    // termsAccepted, so nothing can write a member's own acceptance on their
    // behalf: this one is only honoured for an admin-authorized request, and
    // the registration records who it came through.
    adminTermsAttested: Boolean(payload.adminTermsAttested),
    termsAccepted: Boolean(payload.termsAccepted),
    termsVersion: String(payload.termsVersion || '').trim(),
    verificationChallengeId: cleanText(payload.verificationChallengeId),
    verificationToken: cleanText(payload.verificationToken)
  };
}

function sanitizeIdempotencyKey(value) {
  const key = String(value || '').trim();

  return /^[A-Za-z0-9_-]{16,80}$/.test(key) ? key : '';
}

// Duplicated inline at three call sites before this extraction (here, the
// membership-confirmation handler below, and the new admin-registration path)
// - named once so a fourth doesn't repeat it again.
function getBearerToken(request) {
  const authHeader = request.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : '';
}

async function authorizeRegistrationRequest(request, payload, projectId) {
  const idToken = getBearerToken(request);

  if (idToken) {
    let decodedToken;

    try {
      decodedToken = await verifyFirebaseIdToken(idToken, projectId);
    } catch {
      throw httpError(401, 'Your sign-in has expired. Please sign in again or verify your email address.');
    }
    const tokenEmail = normalizeEmail(decodedToken.email);
    const userId = decodedToken.user_id || decodedToken.sub || decodedToken.uid || '';

    if (!tokenEmail || tokenEmail !== payload.email || !userId) {
      throw httpError(403, 'The signed-in account does not match this registration email.');
    }

    return { kind: 'firebase', userId };
  }

  if (!payload.verificationChallengeId || !payload.verificationToken) {
    throw httpError(401, 'Verify your email address before submitting this registration.');
  }

  return {
    challengeId: payload.verificationChallengeId,
    kind: 'email-code'
  };
}

// A distinct authorization kind, not a flag layered onto 'firebase'. The
// userId-match check below (`authorization.kind === 'firebase' && profile`)
// is gated on that literal string, so introducing 'admin' as a separate value
// skips it structurally - there is no code path by which a self-registrant's
// request can be interpreted as this kind, since it is only ever returned
// here, only reachable via action:'adminRegister', and this function always
// re-derives the actor's identity from their own verified token and their own
// stored profile - never from anything the request body claims.
export async function authorizeAdminRegistrationRequest(request, db, projectId) {
  const idToken = getBearerToken(request);

  if (!idToken) {
    throw httpError(401, 'You must be signed in to register a member on their behalf.');
  }

  let decodedToken;

  try {
    decodedToken = await verifyFirebaseIdToken(idToken, projectId);
  } catch {
    throw httpError(401, 'Your sign-in has expired. Please sign in again.');
  }

  const actorUserId = decodedToken.user_id || decodedToken.sub || decodedToken.uid || '';

  if (!actorUserId) {
    throw httpError(401, 'Invalid authorization token.');
  }

  const actorSnap = await db.collection('users').doc(actorUserId).get();
  const actorProfile = actorSnap.exists ? actorSnap.data() : {};

  if (!canRegisterOthers(actorProfile)) {
    throw httpError(403, 'This account cannot register members on their behalf.');
  }

  return {
    actorEmail: normalizeEmail(actorProfile.email || decodedToken.email || ''),
    actorName: actorProfile.name || decodedToken.email || 'Unknown Admin',
    actorRole: actorProfile.role || '',
    actorUserId,
    kind: 'admin'
  };
}

export function canRegisterOthers(actorProfile) {
  if (!actorProfile || actorProfile.status !== 'Active') {
    return false;
  }

  if (actorProfile.role === 'Super User') {
    return true;
  }

  // viewRegistrations as well as registerOthers, matching what the browser
  // offers. Registering somebody on their behalf means reading the event's
  // existing registrations - for the duplicate check and the seat count - and
  // firestore.rules allows that read only to viewRegistrations. An Admin
  // holding registerOthers alone therefore cannot complete the flow, so the
  // dashboard hides the control; this keeps the server from honouring a
  // request that a stale page could still send.
  return actorProfile.role === 'Admin'
    && actorProfile.permissions?.registerOthers === true
    && actorProfile.permissions?.viewRegistrations === true;
}

async function getVerificationChallenge(transaction, db, payload, authorization) {
  const challengeRef = db
    .collection('registrationVerifications')
    .doc(authorization.challengeId);
  const challengeSnap = await transaction.get(challengeRef);

  if (!challengeSnap.exists) {
    throw httpError(401, 'Your email verification has expired. Request a new code.');
  }

  const challenge = challengeSnap.data();
  const validToken = verificationSecretsMatch(
    challenge.registrationTokenHash,
    authorization.challengeId,
    payload.verificationToken
  );

  if (
    challenge.email !== payload.email
    || challenge.eventId !== payload.eventId
    || challenge.consumedAt
    || getTimestampMillis(challenge.registrationTokenExpiresAt) <= Date.now()
    || !validToken
  ) {
    throw httpError(401, 'Your email verification has expired. Request a new code.');
  }

  return { ref: challengeRef };
}

// Soft lookup - a missing, expired, or non-matching reservation just means
// there is nothing to exclude from the capacity count or mark consumed. Only
// callers that actually require a still-valid hold (real online payment)
// need to turn that into a hard error; see validatePaymentReservation.
async function findMatchingReservation(transaction, db, payload, expected, options) {
  if (!payload.paymentReservationId) {
    return null;
  }

  const reservationRef = db
    .collection('registrationReservations')
    .doc(payload.paymentReservationId);
  const reservationSnap = await transaction.get(reservationRef);

  if (!reservationSnap.exists) {
    return null;
  }

  const reservation = reservationSnap.data();

  if (!reservationMatchesRequest(reservation, expected, Date.now(), options)) {
    return null;
  }

  return { id: payload.paymentReservationId, ref: reservationRef };
}

async function validatePaymentReservation(transaction, db, payload, expected) {
  const reservation = await findMatchingReservation(transaction, db, payload, expected);

  if (!reservation) {
    throw httpError(400, 'Your payment seat hold has expired. Start payment again.');
  }

  return reservation;
}

// A release request is legitimate only against the still-Active reservation
// its own token was issued for - anything else (already expired, already
// consumed by the real registration, or the wrong token) is a no-op rather
// than an error, since releasing is best-effort cleanup on Cancel, not a
// step the registration flow depends on.
export function canReleaseReservation(reservation, reservationId, reservationToken) {
  return Boolean(reservation)
    && reservation.status === 'Active'
    && verificationSecretsMatch(reservation.tokenHash, reservationId, reservationToken);
}

// Lets a registrant give up a payment seat hold on Cancel instead of leaving
// it to block the seat until it naturally expires (up to
// PAYMENT_RESERVATION_EXPIRATION_MS later).
async function releaseReservation(db, payload) {
  const reservationId = cleanText(payload.reservationId);
  const reservationToken = cleanText(payload.reservationToken);

  if (!reservationId || !reservationToken) {
    return;
  }

  const reservationRef = db.collection('registrationReservations').doc(reservationId);

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(reservationRef);

    if (!snapshot.exists) {
      return;
    }

    if (!canReleaseReservation(snapshot.data(), reservationId, reservationToken)) {
      return;
    }

    transaction.update(reservationRef, { status: 'Released' });
  });
}

async function getActiveReservationCount(transaction, db, eventId, now, excludedReservationId = '') {
  const snapshot = await transaction.get(
    db.collection('registrationReservations').where('eventId', '==', eventId)
  );

  return snapshot.docs.filter((docSnapshot) => (
    docSnapshot.id !== excludedReservationId
      && isActiveReservation(docSnapshot.data(), now)
  )).length;
}

async function createSquarePayment(paymentRequest) {
  const accessToken = process.env.SQUARE_ACCESS_TOKEN || '';
  const locationId = process.env.SQUARE_LOCATION_ID || '';
  const environment = process.env.SQUARE_ENVIRONMENT === 'production' ? 'production' : 'sandbox';

  if (!accessToken || !locationId) {
    throw httpError(500, 'Online card payment is not configured yet.');
  }

  const endpoint = environment === 'production'
    ? 'https://connect.squareup.com/v2/payments'
    : 'https://connect.squareupsandbox.com/v2/payments';
  const response = await fetch(endpoint, {
    body: JSON.stringify({
      amount_money: {
        amount: Math.round(Number(paymentRequest.amountDue || 0) * 100),
        currency: 'USD'
      },
      idempotency_key: paymentRequest.idempotencyKey || paymentRequest.registrationId,
      location_id: locationId,
      note: `Village Quilters registration: ${paymentRequest.eventTitle}`,
      reference_id: paymentRequest.registrationId,
      source_id: paymentRequest.sourceId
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
    throw httpError(response.status, getSquarePaymentError(result));
  }

  return result.payment || {};
}

async function finalizeSquareRegistrationPayment(db, result, squarePayment) {
  const payment = result.squarePayment;
  const registrationRef = db.collection('registrations').doc(payment.registrationId);
  const paymentRef = db.collection('payments').doc(payment.paymentId);
  const auditRef = db.collection('auditLogs').doc();
  const squareTransactionId = squarePayment.id || '';

  const updatePayload = {
    amountPaid: payment.amountDue,
    paymentMethod: 'Online',
    paymentNote: 'Paid online through Square.',
    paymentPreference: 'online',
    paymentStatus: 'Paid',
    paymentUpdatedDate: FieldValue.serverTimestamp(),
    squareTransactionId,
    status: 'Registered'
  };

  await db.runTransaction(async (transaction) => {
    const registrationSnap = await transaction.get(registrationRef);
    const before = registrationSnap.exists ? registrationSnap.data() : {};

    transaction.update(registrationRef, updatePayload);
    transaction.update(paymentRef, {
      amount: payment.amountDue,
      method: 'Online',
      note: 'Paid online through Square.',
      processor: 'Square',
      registrationStatus: 'Registered',
      squareTransactionId,
      status: 'Paid',
      updatedRegistrationSnapshot: {
        amountPaid: payment.amountDue,
        paymentMethod: 'Online',
        paymentPreference: 'online',
        paymentStatus: 'Paid',
        squareTransactionId,
        status: 'Registered'
      }
    });
    if (payment.idempotencyKey) {
      transaction.update(db.collection('registrationAttempts').doc(payment.idempotencyKey), {
        squareTransactionId,
        status: 'Completed',
        updatedAt: FieldValue.serverTimestamp()
      });
    }
    transaction.set(auditRef, {
      action: 'Pay',
      actorEmail: payment.email,
      actorName: payment.name,
      actorRole: 'Registrant',
      actorUserId: '',
      after: {
        ...updatePayload,
        paymentUpdatedDate: null,
        squareTransactionId
      },
      before,
      createdDate: FieldValue.serverTimestamp(),
      entityId: payment.registrationId,
      entityType: 'Registration',
      summary: `${payment.name} paid online for "${payment.eventTitle}"`
    });
  });
}

async function markSquareRegistrationPaymentFailed(db, result, paymentError) {
  const payment = result.squarePayment;

  if (!payment?.registrationId || !payment?.paymentId) {
    return;
  }

  await db.runTransaction(async (transaction) => {
    transaction.update(db.collection('registrations').doc(payment.registrationId), {
      paymentMethod: 'Online',
      paymentNote: paymentError.message || 'Square payment failed.',
      paymentStatus: 'Failed',
      paymentUpdatedDate: FieldValue.serverTimestamp(),
      status: 'Cancelled'
    });
    transaction.update(db.collection('payments').doc(payment.paymentId), {
      method: 'Online',
      note: paymentError.message || 'Square payment failed.',
      processor: 'Square',
      registrationStatus: 'Cancelled',
      status: 'Failed',
      updatedRegistrationSnapshot: {
        amountPaid: 0,
        paymentMethod: 'Online',
        paymentPreference: 'online',
        paymentStatus: 'Failed',
        status: 'Cancelled'
      }
    });
    if (payment.idempotencyKey) {
      transaction.update(db.collection('registrationAttempts').doc(payment.idempotencyKey), {
        failureMessage: paymentError.message || 'Square payment failed.',
        status: 'Failed',
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  });
}

function getSquarePaymentError(result) {
  const errors = result?.errors || [];
  const message = errors
    .map((error) => error.detail || error.message)
    .filter(Boolean)
    .join(' ');

  return message || 'Square card payment could not be completed.';
}

function validateReactivationTerms(payload) {
  if (!payload.reactivationTermsAccepted) {
    throw httpError(400, 'You must read and agree to the terms and conditions before reactivating your profile.');
  }

  if (!payload.termsVersion) {
    throw httpError(400, 'Terms version is required before reactivating your profile.');
  }
}

function sanitizeProfileUpdates(profileUpdates) {
  const firstName = normalizeName(profileUpdates.firstName || '');
  const lastName = normalizeName(profileUpdates.lastName || '');
  const hasBillingAddress = Object.prototype.hasOwnProperty.call(profileUpdates, 'billingAddress');

  if (!firstName && !lastName && !profileUpdates.phone && !hasBillingAddress) {
    return null;
  }

  const sanitized = {
    firstName,
    lastName,
    phone: String(profileUpdates.phone || '').trim()
  };

  if (hasBillingAddress) {
    sanitized.billingAddress = profileUpdates.billingAddress || {};
  }

  return sanitized;
}

function normalizeName(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b([a-z])/g, (letter) => letter.toUpperCase());
}

function buildDisplayName(firstName = '', lastName = '') {
  return [firstName, lastName].filter(Boolean).join(' ');
}

function getFirstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}

function getLastName(name) {
  const nameParts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';
}

// What to say when somebody is already signed up. The accurate sentence - "an
// active registration already exists for this email and event" - is no use to
// a member renewing their membership: they are not thinking about
// registrations or events, and it does not tell them what to do. Both the
// browser (LookupResult in RegisterPage.jsx) and this endpoint have to say the
// same thing, so the membership wording lives here and is mirrored there.
export function describeDuplicateRegistration(event) {
  return isMembershipEvent(event)
    ? 'This email address has already been signed up for Guild membership. Please contact the Guild if you need help with it.'
    : 'An active registration already exists for this email and event.';
}

// The address this registration ends up storing on the member's profile: what
// the registrant typed, if this request carries any address at all, and
// otherwise whatever the profile already holds. Mirrors the write below, which
// replaces billingAddress outright when the key is present and leaves it alone
// when it is not.
export function resolveMembershipAddress(profile, profileUpdates = {}) {
  return sanitizeBillingAddress(
    'billingAddress' in profileUpdates
      ? profileUpdates.billingAddress || {}
      : profile?.billingAddress || {}
  );
}

// The member record for somebody whose membership signup is their first
// contact with the app. Mirrors what src/pages/SignupPage.jsx writes when
// somebody creates an account themselves, field for field, so there is one
// shape of self-made profile rather than two - and so it stays inside
// validUser()'s key list in firestore.rules, which every later client-side
// edit of this profile has to satisfy.
//
// Unknown, not Pending or Active. Nobody has claimed anything about this
// person's membership at the moment this profile is written: the card has not
// settled yet. Paying is what makes them Active, seconds later, through
// activatePaidMembership - and if the card fails, Unknown is the truth about
// them rather than a queue entry nobody is working.
//
// Pending is reserved for the one thing that needs a human: a CSV row the
// import could not make sense of. Matched by 'membership signup' so a review
// can see where the profile came from - the other values that field carries
// are 'account', 'csv' and 'manual'.
//
// No Auth record is minted here. A profile without one is a state the app
// already knows how to finish: ensureAuthUserForProfile() in
// api/_lib/auth-account.js creates it keyed on this document id the next time
// the member verifies by emailed code, which is also what lets them set a
// password. Minting it here would mean an Auth account for somebody whose card
// may yet be declined.
export function buildNewMemberProfile({
  billingAddress,
  email,
  firstName,
  lastName,
  name,
  phone,
  reviewNote = '',
  source = 'registration',
  termsVersion = '',
  userId
}) {
  const now = FieldValue.serverTimestamp();

  return {
    billingAddress: sanitizeBillingAddress(billingAddress || {}),
    createdDate: now,
    // Normalized, because findUserProfileByEmail() matches on this field
    // exactly - storing it as typed is how this profile would fail to be
    // found when the same member comes back next year.
    email,
    firstName,
    lastName,
    // Where the record came from, for whoever reviews it: 'membership signup'
    // for somebody who joined and paid, 'registration' for somebody a
    // members-only event assumed was a member. The other values this field
    // carries are 'account', 'csv' and 'manual'.
    membershipMatchedBy: source,
    membershipMemberId: '',
    // Carries whatever the duplicate check found, so a signup that may be a
    // second record for somebody the guild already has says so on the profile
    // rather than only in a log nobody opens.
    membershipReviewNote: reviewNote,
    membershipReviewedBy: '',
    membershipStatus: 'Unknown',
    membershipUpdatedDate: now,
    name: buildDisplayName(firstName, lastName) || name || '',
    permissions: getPermissionsForRole('General User', {}),
    phone,
    profileTags: [],
    role: 'General User',
    status: 'Active',
    // The membership terms this signup accepted, which the registration
    // records too. A member record that cannot name what was agreed is not
    // evidence of anything - so a profile created by a class registration,
    // which asks for no agreement, carries none of these fields at all
    // rather than a hollow claim that something was accepted.
    ...(termsVersion
      ? { termsAccepted: true, termsAcceptedDate: now, termsVersion }
      : {}),
    updatedDate: now,
    userId
  };
}

function sanitizeBillingAddress(billingAddress = {}) {
  return {
    city: normalizeName(billingAddress.city || ''),
    country: normalizeName(billingAddress.country || '') || 'United States',
    postalCode: String(billingAddress.postalCode || '').trim(),
    state: String(billingAddress.state || '').trim().toUpperCase(),
    street: normalizeName(billingAddress.street || '')
  };
}

async function sendRegistrationConfirmationEmail(db, { event, registration }) {
  const emailSettingsSnap = await db.collection('appSettings').doc('emailInstructions').get();
  const emailSettings = emailSettingsSnap.exists ? emailSettingsSnap.data() : {};

  if (emailSettings.sendRegistrationConfirmations !== true) {
    return;
  }

  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY is not configured. Skipping registration confirmation email.');
    return;
  }

  const area = getEmailInstructionArea(event.eventType);
  const instructionText = cleanText(emailSettings[area.areaId]);
  const coordinatorContact = await getCoordinatorContact(db, area.areaId);
  const replyTo = coordinatorContact.email;
  const subjectStatus = getRegistrationEmailSubjectStatus(registration.status);

  await sendResendEmail({
    html: buildRegistrationConfirmationHtml({
      area,
      coordinatorContact,
      event,
      instructionText,
      registration
    }),
    replyTo,
    subject: `Village Quilters ${subjectStatus}: ${event.title || event.eventType || 'Event'}`,
    text: buildRegistrationConfirmationText({
      area,
      coordinatorContact,
      event,
      instructionText,
      registration
    }),
    to: registration.email
  });
}

// Separate opt-in from sendRegistrationConfirmations: a guild may want the
// registrant's own confirmation on but not want a coordinator inbox getting
// one email per signup (or vice versa) for a busy event. Fires from the same
// post-commit insertion point as the registrant email, once per registration
// event, using whatever registration/payment status is already final at that
// point (including the Square online-card path, which finishes its own
// finalization synchronously inside createRegistration before this runs).
async function sendCoordinatorRegistrationEmail(db, { event, registration }) {
  const emailSettingsSnap = await db.collection('appSettings').doc('emailInstructions').get();
  const emailSettings = emailSettingsSnap.exists ? emailSettingsSnap.data() : {};

  if (emailSettings.sendCoordinatorRegistrationNotifications !== true) {
    return;
  }

  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY is not configured. Skipping coordinator registration notification email.');
    return;
  }

  const area = getEmailInstructionArea(event.eventType);
  const coordinatorContact = await getCoordinatorContact(db, area.areaId);

  if (!coordinatorContact.email) {
    return;
  }

  // Queried fresh rather than reused from the registration transaction, so
  // the stats reflect everything committed up to send time (including this
  // registration and, for the Square path, its now-finalized payment) rather
  // than a pre-transaction snapshot.
  const registrationsSnapshot = await db.collection('registrations')
    .where('eventId', '==', event.id)
    .get();
  const registrations = registrationsSnapshot.docs.map((registrationDoc) => ({
    id: registrationDoc.id,
    ...registrationDoc.data()
  }));
  const summary = computeRegistrationSummary(event, registrations);
  const printUrl = `${getAppOrigin()}/admin/events/${event.id}/registrations/print`;
  const eventTitle = event.title || event.eventType || 'Event';
  const subjectKind = registration.status === 'Waitlisted' ? 'Waitlist Signup' : 'Registration';
  const membershipAddress = await getMembershipAddressForEmail(db, event, registration);

  await sendResendEmail({
    html: buildCoordinatorNotificationHtml({
      event, membershipAddress, printUrl, registration, summary
    }),
    replyTo: registration.email,
    subject: `New ${subjectKind}: ${eventTitle}`,
    text: buildCoordinatorNotificationText({
      event, membershipAddress, printUrl, registration, summary
    }),
    to: coordinatorContact.email
  });
}

// The address is deliberately not on the registration record - the server
// validates it and writes it to the member's PROFILE - so the coordinator's
// email reads it at send time, exactly as the registration sheet does at sync
// time (see the profile lookup in _lib/event-registration-sheet.js). Copying
// it onto the registration instead would mean a new field inside
// validRegistration(), and a firestore.rules edit with it.
//
// Null for a walk-in with no profile yet, which the rows below render as
// "Not set" rather than leaving the coordinator wondering.
async function getMembershipAddressForEmail(db, event, registration) {
  if (!isMembershipEvent(event)) {
    return null;
  }

  const userId = String(registration.userId || '').trim();

  if (!userId) {
    return null;
  }

  const snapshot = await db.collection('users').doc(userId).get();

  return (snapshot.exists ? snapshot.data()?.billingAddress : null) || null;
}

// Labels, not stored values, for the same reason the sheet uses them: the
// coordinator reads this, and 'cell' and 'renewing' are what the app calls
// these answers, not what the member was asked.
//
// Empty for every event type but Membership, which is what keeps this section
// out of an ordinary registration's notification.
function getMembershipEmailRows(event, registration, membershipAddress) {
  if (!isMembershipEvent(event)) {
    return [];
  }

  const address = membershipAddress || {};
  const cityLine = [
    address.city,
    [address.state, address.postalCode].filter(Boolean).join(' ')
  ].filter(Boolean).join(', ');

  return [
    ['Membership', getMembershipRenewalTypeLabel(registration.membershipRenewalType) || 'Not set'],
    ['Phone Type', getMembershipPhoneTypeLabel(registration.membershipPhoneType) || 'Not set'],
    ['Veteran', getMembershipVeteranLabel(registration.membershipVeteran) || 'Not set'],
    ['Skills / Interests', registration.membershipSkills || 'None given'],
    ['Street', address.street || 'Not set'],
    ['City, State ZIP', cityLine || 'Not set']
  ];
}

function getCapacitySummaryText(summary) {
  if (summary.capacityUnlimited) {
    return 'Unlimited capacity';
  }

  if (!summary.capacity) {
    return 'Capacity not set';
  }

  return `${summary.registered}/${summary.capacity} filled (${summary.seatsAvailable} open)`;
}

export function buildCoordinatorNotificationHtml({
  event, membershipAddress = null, printUrl, registration, summary
}) {
  const logoUrl = `${getAppOrigin()}/assets/village-quilters-logo.png`;
  const eventTitle = event.title || event.eventType || 'Event';
  const isWaitlisted = registration.status === 'Waitlisted';
  const membershipRows = getMembershipEmailRows(event, registration, membershipAddress);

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
                      <h1 style="margin:0;color:#fffaf5;font-size:24px;line-height:1.25;">New ${isWaitlisted ? 'Waitlist Signup' : 'Registration'}</h1>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px;">
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">${escapeHtml(registration.name)} just ${isWaitlisted ? 'joined the waitlist for' : 'registered for'} <strong>${escapeHtml(eventTitle)}</strong>.</p>
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#fbf8f3;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">New Registrant</h2>
                  ${buildDetailRowHtml('Name', registration.name)}
                  ${buildDetailRowHtml('Email', registration.email)}
                  ${buildDetailRowHtml('Phone', registration.phone || 'Not set')}
                  ${buildDetailRowHtml('Status', registration.status)}
                  ${buildDetailRowHtml('Payment Status', registration.paymentStatus || 'Pending')}
                  ${registration.eventPaymentRequired ? buildDetailRowHtml('Amount', formatCurrency(registration.amountDue)) : ''}
                </section>
                ${membershipRows.length ? `<section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#fbf8f3;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">Membership Details</h2>
                  ${membershipRows.map(([label, value]) => buildDetailRowHtml(label, value)).join('\n                  ')}
                </section>` : ''}
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#ffffff;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">${escapeHtml(eventTitle)} - Current Status</h2>
                  ${buildDetailRowHtml('Capacity', getCapacitySummaryText(summary))}
                  ${buildDetailRowHtml('Registered', String(summary.registered))}
                  ${buildDetailRowHtml('Waitlisted', String(summary.waitlisted))}
                  ${buildDetailRowHtml('Pending Payment', String(summary.pendingPayment))}
                  ${event.isPaid ? buildDetailRowHtml('Total Paid', formatCurrency(summary.totalPaid)) : ''}
                </section>
                <p style="margin:0;">
                  <a href="${escapeHtml(printUrl)}" style="display:inline-block;background:#225c56;color:#fffaf5;text-decoration:none;font-weight:700;padding:10px 14px;border-radius:6px;">Print Registration List</a>
                </p>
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

export function buildCoordinatorNotificationText({
  event, membershipAddress = null, printUrl, registration, summary
}) {
  const eventTitle = event.title || event.eventType || 'Event';
  const isWaitlisted = registration.status === 'Waitlisted';
  const membershipRows = getMembershipEmailRows(event, registration, membershipAddress);

  return [
    `The Village Quilters, Inc. New ${isWaitlisted ? 'Waitlist Signup' : 'Registration'}`,
    '',
    `${registration.name} just ${isWaitlisted ? 'joined the waitlist for' : 'registered for'} ${eventTitle}.`,
    '',
    `Name: ${registration.name}`,
    `Email: ${registration.email}`,
    `Phone: ${registration.phone || 'Not set'}`,
    `Status: ${registration.status}`,
    `Payment Status: ${registration.paymentStatus || 'Pending'}`,
    registration.eventPaymentRequired ? `Amount: ${formatCurrency(registration.amountDue)}` : '',
    ...(membershipRows.length
      ? ['', 'Membership Details', ...membershipRows.map(([label, value]) => `${label}: ${value}`)]
      : []),
    '',
    `${eventTitle} - Current Status`,
    `Capacity: ${getCapacitySummaryText(summary)}`,
    `Registered: ${summary.registered}`,
    `Waitlisted: ${summary.waitlisted}`,
    `Pending Payment: ${summary.pendingPayment}`,
    event.isPaid ? `Total Paid: ${formatCurrency(summary.totalPaid)}` : '',
    '',
    `Print Registration List: ${printUrl}`
  ].filter((line) => line !== '').join('\n');
}

async function handleMembershipConfirmationRequest(request, response, db, projectId) {
  const idToken = getBearerToken(request);

  if (!idToken) {
    response.status(401).json({ error: 'Missing authorization token.' });
    return;
  }

  const decodedToken = await verifyFirebaseIdToken(idToken, projectId);
  const userId = decodedToken.user_id || decodedToken.sub || decodedToken.uid;

  if (!userId) {
    response.status(401).json({ error: 'Invalid authorization token.' });
    return;
  }

  const profileSnap = await db.collection('users').doc(userId).get();

  if (!profileSnap.exists) {
    response.status(404).json({ error: 'Membership profile was not found.' });
    return;
  }

  const profile = { id: profileSnap.id, ...profileSnap.data() };

  await sendMembershipConfirmationEmail(db, {
    kind: request.body?.kind === 'reactivation' ? 'reactivation' : 'signup',
    profile
  });

  response.status(200).json({ ok: true });
}

async function sendMembershipConfirmationEmail(db, { kind = 'signup', profile }) {
  const emailSettingsSnap = await db.collection('appSettings').doc('emailInstructions').get();
  const emailSettings = emailSettingsSnap.exists ? emailSettingsSnap.data() : {};

  if (emailSettings.sendRegistrationConfirmations !== true) {
    return;
  }

  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY is not configured. Skipping membership confirmation email.');
    return;
  }

  const area = { areaId: 'membership', areaLabel: 'Membership' };
  const instructionText = cleanText(emailSettings.membership);
  const coordinatorContact = await getCoordinatorContact(db, area.areaId);
  const replyTo = coordinatorContact.email;
  const isReactivation = kind === 'reactivation';

  await sendResendEmail({
    html: buildMembershipConfirmationHtml({
      area,
      coordinatorContact,
      instructionText,
      isReactivation,
      profile
    }),
    replyTo,
    subject: isReactivation
      ? 'Village Quilters Membership Reactivation Confirmation'
      : 'Village Quilters Membership Request Confirmation',
    text: buildMembershipConfirmationText({
      area,
      coordinatorContact,
      instructionText,
      isReactivation,
      profile
    }),
    to: profile.email
  });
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
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const textResponse = await resendResponse.text();
  const result = textResponse ? safeJsonParse(textResponse) : {};

  if (!resendResponse.ok) {
    const message = result.message || result.error || 'Resend could not send the registration confirmation email.';
    const error = new Error(message);
    error.statusCode = resendResponse.status;
    throw error;
  }

  return result;
}

function buildRegistrationConfirmationHtml({ area, coordinatorContact, event, instructionText, registration }) {
  const logoUrl = `${getAppOrigin()}/assets/village-quilters-logo.png`;
  const eventTitle = event.title || event.eventType || 'Event';
  const supplyListUrl = event.supplyListUrl || '';
  const instructions = instructionText || 'No additional instructions have been provided for this area.';
  const contactHtml = buildCoordinatorContactHtml(coordinatorContact);
  const confirmationIntro = getRegistrationEmailIntro(area, registration);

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
                      <h1 style="margin:0;color:#fffaf5;font-size:24px;line-height:1.25;">${escapeHtml(getRegistrationEmailHeading(registration.status))}</h1>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px;">
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">Hello ${escapeHtml(registration.name)},</p>
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">${escapeHtml(confirmationIntro)}</p>
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#fbf8f3;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">${escapeHtml(eventTitle)}</h2>
                  ${buildDetailRowHtml('Status', registration.status)}
                  ${buildDetailRowHtml('Event Type', event.eventType || 'Event')}
                  ${isMembershipEvent(event) ? '' : buildDetailRowHtml('Date', formatEventDate(event.date))}
                  ${event.eventType === 'Challenges' || isMembershipEvent(event) ? '' : buildDetailRowHtml('Time', formatTimeRange(event.startTime, event.endTime))}
                  ${isMembershipEvent(event) ? '' : buildDetailRowHtml('Location', event.location || 'To be announced')}
                  ${isMembershipEvent(event) ? '' : buildDetailRowHtml('Presenter', event.presenter || 'To be announced')}
                  ${buildDetailRowHtml('Payment Status', registration.paymentStatus || 'Pending')}
                  ${registration.eventPaymentRequired ? buildDetailRowHtml('Amount', formatCurrency(registration.amountDue)) : ''}
                </section>
                ${contactHtml}
                ${supplyListUrl ? `
                  <p style="margin:0 0 18px;">
                    <a href="${escapeHtml(supplyListUrl)}" style="display:inline-block;background:#225c56;color:#fffaf5;text-decoration:none;font-weight:700;padding:10px 14px;border-radius:6px;">View Supply List</a>
                  </p>
                ` : ''}
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#ffffff;">
                  <h2 style="margin:0 0 8px;color:#225c56;font-size:17px;line-height:1.3;">${escapeHtml(area.areaLabel)} Instructions</h2>
                  <p style="margin:0;white-space:pre-wrap;font-size:15px;line-height:1.55;">${escapeHtml(instructions)}</p>
                </section>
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

function buildDetailRowHtml(label, value) {
  return `<p style="margin:0 0 8px;font-size:15px;line-height:1.45;"><strong style="color:#1d2927;">${escapeHtml(label)}:</strong> ${escapeHtml(value || '')}</p>`;
}

function buildRegistrationConfirmationText({ area, coordinatorContact, event, instructionText, registration }) {
  const coordinatorLines = buildCoordinatorContactText(coordinatorContact);

  return [
    `The Village Quilters, Inc. ${getRegistrationEmailHeading(registration.status)}`,
    '',
    `Hello ${registration.name},`,
    '',
    getRegistrationEmailIntro(area, registration),
    '',
    `Event: ${event.title || event.eventType || 'Event'}`,
    `Status: ${registration.status}`,
    `Event Type: ${event.eventType || 'Event'}`,
    isMembershipEvent(event) ? '' : `Date: ${formatEventDate(event.date)}`,
    event.eventType === 'Challenges' || isMembershipEvent(event) ? '' : `Time: ${formatTimeRange(event.startTime, event.endTime)}`,
    isMembershipEvent(event) ? '' : `Location: ${event.location || 'To be announced'}`,
    isMembershipEvent(event) ? '' : `Presenter: ${event.presenter || 'To be announced'}`,
    `Payment Status: ${registration.paymentStatus || 'Pending'}`,
    registration.eventPaymentRequired ? `Amount: ${formatCurrency(registration.amountDue)}` : '',
    ...coordinatorLines,
    event.supplyListUrl ? `Supply List: ${event.supplyListUrl}` : '',
    '',
    `${area.areaLabel} Instructions:`,
    instructionText || 'No additional instructions have been provided for this area.'
  ].filter((line) => line !== '').join('\n');
}

function getRegistrationEmailSubjectStatus(status) {
  if (status === 'Waitlisted') {
    return 'Waitlist Confirmation';
  }

  if (status === 'Pending Payment') {
    return 'Payment Pending';
  }

  return 'Registration Confirmation';
}

function getRegistrationEmailHeading(status) {
  if (status === 'Pending Payment') {
    return 'Registration Pending Payment';
  }

  if (status === 'Registered') {
    return 'Registration Confirmation';
  }

  return `${status} Confirmation`;
}

function getRegistrationEmailIntro(area, registration) {
  if (registration.status === 'Waitlisted') {
    return `Your ${area.areaLabel.toLowerCase()} waitlist request has been received. `
      + "If a seat opens up, we'll email you a link to claim it yourself - you won't be "
      + "automatically registered or charged. You'll have a few days to claim it before "
      + 'the seat is offered to the next person on the waitlist.';
  }

  if (registration.status === 'Pending Payment') {
    return `Your ${area.areaLabel.toLowerCase()} registration has been received and is pending payment.`;
  }

  if (registration.paymentPreference === 'cash-check-later') {
    return `Your ${area.areaLabel.toLowerCase()} registration has been received. Payment is pending until cash or check is received.`;
  }

  return `Your ${area.areaLabel.toLowerCase()} registration has been received.`;
}

function buildMembershipConfirmationHtml({ area, coordinatorContact, instructionText, isReactivation, profile }) {
  const logoUrl = `${getAppOrigin()}/assets/village-quilters-logo.png`;
  const instructions = instructionText || 'No additional membership instructions have been provided.';
  const headline = isReactivation ? 'Membership Reactivated' : 'Membership Request Received';
  const intro = isReactivation
    ? 'Your membership profile has been reactivated.'
    : 'Your online membership request has been received and is pending review.';
  const contactHtml = buildCoordinatorContactHtml(coordinatorContact);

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
                      <h1 style="margin:0;color:#fffaf5;font-size:24px;line-height:1.25;">${escapeHtml(headline)}</h1>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px;">
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">Hello ${escapeHtml(profile.name || profile.email)},</p>
                <p style="margin:0 0 18px;font-size:16px;line-height:1.55;">${escapeHtml(intro)}</p>
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#fbf8f3;">
                  <h2 style="margin:0 0 12px;color:#225c56;font-size:19px;line-height:1.3;">Membership Summary</h2>
                  ${buildDetailRowHtml('Name', profile.name || '')}
                  ${buildDetailRowHtml('Email', profile.email || '')}
                  ${buildDetailRowHtml('Phone', profile.phone || '')}
                  ${buildDetailRowHtml('Membership Status', profile.membershipStatus || 'Pending')}
                </section>
                ${contactHtml}
                <section style="margin:0 0 18px;padding:16px;border:1px solid #e3d9ce;background:#ffffff;">
                  <h2 style="margin:0 0 8px;color:#225c56;font-size:17px;line-height:1.3;">${escapeHtml(area.areaLabel)} Instructions</h2>
                  <p style="margin:0;white-space:pre-wrap;font-size:15px;line-height:1.55;">${escapeHtml(instructions)}</p>
                </section>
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

function buildMembershipConfirmationText({ area, coordinatorContact, instructionText, isReactivation, profile }) {
  const coordinatorLines = buildCoordinatorContactText(coordinatorContact);

  return [
    isReactivation
      ? 'The Village Quilters, Inc. Membership Reactivated'
      : 'The Village Quilters, Inc. Membership Request Received',
    '',
    `Hello ${profile.name || profile.email},`,
    '',
    isReactivation
      ? 'Your membership profile has been reactivated.'
      : 'Your online membership request has been received and is pending review.',
    '',
    `Name: ${profile.name || ''}`,
    `Email: ${profile.email || ''}`,
    `Phone: ${profile.phone || ''}`,
    `Membership Status: ${profile.membershipStatus || 'Pending'}`,
    ...coordinatorLines,
    '',
    `${area.areaLabel} Instructions:`,
    instructionText || 'No additional membership instructions have been provided.'
  ].join('\n');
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

function getAppOrigin() {
  return process.env.APP_ORIGIN
    || process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    || process.env.VERCEL_URL && `https://${process.env.VERCEL_URL}`
    || 'https://vq-event-management.vercel.app';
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
      month: '2-digit',
      day: '2-digit',
      year: 'numeric'
    }).format(parsed);
}

function formatTimeRange(startTime, endTime) {
  if (!startTime || !endTime) {
    return 'Time TBD';
  }

  return `${formatClockTime(startTime)} - ${formatClockTime(endTime)}`;
}

function formatClockTime(value) {
  const [hourText, minute = '00'] = String(value || '').split(':');
  const hour = Number(hourText || 0);
  const suffix = hour >= 12 ? 'p.m.' : 'a.m.';
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${minute} ${suffix}`;
}

function formatCurrency(value) {
  return new Intl.NumberFormat('en-US', {
    currency: 'USD',
    style: 'currency'
  }).format(Number(value || 0));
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

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}
