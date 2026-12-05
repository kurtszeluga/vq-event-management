import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';

// The member CSV import (Annual Refresh) failed in the test project with
// "Missing or insufficient permissions" for a Super User. The import writes a
// users update, a payments create and an auditLogs create in one batch, and a
// batch fails whole, so each write is exercised separately here.
//
// The culprit was the payments create. Commit 9ac7f91 (2026-08-05) changed
// buildCsvMembershipPaymentRecord() from status 'Paid' to 'Imported' and added
// the value to the membershipPaymentStatus list that validates the *profile*,
// but not to validPayment()'s list, which validates the payment row. Admin
// profile edits kept working throughout because they run through
// api/admin-update-user-profile.js on the Admin SDK, which bypasses rules; the
// CSV import is a client-side writeBatch, so it is the only path rules see.
// Nothing caught it: the status is a plain string on both sides, the client
// surfaces a bare permission denial that names no collection and no field, and
// no rules test covered the import's own payload.
const SUPER_UID = 'super-1';
const MEMBER_ID = 'member-1';

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync('firestore.rules', 'utf8') },
    projectId: 'vq-rules-test'
  });
});

after(async () => {
  await testEnv?.cleanup();
});

const superUserProfile = {
  createdDate: new Date('2026-01-01T00:00:00Z'),
  email: 'webmaster@example.com',
  firstName: 'Web',
  lastName: 'Master',
  membershipStatus: 'Active',
  name: 'Web Master',
  permissions: {
    addUsers: true,
    manageChallenges: true,
    manageEvents: true,
    manageMembershipStatus: true,
    managePayments: true,
    registerOthers: true,
    viewRegistrations: true
  },
  phone: '',
  profileTags: [],
  role: 'Super User',
  status: 'Active',
  updatedDate: new Date('2026-01-01T00:00:00Z'),
  userId: SUPER_UID
};

// Mirrors buildImportedExistingProfile() in src/services/configurationService.js.
const importedProfileUpdate = {
  billingAddress: { city: 'Mount Dora', country: 'United States', postalCode: '32757', state: '', street: '' },
  createdDate: new Date('2026-01-01T00:00:00Z'),
  email: 'member@example.com',
  firstName: 'Diane',
  lastName: 'Lipinski',
  membershipMatchedBy: 'email',
  membershipMemberId: '',
  membershipPaymentAmount: 0,
  membershipPaymentMethod: '',
  membershipPaymentNote: 'Membership marked paid from CSV import. Amount and method were not included in the CSV.',
  membershipPaymentStatus: 'Imported',
  membershipPaymentUpdatedDate: new Date('2026-12-02T00:00:00Z'),
  membershipReviewNote: '',
  membershipStatus: 'Active',
  membershipUpdatedDate: new Date('2026-12-02T00:00:00Z'),
  name: 'Diane Lipinski',
  permissions: {
    addUsers: false,
    manageChallenges: false,
    manageEvents: false,
    manageMembershipStatus: false,
    managePayments: false,
    registerOthers: false,
    viewRegistrations: false
  },
  phone: '(760) 681-6686',
  profileTags: [],
  role: 'General User',
  status: 'Active',
  termsAccepted: true,
  termsAcceptedDate: new Date('2026-01-01T00:00:00Z'),
  termsVersion: '1',
  updatedDate: new Date('2026-12-02T00:00:00Z'),
  userId: MEMBER_ID
};

// Mirrors buildCsvMembershipPaymentRecord(), field for field - including the
// fields it leaves out (no userId, no squareRefundId).
const importedPaymentRecord = {
  amount: 0,
  amountDue: 0,
  createdBy: SUPER_UID,
  createdByEmail: 'webmaster@example.com',
  createdByName: 'Web Master',
  createdDate: new Date('2026-12-02T00:00:00Z'),
  entityId: MEMBER_ID,
  entityType: 'Membership',
  eventId: '',
  method: '',
  note: 'Membership marked paid from CSV import (Annual Refresh). Amount and method were not included in the CSV.',
  paymentId: 'payment-1',
  processor: 'Manual',
  registrationId: '',
  registrationStatus: '',
  squareTransactionId: '',
  status: 'Imported',
  updatedMembershipSnapshot: { membershipStatus: 'Active', profileStatus: 'Active', userId: MEMBER_ID },
  updatedRegistrationSnapshot: {}
};

