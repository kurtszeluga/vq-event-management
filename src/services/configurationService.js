import {
  collection,
  doc,
  deleteField,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch
} from 'firebase/firestore';
import { auth, db } from '../lib/firebase.js';
import { applyMemberDirectorySync, syncMemberDirectoryProfile } from './memberDirectoryProfile.js';
import { normalizePermissions } from '../data/userRoles.js';
import {
  applyServiceAccountLock,
  isServiceAccount,
  normalizeProfileTags
} from '../../shared/profileTags.js';
import {
  DEFAULT_MEMBERSHIP_FEE_SCHEDULE,
  getMembershipYear,
  toGuildTimestampMillis,
  toMembershipDuesSettings
} from '../../shared/membershipDues.js';

const membershipSettingsRef = () => doc(db, 'appSettings', 'membership');
const paymentSettingsRef = () => doc(db, 'appSettings', 'paymentSettings');
const emailInstructionsRef = () => doc(db, 'appSettings', 'emailInstructions');
const directorySettingsRef = () => doc(db, 'appSettings', 'directorySettings');
const registrationSheetSettingsRef = () => doc(db, 'appSettings', 'registrationSheets');
const membersCollection = () => collection(db, 'members');
const usersCollection = () => collection(db, 'users');
const eventLocationsCollection = () => collection(db, 'eventLocationDefaults');
const eventTimeOptionsCollection = () => collection(db, 'eventTimeDefaults');
const businessTypeDefaultsCollection = () => collection(db, 'businessTypeDefaults');
const coordinatorAssignmentsCollection = () => collection(db, 'coordinatorAssignments');
const auditLogsCollection = () => collection(db, 'auditLogs');
const paymentsCollection = () => collection(db, 'payments');

export const COORDINATOR_ASSIGNMENT_AREAS = [
  {
    areaId: 'programs',
    areaLabel: 'Programs',
    coveredTypes: ['Class (Half Day)', 'Class (Full Day)', 'Lecture', 'Retreat'],
    groupLabel: 'Programs',
    sortOrder: 10
  },
  {
    areaId: 'workshops',
    areaLabel: 'Workshops',
    coveredTypes: ['Workshop'],
    groupLabel: 'Other Areas',
    sortOrder: 20
  },
  {
    areaId: 'challenges',
    areaLabel: 'Challenges',
    coveredTypes: ['Challenges'],
    groupLabel: 'Other Areas',
    sortOrder: 30
  },
  {
    areaId: 'business-listings',
    areaLabel: 'Business Listings',
    coveredTypes: ['Business Listing'],
    groupLabel: 'Other Areas',
    sortOrder: 40
  },
  {
    areaId: 'for-sale',
    areaLabel: 'For Sale',
    coveredTypes: ['For Sale'],
    groupLabel: 'Other Areas',
    sortOrder: 50
  },
  {
    areaId: 'membership',
    areaLabel: 'Membership',
    coveredTypes: ['Membership'],
    groupLabel: 'Other Areas',
    sortOrder: 60
  }
];

export const DEFAULT_MEMBERSHIP_SETTINGS = {
  matchByEmail: true,
  matchByPhone: false,
  requireMembershipCheck: false,
  termsText: '',
  termsVersion: ''
};

export const DEFAULT_PAYMENT_SETTINGS = {
  allowAppInitiatedRefunds: false,
  defaultServiceFee: 1,
  enableApplePay: false,
  enableCardPayments: true,
  enableGooglePay: false,
  // Guild membership dues. Two rates and the day each one starts - see
  // shared/membershipDues.js for why it is expressed as starts rather than
  // ranges. These are the values a Membership event copies in when it is
  // saved; they are not read back at registration time.
  membershipEarlyFee: DEFAULT_MEMBERSHIP_FEE_SCHEDULE.earlyFee,
  membershipEarlyStart: DEFAULT_MEMBERSHIP_FEE_SCHEDULE.earlyStart,
  membershipRegularFee: DEFAULT_MEMBERSHIP_FEE_SCHEDULE.regularFee,
  membershipRegularStart: DEFAULT_MEMBERSHIP_FEE_SCHEDULE.regularStart
};

export const DEFAULT_DIRECTORY_SETTINGS = {
  directoryNote: '',
  enableMemberDirectory: false,
  showCityState: true,
  showEmail: true,
  // Lets a signed-in member see who else is registered for an event, names
  // only. Off by default: event attendance is more exposing than being listed
  // in the directory, so the board switches it on deliberately.
  showEventRegistrantNames: false,
  showFullAddress: false,
  showPhone: true
};

// Mirrors DEFAULT_REGISTRATION_SHEET_SETTINGS in
// api/_lib/event-registration-sheet.js, which is the half that matters: the
// server reads this document before it will write anything to Drive. Off with
// no folder is the state a project that has never set this up is already in,
// so the feature stays dormant until somebody fills both in.
export const DEFAULT_REGISTRATION_SHEET_SETTINGS = {
  driveFolderId: '',
  enableRegistrationSheets: false
};

export const EMAIL_INSTRUCTION_AREAS = [
  {
    areaId: 'programs',
    areaLabel: 'Programs',
    helperText: 'Used for Class Half Day, Class Full Day, Lecture, and Retreat registration confirmations.'
  },
  {
    areaId: 'workshops',
    areaLabel: 'Workshops',
    helperText: 'Used for Workshop registration confirmations.'
  },
  {
    areaId: 'challenges',
    areaLabel: 'Challenges',
    helperText: 'Used for Challenge registration confirmations.'
  },
  {
    areaId: 'membership',
    areaLabel: 'Membership',
    helperText: 'Used for membership signup and membership status emails.'
  }
];

export const DEFAULT_EMAIL_INSTRUCTIONS = {
  challenges: '',
  membership: '',
  programs: '',
  sendCoordinatorRefundNotifications: false,
  sendCoordinatorRegistrationNotifications: false,
  sendRegistrationConfirmations: false,
  workshops: ''
};

export function subscribeToMembershipSettings(onNext, onError) {
  return onSnapshot(
    membershipSettingsRef(),
    (snapshot) => {
      onNext(snapshot.exists() ? {
        ...DEFAULT_MEMBERSHIP_SETTINGS,
        ...snapshot.data()
      } : DEFAULT_MEMBERSHIP_SETTINGS);
    },
    onError
  );
}

export function subscribeToPaymentSettings(onNext, onError) {
  return onSnapshot(
    paymentSettingsRef(),
    (snapshot) => {
      onNext(snapshot.exists() ? {
        ...DEFAULT_PAYMENT_SETTINGS,
        ...snapshot.data()
      } : DEFAULT_PAYMENT_SETTINGS);
    },
    onError
  );
}

export function subscribeToDirectorySettings(onNext, onError) {
  return onSnapshot(
    directorySettingsRef(),
    (snapshot) => {
      onNext(snapshot.exists() ? {
        ...DEFAULT_DIRECTORY_SETTINGS,
        ...snapshot.data()
      } : DEFAULT_DIRECTORY_SETTINGS);
    },
    onError
  );
}

// One-time read for the registration list page, which has no other live state
// to keep in step and only needs to know whether the feature is switched on.
export async function getRegistrationSheetSettings() {
  const snapshot = await getDoc(registrationSheetSettingsRef());

  return snapshot.exists()
    ? { ...DEFAULT_REGISTRATION_SHEET_SETTINGS, ...snapshot.data() }
    : DEFAULT_REGISTRATION_SHEET_SETTINGS;
}

export function subscribeToRegistrationSheetSettings(onNext, onError) {
  return onSnapshot(
    registrationSheetSettingsRef(),
    (snapshot) => {
      onNext(snapshot.exists() ? {
        ...DEFAULT_REGISTRATION_SHEET_SETTINGS,
        ...snapshot.data()
      } : DEFAULT_REGISTRATION_SHEET_SETTINGS);
    },
    onError
  );
}

export function subscribeToEmailInstructions(onNext, onError) {
  return onSnapshot(
    emailInstructionsRef(),
    (snapshot) => {
      onNext(snapshot.exists() ? {
        ...DEFAULT_EMAIL_INSTRUCTIONS,
        ...snapshot.data()
      } : DEFAULT_EMAIL_INSTRUCTIONS);
    },
    onError
  );
}

export function subscribeToMembers(onNext, onError) {
  const membersQuery = query(membersCollection(), orderBy('name', 'asc'));
  return onSnapshot(membersQuery, onNext, onError);
}

