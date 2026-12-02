import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch
} from 'firebase/firestore';
import { auth } from '../lib/firebase.js';
import { db } from '../lib/firebase.js';
import { syncEventRegistrantNames } from './eventRegistrantNames.js';

const registrationsCollection = () => collection(db, 'registrations');
const paymentsCollection = () => collection(db, 'payments');
const auditLogsCollection = () => collection(db, 'auditLogs');
const squareWebhookEventsCollection = () => collection(db, 'squareWebhookEvents');

export function subscribeToRegistrations(onNext, onError) {
  const registrationsQuery = query(registrationsCollection(), orderBy('registrationDate', 'desc'));
  return onSnapshot(registrationsQuery, onNext, onError);
}

// One-time fetch (not a subscription) for the standalone registration-list
// print page reached via a coordinator email link - that page has no other
// state to keep live-updated once it renders. Firestore rules already scope
// this to admins with viewRegistrations (or the registrant's own record), so
// no extra permission check is required here.
export async function getRegistrationsForEvent(eventId) {
  if (!eventId) {
    return [];
  }

  const registrationsQuery = query(registrationsCollection(), where('eventId', '==', eventId));
  const snapshot = await getDocs(registrationsQuery);

  return snapshot.docs.map((registrationDoc) => ({ id: registrationDoc.id, ...registrationDoc.data() }));
}

export function subscribeToUserRegistrations(userId, onNext, onError) {
  if (!userId) {
    return () => {};
  }

  const registrationsQuery = query(
    registrationsCollection(),
    where('userId', '==', userId)
  );

  return onSnapshot(registrationsQuery, onNext, onError);
}

// Registration payments only. On 2026-12-02 production held 913 payment documents
// and 907 of them were entityType 'Membership' with registrationId '' - CSV member
// import bookkeeping that can never match a registration. The unscoped listener
// this replaced read all 913 on every panel mount to use the other six, which was
// the entirety of this project's Google Cloud bill (Firestore read ops was the
// only non-zero SKU). getPaymentHistoryForRegistration() sorts its own result, so
// there is deliberately no orderBy here - a lone equality filter needs no
// composite index, while entityType + orderBy(createdDate) would.
export function subscribeToAllRegistrationPayments(onNext, onError) {
  const paymentsQuery = query(paymentsCollection(), where('entityType', '==', 'Registration'));
  return onSnapshot(paymentsQuery, onNext, onError);
}

// One member's payment rows, for UserControlPanel's expanded Details panel - the
// only place that needs them. Everything else there reads membershipPayment*
// off the profile, and every writer of a payment row updates those profile fields
// in the same operation (api/admin-create-user.js:128,
// api/admin-update-user-profile.js:193, and the CSV import at
// configurationService.js:1211/1256), so an empty row set is a missing *history*,
// never a missing status. Verified against production: all 257 profiles agreed
// with their latest row. Filtering to entityType stays in
// getMembershipPaymentHistory() so this remains a single-filter query.
export function subscribeToMembershipPaymentsForUser(userIds, onNext, onError) {
  const ids = [...new Set((userIds || []).filter(Boolean))].slice(0, 30);

  if (!ids.length) {
    onNext({ docs: [] });
    return () => {};
  }

  const paymentsQuery = query(paymentsCollection(), where('entityId', 'in', ids));
  return onSnapshot(paymentsQuery, onNext, onError);
}

// One-time read of a member's payment rows, for seeding UserControlPanel's edit
// form. The form has to seed from the latest row rather than from the profile:
// status, amount and method agree in both places, but the row's note carries the
// CSV import mode - "Membership marked paid from CSV import (Annual Refresh)."
// against the profile's "...from CSV import." - for 250 of the 257 profiles in
// production. Seeding from the profile and saving would quietly shorten that
// audit note on every one of them.
export async function fetchMembershipPaymentsForUser(userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean))].slice(0, 30);

  if (!ids.length) {
    return [];
  }

  const snapshot = await getDocs(query(paymentsCollection(), where('entityId', 'in', ids)));

  return snapshot.docs.map((paymentDoc) => ({ id: paymentDoc.id, ...paymentDoc.data() }));
}

export function subscribeToSquareWebhookEvents(onNext, onError) {
  const webhookEventsQuery = query(squareWebhookEventsCollection(), orderBy('receivedAt', 'desc'));
  return onSnapshot(webhookEventsQuery, onNext, onError);
}