// Mirrors addConfigurationAuditLog().
const importedAuditLog = {
  action: 'Update',
  actorEmail: 'webmaster@example.com',
  actorName: 'Web Master',
  actorRole: 'Super User',
  actorUserId: SUPER_UID,
  after: {
    createdCount: 0,
    importMode: 'Annual Refresh',
    importedCount: 4,
    inactivatedCount: 0,
    reviewCount: 0,
    skippedSuperUserCount: 1,
    updatedCount: 4
  },
  before: {},
  createdDate: new Date('2026-12-02T00:00:00Z'),
  entityId: 'profiles-csv-import',
  entityType: 'Configuration',
  summary: 'Imported 4 membership profiles and marked 0 missing profiles inactive'
};

async function seed() {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'users', SUPER_UID), superUserProfile);
    await setDoc(doc(db, 'users', MEMBER_ID), {
      ...importedProfileUpdate,
      membershipPaymentUpdatedDate: new Date('2026-08-05T00:00:00Z')
    });
  });

  return testEnv.authenticatedContext(SUPER_UID).firestore();
}

describe('the member CSV import writes that rules have to permit', () => {
  test('the payment row it records - status "Imported"', async () => {
    const db = await seed();

    await assertSucceeds(
      setDoc(doc(db, 'payments', 'payment-1'), importedPaymentRecord, { merge: true })
    );
  });

  test('the profile update it records', async () => {
    const db = await seed();

    await assertSucceeds(
      setDoc(doc(db, 'users', MEMBER_ID), importedProfileUpdate, { merge: true })
    );
  });

  test('the audit log it records', async () => {
    const db = await seed();

    await assertSucceeds(
      setDoc(doc(db, 'auditLogs', 'audit-1'), importedAuditLog, { merge: true })
    );
  });
});

describe('the payment status list is still a whitelist', () => {
  test('a status outside the list is refused', async () => {
    const db = await seed();

    await assertFails(
      setDoc(doc(db, 'payments', 'payment-2'), { ...importedPaymentRecord, status: 'Imparted' }, { merge: true })
    );
  });

  test('a payment with no status at all is refused', async () => {
    const db = await seed();
    const { status, ...withoutStatus } = importedPaymentRecord;
    void status;

    await assertFails(
      setDoc(doc(db, 'payments', 'payment-3'), withoutStatus, { merge: true })
    );
  });
});


// The same trap, caught again on 2026-12-05 and the same shape as the one
// above. activatePaidMembership now records which method the dues were paid
// by, and a card payment writes 'Online' - a value the PROFILE rule did not
// list, though the payments rule already did. The server write succeeded
// regardless, because it runs on the Admin SDK and bypasses rules. What it
// left behind was a profile the BROWSER could no longer write at all, so the
// Membership Profiles card and the whole CSV import would have failed on
// every member who paid their dues by card - a permission denial naming no
// field, appearing days after the change that caused it.
describe('a profile whose dues were paid by card', () => {
  const paidByCard = {
    ...importedProfileUpdate,
    membershipPaymentAmount: 11,
    membershipPaymentMethod: 'Online',
    membershipPaymentNote: 'Membership dues recorded from the registration (Online).',
    membershipPaymentStatus: 'Paid',
    membershipYearPaid: 2027
  };

  // Where the gap actually was, and it is narrower than it first looked.
  // UPDATES run through validUserAdminUpdate(), which checks the field list
  // but not this value, so an existing profile was never at risk. CREATE runs
  // through validUser(), which does check it - and 'Online' was missing from
  // that list while the payments rule already allowed it.
  test('can be created, now that validUser lists the method', async () => {
    const db = await seed();

    await assertSucceeds(
      setDoc(doc(db, 'users', 'created-online'), { ...paidByCard, userId: 'created-online' })
    );
  });

  test('but the list is still a whitelist', async () => {
    const db = await seed();

    await assertFails(
      setDoc(doc(db, 'users', 'created-wampum'), {
        ...paidByCard,
        membershipPaymentMethod: 'Wampum',
        userId: 'created-wampum'
      })
    );
  });

  test('and updating a profile that already carries it still works', async () => {
    const db = await seed();

    await assertSucceeds(
      setDoc(doc(db, 'users', MEMBER_ID), paidByCard, { merge: true })
    );
  });
});