// Unordered on purpose. Firestore drops a document that has no value for the
// field an orderBy names, so ordering by 'name' here silently hid any profile
// whose name had never been set - from a card whose whole job is to find
// member profiles, with no sign that anything was missing. The card sorts by
// last name in the browser anyway (sortMembersByLastName), so the ordering was
// doing nothing the list needed.
export function subscribeToMembershipProfiles(onNext, onError) {
  const profilesQuery = query(usersCollection());
  return onSnapshot(
    profilesQuery,
    (snapshot) => {
      onNext({
        docs: snapshot.docs.filter((profileDoc) => profileDoc.data().role !== 'Super User')
      });
    },
    onError
  );
}

export function subscribeToActiveMemberDirectoryProfiles(onNext, onError) {
  const profilesQuery = query(
    collection(db, 'memberDirectoryProfiles'),
    orderBy('sortKey', 'asc')
  );

  return onSnapshot(profilesQuery, onNext, onError);
}

export function subscribeToEventLocationDefaults(onNext, onError) {
  const locationsQuery = query(eventLocationsCollection(), orderBy('sortOrder', 'asc'));
  return onSnapshot(locationsQuery, onNext, onError);
}

export function subscribeToEventTimeDefaults(onNext, onError) {
  const timesQuery = query(eventTimeOptionsCollection(), orderBy('sortOrder', 'asc'));
  return onSnapshot(timesQuery, onNext, onError);
}

export function subscribeToBusinessTypeDefaults(onNext, onError) {
  const businessTypesQuery = query(businessTypeDefaultsCollection(), orderBy('sortOrder', 'asc'));
  return onSnapshot(businessTypesQuery, onNext, onError);
}

export function subscribeToActiveBusinessTypeDefaults(onNext, onError) {
  return subscribeToBusinessTypeDefaults(
    (snapshot) => {
      onNext(snapshot.docs
        .map((typeDoc) => ({ id: typeDoc.id, ...typeDoc.data() }))
        .filter((businessType) => businessType.isActive !== false));
    },
    onError
  );
}

export function subscribeToCoordinatorAssignments(onNext, onError) {
  const coordinatorQuery = query(coordinatorAssignmentsCollection(), orderBy('sortOrder', 'asc'));
  return onSnapshot(coordinatorQuery, onNext, onError);
}

export function subscribeToActiveEventLocationDefaults(onNext, onError) {
  return subscribeToEventLocationDefaults(
    (snapshot) => {
      onNext(snapshot.docs
        .map((locationDoc) => ({ id: locationDoc.id, ...locationDoc.data() }))
        .filter((location) => location.isActive !== false));
    },
    onError
  );
}

export function subscribeToActiveEventTimeDefaults(onNext, onError) {
  return subscribeToEventTimeDefaults(
    (snapshot) => {
      onNext(snapshot.docs
        .map((timeDoc) => ({ id: timeDoc.id, ...timeDoc.data() }))
        .filter((timeOption) => timeOption.isActive !== false));
    },
    onError
  );
}

export async function saveMembershipSettings(settings, actorProfile) {
  const batch = writeBatch(db);
  const payload = {
    matchByEmail: true,
    matchByPhone: false,
    requireMembershipCheck: Boolean(settings.requireMembershipCheck),
    termsText: cleanText(settings.termsText),
    termsVersion: cleanText(settings.termsVersion),
    updatedDate: serverTimestamp()
  };

  // Deliberately a full set, NOT { merge: true }. firestore.rules validates
  // this document with keys().hasOnly(...), and under a merge
  // request.resource.data is the *merged* result - so any field this payload
  // once wrote and no longer writes stays on the stored document and fails
  // that check on every future save, with no way to clear it from the app.
  // That is what broke the Membership Check card: allowAdminSkipMembershipCheck
  // was dropped from this payload in 89aba62 (2026-07-26) while production's
  // appSettings/membership kept the key, so every save after 2026-07-22 was
  // denied as a permission error. A full set makes the payload authoritative
  // and clears the orphan on the first successful save. Any field added here
  // must also be added to validMembershipSettings() in firestore.rules.
  batch.set(membershipSettingsRef(), payload);
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: 'membership',
    summary: 'Updated membership check settings'
  });

  return batch.commit();
}

export async function savePaymentSettings(settings, actorProfile) {
  const batch = writeBatch(db);
  const payload = {
    allowAppInitiatedRefunds: Boolean(settings.allowAppInitiatedRefunds),
    defaultServiceFee: Number(settings.defaultServiceFee || 0),
    enableApplePay: Boolean(settings.enableApplePay),
    enableCardPayments: Boolean(settings.enableCardPayments),
    enableGooglePay: Boolean(settings.enableGooglePay),
    // Normalized before the write so a half-typed start date cannot be stored.
    // validPaymentSettings() in firestore.rules only checks the types; this is
    // what keeps the values meaningful.
    ...toMembershipDuesSettings(settings),
    updatedDate: serverTimestamp()
  };

  // Full set, not a merge - see the note on saveMembershipSettings. The
  // payload covers every field validPaymentSettings() allows, and the only
  // readers (getPaymentSettings in create-registration.js and
  // admin-update-registration-payment.js) take fields it writes.
  batch.set(paymentSettingsRef(), payload);
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: 'paymentSettings',
    summary: 'Updated payment settings'
  });

  return batch.commit();
}

// Built from DEFAULT_DIRECTORY_SETTINGS rather than a hand-listed set of
// fields. The hand-listed version silently dropped whichever setting was added
// last: the checkbox moved, the save reported success, and the subscription
// then re-emitted the stored document without it, so the box sprang back. A
// setting that exists in the defaults and on the form is now written by
// construction.
export function buildDirectorySettingsPayload(settings = {}) {
  return Object.keys(DEFAULT_DIRECTORY_SETTINGS).reduce((payload, key) => ({
    ...payload,
    [key]: typeof DEFAULT_DIRECTORY_SETTINGS[key] === 'boolean'
      ? Boolean(settings[key])
      : cleanText(settings[key])
  }), {});
}

export async function saveDirectorySettings(settings, actorProfile) {
  const batch = writeBatch(db);
  const payload = {
    ...buildDirectorySettingsPayload(settings),
    updatedDate: serverTimestamp()
  };

  // Full set, not a merge - see the note on saveMembershipSettings. Safe
  // because the payload is built from DEFAULT_DIRECTORY_SETTINGS, so it always
  // carries every declared setting. It also writes showEventRegistrantNames
  // onto documents saved before that setting existed, which firestore.rules
  // reads directly at registrantNamesEnabled() - a missing field there is a
  // rules evaluation error rather than a clean false.
  batch.set(directorySettingsRef(), payload);
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: 'directorySettings',
    summary: 'Updated member directory settings'
  });

  return batch.commit();
}

// Accepts what a board member will actually paste. Opening the Shared Drive
// folder in a browser and copying the address gives
// https://drive.google.com/drive/folders/<id>?usp=sharing, and asking someone
// to extract the id by hand is how you get a trailing '?usp=sharing' saved as
// part of the id and a sync that fails on a folder that is plainly there.
// A bare id is passed through untouched.
export function normalizeDriveFolderId(value) {
  const text = cleanText(value);

  if (!text) {
    return '';
  }

  const fromUrl = /\/folders\/([a-zA-Z0-9_-]+)/.exec(text);

  if (fromUrl) {
    return fromUrl[1];
  }

  // Also covers the ?id= form that some Drive links and the API console use.
  const fromQuery = /[?&]id=([a-zA-Z0-9_-]+)/.exec(text);

  if (fromQuery) {
    return fromQuery[1];
  }

  return text;
}

export function buildRegistrationSheetSettingsPayload(settings = {}) {
  return {
    driveFolderId: normalizeDriveFolderId(settings.driveFolderId),
    enableRegistrationSheets: Boolean(settings.enableRegistrationSheets)
  };
}

export async function saveRegistrationSheetSettings(settings, actorProfile) {
  const batch = writeBatch(db);
  const payload = {
    ...buildRegistrationSheetSettingsPayload(settings),
    updatedDate: serverTimestamp()
  };

  // Full set, not a merge - see the note on saveMembershipSettings. The payload
  // always carries every declared field, so the hasOnly() list in
  // firestore.rules has nothing to trip over.
  batch.set(registrationSheetSettingsRef(), payload);
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: 'registrationSheets',
    summary: 'Updated Google Sheet registration settings'
  });

  return batch.commit();
}