export async function resolvePaymentReviewItem(reviewId, resolutionNote) {
  const currentUser = auth.currentUser;

  if (!currentUser) {
    throw new Error('You must be signed in to resolve payment review items.');
  }

  const idToken = await currentUser.getIdToken();
  const response = await fetch('/api/admin-update-registration-payment', {
    body: JSON.stringify({ action: 'resolvePaymentReview', resolutionNote, reviewId }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Payment review item could not be resolved.');
  }

  return result;
}

// Asks Square what became of a refund it accepted as pending, and applies the
// answer. Returns the server's own wording rather than a status code, because
// the useful part for the admin is what to do next - wait, or go into Square.
export async function checkSquareRefundStatus(registrationId) {
  const currentUser = auth.currentUser;

  if (!currentUser) {
    throw new Error('You must be signed in to check a refund with Square.');
  }

  const idToken = await currentUser.getIdToken();
  const response = await fetch('/api/admin-update-registration-payment', {
    body: JSON.stringify({ action: 'checkSquareRefund', registrationId }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'The refund could not be checked with Square.');
  }

  return result;
}

export function subscribeToRegistrationPayments(registrationId, userId, onNext, onError) {
  if (!registrationId) {
    return () => {};
  }

  const paymentConstraints = [
    where('entityType', '==', 'Registration'),
    where('registrationId', '==', registrationId)
  ];

  if (userId) {
    paymentConstraints.push(where('userId', '==', userId));
  }

  const paymentsQuery = query(paymentsCollection(), ...paymentConstraints);

  return onSnapshot(paymentsQuery, onNext, onError);
}

// Membership-type payments carry no userId field - only entityId, set to the
// member's own users/{uid} document ID at write time
// (buildMembershipPaymentRecord() in admin-update-user-profile.js). Firestore
// rules gate a self-read on entityId === auth uid to match.
export function subscribeToMembershipPayments(userId, onNext, onError) {
  if (!userId) {
    return () => {};
  }

  const paymentsQuery = query(
    paymentsCollection(),
    where('entityType', '==', 'Membership'),
    where('entityId', '==', userId)
  );

  return onSnapshot(paymentsQuery, onNext, onError);
}

export async function lookupRegistrationEmail(email, eventId = '') {
  const idToken = await getMatchingUserIdToken(email);
  const response = await fetch('/api/registration-lookup', {
    body: JSON.stringify({ email, eventId }),
    headers: {
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Email lookup failed.');
  }

  return result;
}

export async function createRegistration(registrationData) {
  const idToken = await getMatchingUserIdToken(registrationData.email);
  const response = await fetch('/api/create-registration', {
    body: JSON.stringify(registrationData),
    headers: {
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Registration could not be completed.');
  }

  return result;
}

// Deliberately does not use getMatchingUserIdToken - that helper only
// forwards a token when the signed-in user's own email equals the
// registrant's, which is never true here (the admin is registering someone
// else). This always sends the signed-in admin's own identity; the server
// re-derives and re-checks their permission from their own stored profile,
// never from anything this payload claims.
export async function createAdminRegistration(registrationData) {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to register a member.');
  }

  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({ ...registrationData, action: 'adminRegister' }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Registration could not be completed.');
  }

  return result;
}

export async function loadSquarePaymentConfig() {
  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({ action: 'squareConfig' }),
    headers: {
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Payment setup could not be loaded.');
  }

  return result;
}

export async function beginSquareReservation(registrationData) {
  const idToken = await getMatchingUserIdToken(registrationData.email);
  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({
      ...registrationData,
      action: 'beginSquareReservation'
    }),
    headers: {
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Seat hold could not be created.');
  }

  return result;
}

// Best-effort - a registrant backing out on Cancel shouldn't be blocked by a
// release call failing, so callers fire this and move on rather than await
// error handling the way the other registration calls do.
export function releaseReservation(reservationId, reservationToken) {
  if (!reservationId || !reservationToken) {
    return Promise.resolve();
  }

  return fetch('/api/create-registration', {
    body: JSON.stringify({
      action: 'releaseReservation',
      reservationId,
      reservationToken
    }),
    headers: {
      'Content-Type': 'application/json'
    },
    keepalive: true,
    method: 'POST'
  }).catch(() => {});
}

export async function sendMembershipConfirmation(kind = 'signup') {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('Sign in again before sending the membership confirmation.');
  }

  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({
      action: 'sendMembershipConfirmation',
      kind
    }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Membership confirmation email could not be sent.');
  }

  return result;
}

export async function startRegistrationEmailVerification(email, eventId = '') {
  const response = await fetch('/api/registration-lookup', {
    body: JSON.stringify({
      action: 'startEmailVerification',
      email,
      eventId
    }),
    headers: {
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Verification email could not be sent.');
  }

  return result;
}

export async function verifyRegistrationEmailCode({ challengeId, code, email, eventId = '' }) {
  const response = await fetch('/api/registration-lookup', {
    body: JSON.stringify({
      action: 'verifyEmailCode',
      challengeId,
      code,
      email,
      eventId
    }),
    headers: {
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Email verification failed.');
  }

  return result;
}

export async function loadPublicRegistrationCounts(eventIds = []) {
  const targetEventIds = eventIds.filter(Boolean);

  if (!targetEventIds.length) {
    return {};
  }

  const params = new URLSearchParams({
    eventIds: targetEventIds.join(',')
  });
  const response = await fetch(`/api/public-registration-counts?${params.toString()}`);
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Registration counts could not be loaded.');
  }

  return result.counts || {};
}

export async function updateRegistrationStatus(registrationId, status, actorProfile) {
  const registrationRef = doc(db, 'registrations', registrationId);
  const registrationSnap = await getDoc(registrationRef);

  if (!registrationSnap.exists()) {
    throw new Error('Registration record could not be found.');
  }

  const before = registrationSnap.data();
  const batch = writeBatch(db);

  batch.update(registrationRef, { status });
  batch.set(doc(auditLogsCollection()), {
    action: status === 'Cancelled' ? 'Cancel' : 'Update',
    actorEmail: actorProfile?.email || '',
    actorName: actorProfile?.name || actorProfile?.email || 'Unknown Admin',
    actorRole: actorProfile?.role || '',
    actorUserId: actorProfile?.userId || actorProfile?.id || '',
    after: { status },
    before,
    createdDate: serverTimestamp(),
    entityId: registrationId,
    entityType: 'Registration',
    summary: `Updated registration "${before.name || before.email || registrationId}" to ${status}`
  });

  await batch.commit();

  // After the commit, not inside the batch: the rebuild reads the state it is
  // summarising. A cancelled member drops off the member-visible list here.
  return syncEventRegistrantNames(before.eventId);
}

export async function updateRegistrationPayment(registrationId, paymentData) {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to update registration payments.');
  }

  const response = await fetch('/api/admin-update-registration-payment', {
    body: JSON.stringify({
      ...paymentData,
      registrationId
    }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Payment could not be updated.');
  }

  return result;
}

export async function cancelRegistration(registrationId, { cancelNote = '' } = {}) {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to cancel registrations.');
  }

  const response = await fetch('/api/admin-update-registration-payment', {
    body: JSON.stringify({
      action: 'cancelRegistration',
      cancelNote,
      registrationId
    }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Registration could not be cancelled.');
  }

  return result;
}

// No auth token - the claim link's own token, emailed only to the
// waitlisted member, is what authorizes this. Matches the magic-link design
// already used for login recovery, so no sign-in is required to claim.
export async function claimWaitlistOffer({ confirmed = false, registrationId, squarePaymentToken = '', token }) {
  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({
      action: 'claimWaitlistOffer',
      confirmed,
      registrationId,
      squarePaymentToken,
      token
    }),
    headers: {
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'This offer could not be claimed.');
  }

  return result;
}

// Turning the seat down from the offer email. Authorized by the same link
// token as claiming, so it needs no sign-in.
export async function declineWaitlistOffer({ registrationId, token }) {
  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({
      action: 'declineWaitlistOffer',
      registrationId,
      token
    }),
    headers: {
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'This offer could not be declined.');
  }

  return result;
}

// The admin recording that same decline after speaking to the member.
export async function passWaitlistOffer(registrationId) {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to manage the waitlist.');
  }

  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({
      action: 'passWaitlistOffer',
      registrationId
    }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'This offer could not be passed on.');
  }

  return result;
}

export async function manuallyPromoteWaitlisted(registrationId) {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to manage the waitlist.');
  }

  const response = await fetch('/api/create-registration', {
    body: JSON.stringify({
      action: 'manuallyPromoteWaitlisted',
      registrationId
    }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Registration could not be promoted.');
  }

  return result;
}

async function parseJsonResponse(response) {
  const contentType = response.headers.get('content-type') || '';
  const bodyText = await response.text();

  if (contentType.includes('application/json')) {
    try {
      return bodyText ? JSON.parse(bodyText) : {};
    } catch {
      return { error: bodyText || 'Unexpected server response.' };
    }
  }

  if (!bodyText) {
    return {};
  }

  try {
    return JSON.parse(bodyText);
  } catch {
    return { error: bodyText };
  }
}

async function getMatchingUserIdToken(email) {
  const currentUser = auth?.currentUser;

  if (!currentUser || normalizeEmail(currentUser.email) !== normalizeEmail(email)) {
    return '';
  }

  return currentUser.getIdToken();
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}