export async function saveEmailInstructions(instructions, actorProfile) {
  const batch = writeBatch(db);
  const payload = {
    challenges: cleanText(instructions.challenges),
    membership: cleanText(instructions.membership),
    programs: cleanText(instructions.programs),
    sendCoordinatorRefundNotifications: Boolean(instructions.sendCoordinatorRefundNotifications),
    sendCoordinatorRegistrationNotifications: Boolean(instructions.sendCoordinatorRegistrationNotifications),
    sendRegistrationConfirmations: Boolean(instructions.sendRegistrationConfirmations),
    workshops: cleanText(instructions.workshops),
    updatedDate: serverTimestamp()
  };

  // Full set, not a merge - see the note on saveMembershipSettings. The
  // payload covers every field validEmailInstructions() allows, and every
  // server-side reader takes one of sendRegistrationConfirmations,
  // sendCoordinatorRegistrationNotifications,
  // sendCoordinatorRefundNotifications or membership, all written here.
  // This document is not world-readable, so unlike the other three its stored
  // shape could not be checked from outside; a full set is the safe direction
  // either way, since it clears an orphan rather than tripping over one.
  batch.set(emailInstructionsRef(), payload);
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: 'emailInstructions',
    summary: 'Updated email confirmation instructions'
  });

  return batch.commit();
}

export async function sendEmailInstructionsTest({ areaId, instructions, recipientEmail }) {
  const idToken = await auth?.currentUser?.getIdToken();

  if (!idToken) {
    throw new Error('Sign in again before sending a test email.');
  }

  const response = await fetch('/api/admin-update-user-profile', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      action: 'sendEmailInstructionsTest',
      areaId,
      instructions,
      recipientEmail
    })
  });
  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(result.error || 'Unable to send the test email.');
  }

  return result;
}

export async function saveMember(member, actorProfile) {
  const batch = writeBatch(db);
  const memberRef = member.id ? doc(db, 'members', member.id) : doc(membersCollection());
  const payload = buildMemberPayload(member, memberRef.id);

  batch.set(memberRef, payload, { merge: true });
  await addMembershipSyncWrites(batch, [payload]);
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: memberRef.id,
    summary: `Saved member "${payload.name || payload.email || payload.phone}"`
  });

  return batch.commit();
}

export async function saveMembershipProfile(profile, actorProfile) {
  const batch = writeBatch(db);
  const profileRef = profile.id ? doc(db, 'users', profile.id) : doc(usersCollection());
  const profileSnap = profile.id ? await getDoc(profileRef) : null;
  const before = profileSnap?.exists() ? { id: profileRef.id, ...profileSnap.data() } : {};
  const payload = buildManualMembershipProfile(profile, before, profileRef.id);

  batch.set(profileRef, payload, { merge: false });
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    before,
    entityId: profileRef.id,
    summary: `Saved membership profile "${payload.name || payload.email || payload.phone}"`
  });

  await batch.commit();
  // Firestore's directory rule reads users/{id} with get(), which only sees
  // the database as it stood before this commit - batching this write with
  // the profile write above means a brand-new or newly-eligible profile
  // would look like it doesn't exist yet, and the whole batch gets refused.
  // Syncing after the profile write has landed avoids that entirely.
  await syncMemberDirectoryProfile(profileRef.id, payload);

  // A coordinator assignment holds a copy of the assignee's name, email and
  // phone, and the public event feed publishes that copy - so a rename here
  // has to reach it or the old name keeps showing on live event cards. Also
  // after the commit, and for the same reason the directory sync is: a
  // refusal must not roll back the profile the admin just saved.
  //
  // Only a Super User attempts it, because that is exactly what
  // firestore.rules requires for coordinatorAssignments. An ordinary admin
  // with member-management rights would simply be refused, so asking would
  // turn a working save into a failed one.
  if (actorProfile?.role === 'Super User') {
    await refreshCoordinatorAssignmentsForProfile(profileRef.id, payload);
  }

  return payload;
}

// The stored id can be either the document id or the Auth uid, because
// saveCoordinatorAssignment writes `profile.userId || profile.id` and an
// imported member has a profile before it has an Auth record.
async function refreshCoordinatorAssignmentsForProfile(profileId, payload) {
  const ids = [...new Set([profileId, cleanText(payload.userId)].filter(Boolean))];
  const seen = new Set();

  for (const id of ids) {
    const matches = await getDocs(
      query(coordinatorAssignmentsCollection(), where('assignedUserId', '==', id))
    );

    for (const assignmentDoc of matches.docs) {
      if (seen.has(assignmentDoc.id)) {
        continue;
      }

      seen.add(assignmentDoc.id);
      // A plain update, not a merging set: the rules pin the document's keys
      // with hasOnly(), and an update leaves the keys it does not name intact.
      await updateDoc(assignmentDoc.ref, {
        assignedUserEmail: cleanText(payload.email),
        assignedUserName: cleanText(payload.name),
        assignedUserPhone: cleanText(payload.phone),
        updatedDate: serverTimestamp()
      });
    }
  }
}

export async function importMembersFromCsvRows(rows, actorProfile, options = {}) {
  const isAnnualRefresh = options.mode === 'annualRefresh';
  const termsVersion = await getCurrentMembershipTermsVersion();
  const importedProfiles = rows.map((row) => {
    const profileId = makeProfileDocumentId(row) || doc(usersCollection()).id;
    return buildProfileImportPayload(
      {
        ...row,
        status: isAnnualRefresh ? 'Active' : row.status
      },
      profileId
    );
  });
  const userSnapshot = await getDocs(usersCollection());
  const users = userSnapshot.docs.map((userDoc) => ({ id: userDoc.id, ...userDoc.data() }));
  const allProfilesByEmail = new Map();
  const profilesByEmail = new Map();
  const profilesByPhone = new Map();
  const importedProfileIds = new Set();
  const reviewRows = [];
  const skippedArchivedRows = [];
  const skippedSuperUserRows = [];

  users.forEach((profile) => {
    const email = cleanText(profile.email).toLowerCase();
    const phone = normalizePhone(cleanText(profile.phone));

    if (email && !allProfilesByEmail.has(email)) {
      allProfilesByEmail.set(email, profile);
    }

    if (isSuperUserProfile(profile)) {
      importedProfileIds.add(profile.id);
      return;
    }

    if (email && !profilesByEmail.has(email)) {
      profilesByEmail.set(email, profile);
    }

    if (phone) {
      profilesByPhone.set(phone, [...(profilesByPhone.get(phone) || []), profile]);
    }
  });

  const membershipPaymentWrites = [];
  let pendingReviewCount = 0;
  const profileWrites = importedProfiles.flatMap((profile) => {
    const existingAnyProfileByEmail = profile.email ? allProfilesByEmail.get(profile.email) : null;

    if (isSuperUserProfile(existingAnyProfileByEmail)) {
      skippedSuperUserRows.push(profile);
      importedProfileIds.add(existingAnyProfileByEmail.id);
      return [];
    }

    const existingByEmail = profile.email ? profilesByEmail.get(profile.email) : null;
    const phoneMatches = !existingByEmail && profile.normalizedPhone
      ? profilesByPhone.get(profile.normalizedPhone) || []
      : [];

    // An archived account and a roster row saying "member" contradict each
    // other, and the import is the wrong place to settle it. Writing the row
    // left an archived account carrying an Active membership - visible only
    // under the Archived filter in User Controls while reading as a paid-up
    // member on this card - which is the half-state this pass exists to
    // remove. Skipped and counted instead, the same as a Super User row: the
    // admin reactivates the profile in User Controls and imports again, or
    // leaves them archived on purpose.
    if (existingByEmail && isArchivedProfileRecord(existingByEmail)) {
      skippedArchivedRows.push(profile);
      importedProfileIds.add(existingByEmail.id);
      return [];
    }

    if (existingByEmail) {
      importedProfileIds.add(existingByEmail.id);
      const value = buildImportedExistingProfile(existingByEmail, profile, 'email', termsVersion);

      if (profile.issues.length) {
        pendingReviewCount += 1;
      }

      // Use the profile's own final membershipStatus (value), not the raw
      // imported status - a row with issues is forced to Pending above and
      // must never be recorded as a paid membership because of that.
      if (shouldRecordCsvMembershipPayment(existingByEmail, value.membershipStatus, isAnnualRefresh)) {
        membershipPaymentWrites.push(buildCsvMembershipPaymentWrite({
          actorProfile,
          importMode: isAnnualRefresh ? 'Annual Refresh' : 'Add/Update Only',
          profile: value,
          targetProfileId: existingByEmail.id
        }));
      }

      return [{
        ref: doc(db, 'users', existingByEmail.id),
        value
      }];
    }

    if (phoneMatches.length) {
      phoneMatches.forEach((match) => importedProfileIds.add(match.id));
      reviewRows.push({
        csvEmail: profile.email,
        csvName: profile.name,
        csvPhone: profile.phone,
        possibleMatches: phoneMatches.map((match) => ({
          email: match.email || '',
          id: match.id,
          name: match.name || '',
          phone: match.phone || ''
        }))
      });
      return [];
    }

    importedProfileIds.add(profile.profileId);
    const value = buildImportedNewProfile(profile, termsVersion);

    if (profile.issues.length) {
      pendingReviewCount += 1;
    }

    if (value.membershipStatus === 'Active') {
      membershipPaymentWrites.push(buildCsvMembershipPaymentWrite({
        actorProfile,
        importMode: isAnnualRefresh ? 'Annual Refresh' : 'Add/Update Only',
        profile: value,
        targetProfileId: profile.profileId
      }));
    }

    return [{
      ref: doc(db, 'users', profile.profileId),
      value
    }];
  });
  const profilesToInactivate = isAnnualRefresh
    ? getProfilesMissingFromImport(users, importedProfileIds)
    : [];
  const chunkSize = 200;
  const writes = [
    ...profileWrites,
    ...membershipPaymentWrites,
    ...profilesToInactivate.map((profile) => ({
      merge: false,
      ref: doc(db, 'users', profile.id),
      value: buildInactivatedMembershipProfile(profile)
    }))
  ];

  for (let startIndex = 0; startIndex < writes.length; startIndex += chunkSize) {
    const batch = writeBatch(db);
    const chunk = writes.slice(startIndex, startIndex + chunkSize);

    chunk.forEach((write) => {
      batch.set(write.ref, write.value, { merge: write.merge !== false });
    });

    if (startIndex === 0) {
      addConfigurationAuditLog(batch, {
        actorProfile,
        after: {
          importMode: isAnnualRefresh ? 'Annual Refresh' : 'Add/Update Only',
          createdCount: profileWrites.filter((write) => !users.some((user) => write.ref.id === user.id)).length,
          importedCount: importedProfiles.length,
          inactivatedCount: profilesToInactivate.length,
          reviewCount: reviewRows.length,
          skippedArchivedCount: skippedArchivedRows.length,
          skippedSuperUserCount: skippedSuperUserRows.length,
          updatedCount: profileWrites.filter((write) => users.some((user) => write.ref.id === user.id)).length
        },
        entityId: 'profiles-csv-import',
        summary: isAnnualRefresh
          ? `Imported ${importedProfiles.length} membership profiles and marked ${profilesToInactivate.length} missing profiles inactive`
          : `Imported ${importedProfiles.length} membership profiles from CSV`
      });
    }

    await batch.commit();
  }

  // Directory sync happens only after every profile write above has landed.
  // The directory rule's eligibility check reads users/{id} with get(), which
  // only sees the database as it stood before a commit - bundled into the
  // same batch as the profile write, a brand-new or newly-reactivated
  // profile looks like it doesn't exist yet, and the whole batch is refused.
  //
  // Each directory write also costs several get()/exists() calls (the
  // eligibility check re-reads users/{id} multiple times, uncached, and
  // Firestore evaluates the create AND update branches of the rule for every
  // set()), so it needs a much smaller chunk than the profile writes above -
  // verified against the emulator at CSV-import scale in
  // tests/rules/member-directory-batch-create.test.js. 200 blows Firestore's
  // per-request rule-evaluation budget partway through and refuses the whole
  // batch; 5 is proven safe for all 251 rows of a real roster import.
  const directoryChunkSize = 5;
  const userWrites = writes.filter((write) => write.ref.path.startsWith('users/'));

  for (let startIndex = 0; startIndex < userWrites.length; startIndex += directoryChunkSize) {
    const directoryBatch = writeBatch(db);
    const chunk = userWrites.slice(startIndex, startIndex + directoryChunkSize);

    chunk.forEach((write) => {
      applyMemberDirectorySync(directoryBatch, write.ref.id, write.value);
    });

    await directoryBatch.commit();
  }

  const updatedCount = profileWrites.filter((write) =>
    users.some((user) => write.ref.id === user.id)
  ).length;
  const createdCount = profileWrites.length - updatedCount;

  return {
    createdCount,
    importedCount: importedProfiles.length,
    inactivatedCount: profilesToInactivate.length,
    pendingReviewCount,
    reviewCount: reviewRows.length,
    reviewRows,
    skippedArchivedCount: skippedArchivedRows.length,
    skippedSuperUserCount: skippedSuperUserRows.length,
    updatedCount
  };
}

export async function archiveMember(member, actorProfile) {
  const batch = writeBatch(db);
  const archivedBy = actorProfile?.name || actorProfile?.email || 'Unknown Admin';
  const payload = {
    archivedBy,
    archivedDate: serverTimestamp(),
    status: 'Archived',
    updatedDate: serverTimestamp()
  };

  batch.update(doc(db, 'members', member.id), payload);
  await addMembershipSyncWrites(batch, [{
    ...member,
    memberId: member.memberId || member.id,
    status: 'Archived'
  }]);
  addConfigurationAuditLog(batch, {
    action: 'Archive',
    actorProfile,
    after: payload,
    before: member,
    entityId: member.id,
    summary: `Archived member "${member.name || member.email || member.phone}"`
  });

  return batch.commit();
}

export async function archiveMembershipProfile(profile, actorProfile) {
  // Deliberately a two-step: a Super User clears the Service Account tag
  // first, then archives. Letting the archive override the lock would make
  // the lock advisory, and the whole value of it is that nothing routine can
  // switch one of these accounts off.
  if (isServiceAccount(profile)) {
    throw new Error(
      'This is a service account. Clear its Service Account tag before archiving it.'
    );
  }

  const batch = writeBatch(db);
  const profileRef = doc(db, 'users', profile.id);
  const payload = buildMembershipStatusProfile(profile, 'Archived');

  batch.set(profileRef, payload, { merge: false });
  applyMemberDirectorySync(batch, profile.id, payload);
  addConfigurationAuditLog(batch, {
    action: 'Archive',
    actorProfile,
    after: {
      membershipStatus: 'Archived'
    },
    before: profile,
    entityId: profile.id,
    summary: `Archived membership for "${profile.name || profile.email || profile.phone}"`
  });

  return batch.commit();
}

export async function reactivateMember(member, actorProfile) {
  const batch = writeBatch(db);
  const payload = {
    archivedBy: deleteField(),
    archivedDate: deleteField(),
    status: 'Active',
    updatedDate: serverTimestamp()
  };

  batch.update(doc(db, 'members', member.id), payload);
  await addMembershipSyncWrites(batch, [{
    ...member,
    memberId: member.memberId || member.id,
    status: 'Active'
  }]);
  addConfigurationAuditLog(batch, {
    action: 'Reactivate',
    actorProfile,
    after: {
      status: 'Active'
    },
    before: member,
    entityId: member.id,
    summary: `Reactivated member "${member.name || member.email || member.phone}"`
  });

  return batch.commit();
}

export async function reactivateMembershipProfile(profile, actorProfile) {
  const batch = writeBatch(db);
  const profileRef = doc(db, 'users', profile.id);
  const payload = buildMembershipStatusProfile(profile, 'Active');

  batch.set(profileRef, payload, { merge: false });
  addConfigurationAuditLog(batch, {
    action: 'Reactivate',
    actorProfile,
    after: {
      membershipStatus: 'Active'
    },
    before: profile,
    entityId: profile.id,
    summary: `Reactivated membership for "${profile.name || profile.email || profile.phone}"`
  });

  await batch.commit();
  // Same reasoning as saveMembershipProfile: this write makes the profile
  // newly directory-eligible, and the directory rule's get() only sees
  // pre-commit state, so it has to happen after the profile write lands.
  return syncMemberDirectoryProfile(profile.id, payload);
}

export async function saveEventLocationDefault(location, actorProfile) {
  const batch = writeBatch(db);
  const locationRef = location.id
    ? doc(db, 'eventLocationDefaults', location.id)
    : doc(eventLocationsCollection());
  const payload = {
    address: cleanText(location.address),
    defaultEventTypes: Array.isArray(location.defaultEventTypes)
      ? location.defaultEventTypes.map(cleanText).filter(Boolean)
      : [],
    eventLocationId: locationRef.id,
    isActive: location.isActive !== false,
    label: cleanText(location.label),
    sortOrder: Number(location.sortOrder || 0),
    updatedDate: serverTimestamp(),
    value: makeOptionValue(location.value || location.label || locationRef.id)
  };

  batch.set(locationRef, payload, { merge: true });
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: locationRef.id,
    summary: `Saved event location "${payload.label}"`
  });

  return batch.commit();
}

export async function saveBusinessTypeDefault(businessType, actorProfile) {
  const batch = writeBatch(db);
  const businessTypeRef = businessType.id
    ? doc(db, 'businessTypeDefaults', businessType.id)
    : doc(businessTypeDefaultsCollection());
  const payload = {
    businessTypeId: businessTypeRef.id,
    isActive: businessType.isActive !== false,
    label: cleanText(businessType.label),
    sortOrder: Number(businessType.sortOrder || 0),
    updatedDate: serverTimestamp(),
    value: makeOptionValue(businessType.value || businessType.label || businessTypeRef.id)
  };

  batch.set(businessTypeRef, payload, { merge: true });
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: businessTypeRef.id,
    summary: `Saved business type "${payload.label}"`
  });

  return batch.commit();
}

export async function deleteBusinessTypeDefault(businessType, actorProfile) {
  const batch = writeBatch(db);

  batch.delete(doc(db, 'businessTypeDefaults', businessType.id));
  addConfigurationAuditLog(batch, {
    action: 'Delete',
    actorProfile,
    before: businessType,
    entityId: businessType.id,
    summary: `Deleted business type "${businessType.label}"`
  });

  return batch.commit();
}

export async function saveEventTimeDefault(timeOption, actorProfile) {
  const batch = writeBatch(db);
  const timeRef = timeOption.id
    ? doc(db, 'eventTimeDefaults', timeOption.id)
    : doc(eventTimeOptionsCollection());
  const payload = {
    endTime: cleanText(timeOption.endTime),
    eventTimeId: timeRef.id,
    isActive: timeOption.isActive !== false,
    label: cleanText(timeOption.label),
    sortOrder: Number(timeOption.sortOrder || 0),
    startTime: cleanText(timeOption.startTime),
    updatedDate: serverTimestamp(),
    value: makeOptionValue(timeOption.value || timeOption.label || timeRef.id)
  };

  batch.set(timeRef, payload, { merge: true });
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: payload,
    entityId: timeRef.id,
    summary: `Saved event time "${payload.label}"`
  });

  return batch.commit();
}

export async function saveCoordinatorAssignment(assignment, profile, actorProfile) {
  const area = COORDINATOR_ASSIGNMENT_AREAS.find((item) => item.areaId === assignment.areaId);

  if (!area) {
    throw new Error('Choose a valid coordinator area.');
  }

  const batch = writeBatch(db);
  const assignmentRef = doc(db, 'coordinatorAssignments', area.areaId);
  const payload = {
    areaLabel: area.areaLabel,
    assignedUserEmail: cleanText(profile?.email),
    assignedUserId: cleanText(profile?.userId || profile?.id),
    assignedUserName: cleanText(profile?.name || [profile?.firstName, profile?.lastName].filter(Boolean).join(' ')),
    assignedUserPhone: cleanText(profile?.phone),
    contactNameOverride: deleteField(),
    contactEmailOverride: cleanText(assignment.contactEmailOverride),
    contactPhoneOverride: cleanText(assignment.contactPhoneOverride),
    coordinatorAreaId: area.areaId,
    groupLabel: area.groupLabel,
    isActive: assignment.isActive !== false,
    sortOrder: area.sortOrder,
    updatedDate: serverTimestamp()
  };
  const auditPayload = {
    ...payload,
    contactNameOverride: undefined
  };
  delete auditPayload.contactNameOverride;

  batch.set(assignmentRef, payload, { merge: true });
  addConfigurationAuditLog(batch, {
    actorProfile,
    after: auditPayload,
    entityId: assignmentRef.id,
    summary: `Saved coordinator assignment "${area.areaLabel}"`
  });

  return batch.commit();
}

export async function deleteEventLocationDefault(location, actorProfile) {
  const batch = writeBatch(db);

  batch.delete(doc(db, 'eventLocationDefaults', location.id));
  addConfigurationAuditLog(batch, {
    action: 'Delete',
    actorProfile,
    before: location,
    entityId: location.id,
    summary: `Deleted event location "${location.label}"`
  });

  return batch.commit();
}

export async function deleteEventTimeDefault(timeOption, actorProfile) {
  const batch = writeBatch(db);

  batch.delete(doc(db, 'eventTimeDefaults', timeOption.id));
  addConfigurationAuditLog(batch, {
    action: 'Delete',
    actorProfile,
    before: timeOption,
    entityId: timeOption.id,
    summary: `Deleted event time "${timeOption.label}"`
  });

  return batch.commit();
}

function buildMemberPayload(member, memberId) {
  const email = cleanText(member.email).toLowerCase();
  const firstName = cleanText(member.firstName);
  const lastName = cleanText(member.lastName);
  const name = cleanText(member.name || [firstName, lastName].filter(Boolean).join(' '));
  const phone = cleanText(member.phone);

  return {
    email,
    firstName,
    lastName,
    memberId,
    name,
    normalizedEmail: email,
    normalizedPhone: normalizePhone(phone),
    notes: cleanText(member.notes),
    phone,
    status: getValidMemberStatus(member.status),
    updatedDate: serverTimestamp()
  };
}

// A malformed email/phone from the CSV is never written as-is - that would
// either overwrite a good existing value or store garbage on a new profile.
// It's left blank here (buildImportedExistingProfile/buildImportedNewProfile
// fall back to the existing value or nothing) and the reason goes into
// issues instead, which becomes part of the profile's review note below.
export function buildProfileImportPayload(profile, profileId) {
  const email = profile.emailInvalid ? '' : cleanText(profile.email).toLowerCase();
  const firstName = cleanText(profile.firstName);
  const lastName = cleanText(profile.lastName);
  const name = cleanText(profile.name || [firstName, lastName].filter(Boolean).join(' '));
  const phone = profile.phoneInvalid ? '' : cleanText(profile.phone);

  return {
    blockingIssues: Array.isArray(profile.blockingIssues) ? profile.blockingIssues : [],
    email,
    firstName,
    issues: Array.isArray(profile.issues) ? profile.issues : [],
    lastName,
    name,
    normalizedPhone: normalizePhone(phone),
    phone,
    postalCode: cleanText(profile.postalCode),
    profileId,
    status: getValidMemberStatus(profile.status),
    street: cleanText(profile.street),
    town: cleanText(profile.town)
  };
}

export function buildImportedExistingProfile(existingProfile, importedProfile, matchedBy, termsVersion) {
  const firstName = importedProfile.firstName || existingProfile.firstName || getFirstNameFallback(existingProfile.name);
  const lastName = importedProfile.lastName || existingProfile.lastName || getLastNameFallback(existingProfile.name);
  const name = importedProfile.name || existingProfile.name || [firstName, lastName].filter(Boolean).join(' ');
  const termsAcceptance = buildOfflineTermsAcceptance(existingProfile, termsVersion);
  const issues = Array.isArray(importedProfile.issues) ? importedProfile.issues : [];
  // Only an issue that makes the row untrustworthy demotes the membership.
  // A roster CSV is taken to list members in good standing, so a missing
  // email - which the existing profile may well already have - must not flip
  // an Active member to Pending. It stays in the review note either way.
  const blockingIssues = Array.isArray(importedProfile.blockingIssues)
    ? importedProfile.blockingIssues
    : [];
  const membershipStatus = blockingIssues.length ? 'Pending' : importedProfile.status;
  const role = getMembershipAllowedRole(existingProfile, membershipStatus);

  return {
    billingAddress: {
      ...(existingProfile.billingAddress || getEmptyBillingAddress()),
      city: importedProfile.town || existingProfile.billingAddress?.city || '',
      postalCode: importedProfile.postalCode || existingProfile.billingAddress?.postalCode || '',
      street: importedProfile.street || existingProfile.billingAddress?.street || ''
    },
    createdDate: existingProfile.createdDate || serverTimestamp(),
    email: importedProfile.email || existingProfile.email || '',
    firstName,
    lastName,
    membershipMatchedBy: matchedBy,
    membershipMemberId: '',
    membershipReviewNote: buildCsvReviewNote(existingProfile.membershipReviewNote, issues),
    membershipPaymentAmount: membershipStatus === 'Active'
      ? 0
      : existingProfile.membershipPaymentAmount || 0,
    membershipPaymentMethod: membershipStatus === 'Active'
      ? ''
      : existingProfile.membershipPaymentMethod || '',
    membershipPaymentNote: membershipStatus === 'Active'
      ? 'Membership marked paid from CSV import. Amount and method were not included in the CSV.'
      : existingProfile.membershipPaymentNote || '',
    membershipPaymentStatus: membershipStatus === 'Active'
      ? 'Imported'
      : existingProfile.membershipPaymentStatus || 'Pending',
    membershipPaymentUpdatedDate: membershipStatus === 'Active'
      ? serverTimestamp()
      : existingProfile.membershipPaymentUpdatedDate || serverTimestamp(),
    membershipStatus,
    membershipUpdatedDate: serverTimestamp(),
    name,
    permissions: getMembershipAllowedPermissions(existingProfile, membershipStatus),
    phone: importedProfile.phone || existingProfile.phone || '',
    profileTags: Array.isArray(existingProfile.profileTags) ? existingProfile.profileTags : [],
    role,
    status: existingProfile.role === 'Super User' ? 'Active' : existingProfile.status || 'Active',
    ...termsAcceptance,
    updatedDate: serverTimestamp(),
    userId: existingProfile.userId || existingProfile.id
  };
}

export function buildImportedNewProfile(importedProfile, termsVersion) {
  const issues = Array.isArray(importedProfile.issues) ? importedProfile.issues : [];
  const blockingIssues = Array.isArray(importedProfile.blockingIssues)
    ? importedProfile.blockingIssues
    : [];
  const membershipStatus = blockingIssues.length ? 'Pending' : importedProfile.status;

  return {
    billingAddress: {
      ...getEmptyBillingAddress(),
      city: importedProfile.town || '',
      postalCode: importedProfile.postalCode || '',
      street: importedProfile.street || ''
    },
    createdDate: serverTimestamp(),
    email: importedProfile.email,
    firstName: importedProfile.firstName,
    lastName: importedProfile.lastName,
    membershipMatchedBy: 'csv',
    membershipMemberId: '',
    membershipPaymentAmount: membershipStatus === 'Active' ? 0 : 0,
    membershipPaymentMethod: '',
    membershipPaymentNote: membershipStatus === 'Active'
      ? 'Membership marked paid from CSV import. Amount and method were not included in the CSV.'
      : '',
    membershipPaymentStatus: membershipStatus === 'Active' ? 'Imported' : 'Pending',
    membershipPaymentUpdatedDate: serverTimestamp(),
    membershipReviewNote: buildCsvReviewNote('', issues),
    membershipStatus,
    membershipUpdatedDate: serverTimestamp(),
    name: importedProfile.name,
    permissions: normalizeUserPermissions(),
    phone: importedProfile.phone,
    profileTags: [],
    role: 'General User',
    status: 'Active',
    termsAccepted: true,
    termsAcceptedDate: serverTimestamp(),
    termsVersion,
    updatedDate: serverTimestamp(),
    userId: importedProfile.profileId
  };
}

// Combines any issues flagged for this CSV row into the profile's existing
// membershipReviewNote instead of overwriting it, so a Super User's own
// notes from a prior manual review are never silently lost.
function buildCsvReviewNote(existingNote, issues) {
  if (!issues.length) {
    return existingNote || '';
  }

  const issueText = `CSV import: ${issues.join('; ')}.`;

  return existingNote ? `${existingNote} | ${issueText}` : issueText;
}

// Firestore returns these as Timestamp objects, but a profile may also be
// carrying an unresolved serverTimestamp() sentinel or, on older records, an ISO
// string. Anything unreadable returns null, which makes the guard below fall
// open and record the row - the safe direction, since a duplicate receipt is a
// nuisance and a missing one is a member who looks unpaid.
function toMembershipPaymentDate(value) {
  if (!value) {
    return null;
  }

  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);

  return Number.isNaN(date.getTime()) ? null : date;
}

// One Annual Refresh receipt per member per MEMBERSHIP year. The July 2026
// import put 895 payment rows in the collection in a single afternoon because
// three Annual Refresh passes each recorded a row for every Active member and
// nothing stopped the second and third. The profile's own
// membershipPaymentUpdatedDate stands in for "when did this member last get a
// receipt" - that field is written in the same batch as every payment row, so
// it tracks them exactly.
//
// The year is the calendar year, which is what the guild means by a
// membership year - the 1 July and 1 October dates in the fee schedule are a
// half-price rule for joining part way through, not the year's boundaries.
// That was already the behaviour here; what changed on 2026-12-03 is that it
// now asks getMembershipYear in shared/membershipDues.js rather than reading
// getFullYear() itself, so the refresh, the renewal guard and anything else
// that needs the year cannot drift apart. It also reads the year in guild
// time, where getFullYear() read it in the server's.
//
// Keyed on 'Imported' deliberately: that is the status Annual Refresh itself
// writes, so this suppresses only its own duplicates and leaves a manually
// recorded Paid, Waived or Comped member behaving as before.
function hasAnnualRefreshReceiptThisYear(existingProfile, now) {
  if ((existingProfile.membershipPaymentStatus || '') !== 'Imported') {
    return false;
  }

  const recordedAt = toMembershipPaymentDate(existingProfile.membershipPaymentUpdatedDate);

  if (!recordedAt) {
    return false;
  }

  // A receipt dated after the run is clock skew or a backdated import, and
  // suppressing this year's receipt because of it would lose a year of dues.
  // Kept from the calendar-year version, where a later year happened to fall
  // open by itself.
  if (recordedAt.getTime() > toGuildTimestampMillis(now)) {
    return false;
  }

  return getMembershipYear(recordedAt) === getMembershipYear(now);
}

export function shouldRecordCsvMembershipPayment(
  existingProfile,
  importedMembershipStatus,
  isAnnualRefresh,
  now = new Date()
) {
  if (importedMembershipStatus !== 'Active') {
    return false;
  }

  if (!isAnnualRefresh) {
    return existingProfile.membershipStatus !== 'Active';
  }

  return !hasAnnualRefreshReceiptThisYear(existingProfile, now);
}

function buildCsvMembershipPaymentWrite({ actorProfile, importMode, profile, targetProfileId }) {
  const ref = doc(paymentsCollection());

  return {
    ref,
    value: buildCsvMembershipPaymentRecord({
      actorProfile,
      importMode,
      paymentId: ref.id,
      profile,
      targetProfileId
    })
  };
}

function buildCsvMembershipPaymentRecord({
  actorProfile,
  importMode,
  paymentId,
  profile,
  targetProfileId
}) {
  return {
    amount: 0,
    amountDue: 0,
    createdBy: actorProfile?.userId || actorProfile?.id || '',
    createdByEmail: actorProfile?.email || '',
    createdByName: actorProfile?.name || actorProfile?.email || 'Unknown Admin',
    createdDate: serverTimestamp(),
    entityId: targetProfileId,
    entityType: 'Membership',
    eventId: '',
    method: '',
    note: `Membership marked paid from CSV import (${importMode}). Amount and method were not included in the CSV.`,
    paymentId,
    processor: 'Manual',
    registrationId: '',
    registrationStatus: '',
    squareTransactionId: '',
    // The edit form seeds itself from the latest payments row, not from the
    // profile fields, so this has to carry the same status or an imported
    // profile still opens as Paid with nothing to save.
    status: 'Imported',
    updatedMembershipSnapshot: {
      membershipStatus: profile.membershipStatus || 'Active',
      profileStatus: profile.status || 'Active',
      userId: profile.userId || targetProfileId
    },
    updatedRegistrationSnapshot: {}
  };
}

function buildOfflineTermsAcceptance(existingProfile, termsVersion) {
  if (existingProfile.termsAccepted) {
    return {
      termsAccepted: true,
      termsAcceptedDate: existingProfile.termsAcceptedDate || serverTimestamp(),
      termsVersion: existingProfile.termsVersion || termsVersion
    };
  }

  return {
    termsAccepted: true,
    termsAcceptedDate: serverTimestamp(),
    termsVersion
  };
}

async function getCurrentMembershipTermsVersion() {
  const snapshot = await getDoc(membershipSettingsRef());
  const settings = snapshot.exists() ? snapshot.data() : {};

  return cleanText(settings.termsVersion) || 'Offline Membership Agreement';
}

// A field the member form submitted empty has to clear, not quietly revert to
// what was stored. The `||` chains below made an emptied optional field
// impossible to save: the old value came straight back on the next read, which
// looks like the save failing. An omitted key still falls back, so a partial
// update keeps working - the distinction is "not sent" versus "sent empty",
// which `||` cannot tell apart.
function clearableText(submitted, existing) {
  return submitted === undefined ? cleanText(existing) : cleanText(submitted);
}

export function buildManualMembershipProfile(profile, existingProfile, profileId) {
  const firstName = cleanText(profile.firstName || existingProfile.firstName || getFirstNameFallback(existingProfile.name));
  const lastName = cleanText(profile.lastName || existingProfile.lastName || getLastNameFallback(existingProfile.name));
  // Derived from first and last whenever either is given, rather than
  // preferring a stored `name`. The member form shows only First and Last but
  // spreads the whole member record into its state, so it submits the OLD
  // `name` alongside the new parts - which used to win, making a rename
  // through that form impossible and, worse, able to double a name ("VQ" +
  // "VQ Hosting"). A profile with neither part still falls back to the stored
  // name, which is how legacy single-name rows survive.
  const name = firstName || lastName
    ? [firstName, lastName].filter(Boolean).join(' ')
    : cleanText(profile.name || existingProfile.name);
  const membershipStatus = getValidProfileMembershipStatus(profile.status || profile.membershipStatus);
  const role = getMembershipAllowedRole(existingProfile, membershipStatus);
  const previousPaymentStatus = existingProfile.membershipPaymentStatus || 'Pending';
  // Editable from this card now, but it still falls back to what is stored:
  // the CSV import writes 'Imported' here, and a form that did not send the
  // field at all must not quietly reset that to Pending.
  const membershipPaymentStatus = getValidMembershipPaymentStatus(
    profile.paymentStatus,
    previousPaymentStatus
  );

  return applyServiceAccountLock(existingProfile, {
    billingAddress: {
      ...(existingProfile.billingAddress || getEmptyBillingAddress()),
      city: clearableText(profile.town, existingProfile.billingAddress?.city)
    },
    createdDate: existingProfile.createdDate || serverTimestamp(),
    email: cleanText(profile.email || existingProfile.email).toLowerCase(),
    firstName,
    lastName,
    membershipMatchedBy: 'manual',
    membershipMemberId: existingProfile.membershipMemberId || '',
    membershipPaymentAmount: existingProfile.membershipPaymentAmount || 0,
    membershipPaymentMethod: existingProfile.membershipPaymentMethod || '',
    membershipPaymentNote: existingProfile.membershipPaymentNote || '',
    membershipPaymentStatus,
    // Only moved on when the status actually changed, so re-saving a name does
    // not make an untouched payment look as though it was just reviewed.
    membershipPaymentUpdatedDate: membershipPaymentStatus === previousPaymentStatus
      ? existingProfile.membershipPaymentUpdatedDate || serverTimestamp()
      : serverTimestamp(),
    membershipStatus,
    membershipUpdatedDate: serverTimestamp(),
    name,
    permissions: getMembershipAllowedPermissions(existingProfile, membershipStatus),
    phone: clearableText(profile.phone, existingProfile.phone),
    profileTags: normalizeProfileTags(existingProfile.profileTags),
    role,
    status: existingProfile.status || 'Active',
    ...preserveArchiveAndReview(existingProfile),
    ...preserveTermsAcceptance(existingProfile),
    updatedDate: serverTimestamp(),
    userId: existingProfile.userId || profileId
  });
}

export function buildMembershipStatusProfile(profile, membershipStatus) {
  const firstName = profile.firstName || getFirstNameFallback(profile.name);
  const lastName = profile.lastName || getLastNameFallback(profile.name);
  const name = profile.name || [firstName, lastName].filter(Boolean).join(' ');
  const role = getMembershipAllowedRole(profile, membershipStatus);

  return {
    billingAddress: profile.billingAddress || getEmptyBillingAddress(),
    createdDate: profile.createdDate || serverTimestamp(),
    email: profile.email || '',
    firstName,
    lastName,
    membershipMatchedBy: profile.membershipMatchedBy || 'manual',
    membershipMemberId: profile.membershipMemberId || '',
    membershipPaymentAmount: profile.membershipPaymentAmount || 0,
    membershipPaymentMethod: profile.membershipPaymentMethod || '',
    membershipPaymentNote: profile.membershipPaymentNote || '',
    membershipPaymentStatus: membershipStatus === 'Active'
      ? profile.membershipPaymentStatus || 'Paid'
      : profile.membershipPaymentStatus || 'Pending',
    membershipPaymentUpdatedDate: profile.membershipPaymentUpdatedDate || serverTimestamp(),
    membershipStatus,
    membershipUpdatedDate: serverTimestamp(),
    name,
    permissions: getMembershipAllowedPermissions(profile, membershipStatus),
    phone: profile.phone || '',
    profileTags: Array.isArray(profile.profileTags) ? profile.profileTags : [],
    role,
    status: profile.status || 'Active',
    ...preserveArchiveAndReview(profile),
    ...preserveTermsAcceptance(profile),
    updatedDate: serverTimestamp(),
    userId: profile.userId || profile.id
  };
}

export function buildInactivatedMembershipProfile(profile) {
  const firstName = profile.firstName || getFirstNameFallback(profile.name);
  const lastName = profile.lastName || getLastNameFallback(profile.name);
  const name = profile.name || [firstName, lastName].filter(Boolean).join(' ');
  const membershipStatus = 'Inactive';
  const role = getMembershipAllowedRole(profile, membershipStatus);

  return {
    billingAddress: profile.billingAddress || getEmptyBillingAddress(),
    createdDate: profile.createdDate || serverTimestamp(),
    email: profile.email || '',
    firstName,
    lastName,
    membershipMatchedBy: profile.membershipMatchedBy || '',
    membershipMemberId: profile.membershipMemberId || '',
    membershipPaymentAmount: profile.membershipPaymentAmount || 0,
    membershipPaymentMethod: profile.membershipPaymentMethod || '',
    membershipPaymentNote: profile.membershipPaymentNote || '',
    membershipPaymentStatus: profile.membershipPaymentStatus || 'Pending',
    membershipPaymentUpdatedDate: profile.membershipPaymentUpdatedDate || serverTimestamp(),
    membershipStatus,
    membershipUpdatedDate: serverTimestamp(),
    name,
    permissions: getMembershipAllowedPermissions(profile, membershipStatus),
    phone: profile.phone || '',
    profileTags: Array.isArray(profile.profileTags) ? profile.profileTags : [],
    role,
    status: profile.status || 'Active',
    ...preserveArchiveAndReview(profile),
    ...preserveTermsAcceptance(profile),
    updatedDate: serverTimestamp(),
    userId: profile.userId || profile.id
  };
}

// The fields a FULL-DOCUMENT profile write has to carry forward.
//
// Three writers on this card replace the whole users/{id} document -
// saveMembershipProfile, the membership status change, and the Annual
// Refresh's inactivation - and a field absent from the payload is a field
// deleted from the record. Five were absent from all three:
//
//   archivedBy, archivedDate      the account archive, which belongs to User
//                                 Controls and has nothing to do with a
//                                 membership status. Dropping them
//                                 un-archived the account silently - the
//                                 profile kept status Inactive, so afterwards
//                                 it did not even look archived, it just
//                                 reappeared in the ordinary list.
//
//   membershipReviewNote,         the record of who approved a membership and
//   membershipReviewedBy,         why, written by
//   membershipReviewedDate        api/admin-update-user-profile.js and, since
//                                 2026-12-02, by the signup's duplicate
//                                 check. The only audit trail membership
//                                 review has, erased by an unrelated status
//                                 change.
//
// Preserve-if-present, the same shape as preserveTermsAcceptance below:
// Firestore refuses undefined, and a field that was never set should stay
// unset rather than be written as an empty one.
export const PRESERVED_PROFILE_FIELDS = [
  'archivedBy',
  'archivedDate',
  'membershipReviewNote',
  'membershipReviewedBy',
  'membershipReviewedDate'
];

export function preserveArchiveAndReview(profile = {}) {
  const preserved = {};

  PRESERVED_PROFILE_FIELDS.forEach((field) => {
    const value = profile[field];

    if (value !== undefined && value !== null && value !== '') {
      preserved[field] = value;
    }
  });

  return preserved;
}

function preserveTermsAcceptance(profile) {
  if (!profile.termsAccepted) {
    return {};
  }

  return {
    termsAccepted: true,
    termsAcceptedDate: profile.termsAcceptedDate || serverTimestamp(),
    termsVersion: profile.termsVersion || 'Offline Membership Agreement'
  };
}

// Service accounts are skipped alongside Super Users, and for the same reason:
// neither is a member the roster can speak for. A role mailbox will never be
// in the CSV, so without this the annual refresh marks it Inactive, which
// demotes it to General User and clears its permissions - the admin account
// for programs or workshops would stop working every January.
//
// Exported so the Annual Refresh confirmation can count exactly what it is
// about to change, rather than claiming a number that includes profiles it
// will not touch.
export function getProfilesMissingFromImport(users, importedProfileIds) {
  return users.filter((profile) =>
    profile.role !== 'Super User'
      && !isServiceAccount(profile)
      && !isArchivedProfileRecord(profile)
      && profile.membershipStatus !== 'Archived'
      && !importedProfileIds.has(profile.id)
  );
}

// Whether the ACCOUNT is archived, which is not the same question as the
// membership status and is not answered by `status` alone.
//
// archiveUserProfile() in src/services/userService.js writes status
// 'Inactive' plus the two stamps - it never writes status 'Archived' - so
// `status !== 'Archived'` matched every archived account and the Annual
// Refresh rewrote the lot of them. With the full-set builders now preserving
// the stamps that rewrite is survivable, but it still has no business
// touching someone who has left the guild: it would move their
// membershipUpdatedDate every July and bill them a receipt.
//
// Mirrors isArchivedProfile() in UserControlPanel.jsx, which is what the admin
// reading the list is going by.
export function isArchivedProfileRecord(profile = {}) {
  return Boolean(profile.archivedBy)
    || Boolean(profile.archivedDate)
    || profile.status === 'Archived';
}

function isSuperUserProfile(profile) {
  return profile?.role === 'Super User';
}

function getEmptyBillingAddress() {
  return {
    city: '',
    country: 'United States',
    postalCode: '',
    state: '',
    street: ''
  };
}

// This backs live archive/reactivate-membership writes (buildMembershipStatusProfile,
// a full-document replace), not just CSV import - every permission key an
// Admin can hold must be listed here, or the next archive/reactivate of their
// profile silently deletes any key missing from this object.
// Delegates to the shared list rather than restating it. This used to be its
// own literal and had fallen a key behind USER_PERMISSION_OPTIONS, which is
// worse here than it sounds: archiveMembershipProfile and
// reactivateMembershipProfile replace users/{id} with merge:false, so a key
// missing from this map is a key deleted from the stored profile.
export function normalizeUserPermissions(permissions = {}) {
  return normalizePermissions(permissions);
}

function getMembershipAllowedRole(profile, membershipStatus) {
  if (profile.role === 'Super User') {
    return 'Super User';
  }

  if (membershipStatus === 'Active' && (profile.status || 'Active') === 'Active') {
    return profile.role || 'General User';
  }

  return 'General User';
}

function getMembershipAllowedPermissions(profile, membershipStatus) {
  return getMembershipAllowedRole(profile, membershipStatus) === 'Admin'
    ? normalizeUserPermissions(profile.permissions)
    : normalizeUserPermissions();
}

// A membership going Inactive or Archived has to take admin authority with it.
// The member-record sync used to write only the membership fields, so archiving
// someone in Setup > Membership left a matched Admin profile still an Admin,
// holding every permission, while no longer being a member at all - the one
// path where a lapsed membership did not demote. Returns nothing when the role
// is unchanged, so an ordinary sync still touches only the membership fields
// rather than rewriting role and permissions across the whole roster.
export function getMembershipDemotion(profile, membershipStatus) {
  const role = getMembershipAllowedRole(profile, membershipStatus);

  if (role === (profile.role || 'General User')) {
    return {};
  }

  return {
    permissions: getMembershipAllowedPermissions(profile, membershipStatus),
    role
  };
}

async function addMembershipSyncWrites(batch, members) {
  const writes = await getMembershipSyncWrites(members);

  writes.forEach((write) => {
    batch.set(write.ref, write.value, { merge: true });
    applyMemberDirectorySync(batch, write.ref.id, write.directorySource);
  });
}

async function getMembershipSyncWrites(members) {
  const snapshot = await getDocs(usersCollection());
  const syncByUserId = new Map();

  members.forEach((member) => {
    const memberEmail = cleanText(member.normalizedEmail || member.email).toLowerCase();
    const memberPhone = normalizePhone(cleanText(member.normalizedPhone || member.phone));

    if (!memberEmail && !memberPhone) {
      return;
    }

    snapshot.docs.forEach((userDoc) => {
      const user = userDoc.data();
      const userEmail = cleanText(user.email).toLowerCase();
      const userPhone = normalizePhone(cleanText(user.phone));
      const matchedBy = memberEmail && userEmail && memberEmail === userEmail
        ? 'email'
        : memberPhone && userPhone && memberPhone === userPhone
          ? 'phone'
          : '';

      if (!matchedBy) {
        return;
      }

      // A role mailbox is not a member record, even if a row happens to carry
      // its address. Its membership is locked Active and nothing in the
      // roster speaks for it.
      if (isServiceAccount(user)) {
        return;
      }

      const nextStatus = getValidMemberStatus(member.status);
      const existingSync = syncByUserId.get(userDoc.id);

      if (
        existingSync
        && getMembershipStatusPriority(existingSync.value.membershipStatus)
          > getMembershipStatusPriority(nextStatus)
      ) {
        return;
      }

      const demotion = getMembershipDemotion(user, nextStatus);

      syncByUserId.set(userDoc.id, {
        directorySource: {
          ...user,
          membershipMatchedBy: matchedBy,
          membershipMemberId: member.memberId || member.id || '',
          membershipStatus: nextStatus,
          ...demotion
        },
        ref: doc(db, 'users', userDoc.id),
        type: 'set',
        value: {
          membershipMatchedBy: matchedBy,
          membershipMemberId: member.memberId || member.id || '',
          membershipStatus: nextStatus,
          membershipUpdatedDate: serverTimestamp(),
          ...demotion
        }
      });
    });
  });

  return [...syncByUserId.values()];
}

function getValidMemberStatus(status) {
  if (status === 'Inactive' || status === 'Archived') {
    return status;
  }

  return 'Active';
}

// The five the Firestore rules accept. Anything else falls back to what was
// already stored rather than to a default, so an unknown value cannot silently
// downgrade a member who has paid.
export const MEMBERSHIP_PAYMENT_STATUS_OPTIONS = [
  'Pending',
  'Paid',
  'Imported',
  'Waived',
  'Refunded'
];

function getValidMembershipPaymentStatus(status, fallback) {
  return MEMBERSHIP_PAYMENT_STATUS_OPTIONS.includes(status) ? status : fallback;
}

function getValidProfileMembershipStatus(status) {
  if (status === 'Pending' || status === 'Active' || status === 'Inactive' || status === 'Archived' || status === 'Unknown') {
    return status;
  }

  return 'Unknown';
}

function getMembershipStatusPriority(status) {
  if (status === 'Active') {
    return 3;
  }

  if (status === 'Archived') {
    return 2;
  }

  return 1;
}

function makeProfileDocumentId(profile) {
  const email = cleanText(profile.email).toLowerCase();
  const name = cleanText(
    profile.name || [profile.firstName, profile.lastName].filter(Boolean).join(' ')
  ).toLowerCase();
  const source = email || name;

  if (!source) {
    return '';
  }

  return source
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function getFirstNameFallback(name = '') {
  return cleanText(name).split(/\s+/)[0] || '';
}

function getLastNameFallback(name = '') {
  const parts = cleanText(name).split(/\s+/).filter(Boolean);

  return parts.length > 1 ? parts.slice(1).join(' ') : '';
}

function addConfigurationAuditLog(
  batch,
  { action = 'Update', actorProfile, after = {}, before = {}, entityId, summary }
) {
  const actor = {
    email: actorProfile?.email || '',
    name: actorProfile?.name || actorProfile?.email || 'Unknown Admin',
    role: actorProfile?.role || '',
    userId: actorProfile?.userId || actorProfile?.id || ''
  };

  batch.set(doc(auditLogsCollection()), {
    action,
    actorEmail: actor.email,
    actorName: actor.name,
    actorRole: actor.role,
    actorUserId: actor.userId,
    after,
    before,
    createdDate: serverTimestamp(),
    entityId,
    entityType: 'Configuration',
    summary
  });
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function makeOptionValue(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'option';
}

function normalizePhone(phone) {
  return phone.replace(/\D/g, '');
}
