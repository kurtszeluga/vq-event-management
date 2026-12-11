import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ACTIVATABLE_MEMBERSHIP_STATUSES,
  activatePaidMembership,
  describeMembershipRefundOutcome,
  isArchivedProfile,
  isPaidMembershipRegistration,
  revertRefundedMembership,
  shouldActivateMembership
} from '../api/_lib/membership-activation.js';

// Paying the dues is what makes somebody a member here. The rule already
// existed for an admin recording a payment; these cover it being applied where
// the money actually lands - the card, the webhook behind it, Payment Review,
// and cash taken at signup.

const PAID_MEMBERSHIP = {
  eventId: 'event-1',
  eventType: 'Membership',
  paymentStatus: 'Paid',
  userId: 'user-1'
};

// Records every write so the directory half can be checked too: activating a
// membership is what puts a member in the directory, and nothing else would.
function activationDb({
  event = { membershipYear: 2027 },
  payments = {},
  profile = {},
  registration = PAID_MEMBERSHIP
} = {}) {
  const writes = [];
  const ref = (path) => ({ path });
  const snapshot = (data, id) => ({
    data: () => data,
    exists: data !== null,
    id
  });
  const db = {
    collection: (name) => ({
      doc: (id = 'generated') => ({
        get: async () => snapshot(
          name === 'registrations' ? registration : name === 'events' ? event : profile,
          id
        ),
        ...ref(`${name}/${id}`)
      })
    }),
    runTransaction: async (callback) => callback({
      delete: (target) => writes.push({ op: 'delete', path: target.path }),
      get: async (target) => {
        const id = target.path.split('/')[1];

        if (target.path.startsWith('users/')) {
          return snapshot(profile, id);
        }

        // A payments doc that was never seeded comes back not-exists, which is
        // what the revert reads to tell "no payment recorded" from "already
        // refunded".
        if (target.path.startsWith('payments/')) {
          return snapshot(payments[id] ?? null, id);
        }

        return snapshot(registration, id);
      },
      set: (target, value) => writes.push({ op: 'set', path: target.path, value }),
      update: (target, value) => writes.push({ op: 'update', path: target.path, value })
    })
  };

  return { db, writes };
}

test('a paid membership activates the member', async () => {
  const { db, writes } = activationDb({ profile: { membershipStatus: 'Pending', status: 'Active' } });
  const result = await activatePaidMembership(db, 'reg-1');

  assert.equal(result.activated, true);

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipStatus, 'Active');
  assert.ok(profileWrite.value.membershipUpdatedDate);
});

test('activating is what puts the member in the directory', async () => {
  // The directory is only ever rebuilt by whoever changes the profile, so an
  // activation that skipped it would leave a paid-up member missing from it.
  const { db, writes } = activationDb({
    profile: { membershipStatus: 'Pending', name: 'Ada Lovelace', status: 'Active' }
  });

  await activatePaidMembership(db, 'reg-1');

  const directoryWrite = writes.find((write) => write.path === 'memberDirectoryProfiles/user-1');

  assert.equal(directoryWrite.op, 'set');
  assert.equal(directoryWrite.value.name, 'Ada Lovelace');
});

test('a lapsed or archived membership comes back; one already Active is left alone', async () => {
  // Archived is in the list on the user's instruction: paying dues activates
  // the membership whatever it was before. Safe to do without weighing admin
  // authority, because archiving a profile now strips it.
  assert.deepEqual(ACTIVATABLE_MEMBERSHIP_STATUSES, ['Pending', 'Unknown', 'Inactive', 'Archived']);

  for (const membershipStatus of ['Pending', 'Unknown', 'Inactive', 'Archived']) {
    const { db } = activationDb({ profile: { membershipStatus, status: 'Active' } });

    assert.equal((await activatePaidMembership(db, 'reg-1')).activated, true, membershipStatus);
  }

  // Already Active: the STATUS is left alone, because there is nothing to
  // change. The dues are still recorded - that is the renewal case, and
  // skipping it entirely was a bug. A member who renews in December while
  // still Active would have kept membershipYearPaid on the old year, and
  // membershipDuesAreCurrent asks `paidFor >= thisYear`, so come January the
  // most paid-up member in the guild would have read as lapsed.
  const { db, writes } = activationDb({ profile: { membershipStatus: 'Active', status: 'Active' } });
  const alreadyActive = await activatePaidMembership(db, 'reg-1');

  assert.equal(alreadyActive.activated, false);
  assert.equal(alreadyActive.paymentRecorded, true);

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.ok(profileWrite, 'the dues still have to land on the profile');
  assert.equal(profileWrite.value.membershipStatus, undefined, 'status is not rewritten');
  assert.equal(profileWrite.value.membershipPaymentStatus, 'Paid');
  assert.equal(profileWrite.value.membershipYearPaid, 2027);

  // A profile with no membership field at all reads as Unknown, so it
  // activates rather than being skipped for having nothing to compare.
  assert.ok(shouldActivateMembership({}));
});

test('paying dues lifts the archive as well as the membership', async () => {
  // Both halves of the rule: "for any archived profile if the user pays their
  // dues the profile should be reactivated and status as active in both
  // cases". All three archive markers have to come off - any one of them left
  // behind keeps the profile out of every list but Archived.
  const { db, writes } = activationDb({
    profile: {
      archivedBy: 'Kurt Szeluga',
      archivedDate: 'then',
      membershipStatus: 'Archived',
      name: 'Ada Lovelace',
      status: 'Inactive'
    }
  });
  const result = await activatePaidMembership(db, 'reg-1');

  assert.equal(result.activated, true);
  assert.equal(result.reactivated, true);

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipStatus, 'Active');
  assert.equal(profileWrite.value.status, 'Active');
  assert.ok(profileWrite.value.archivedBy, 'archivedBy must be deleted, not left as it was');
  assert.ok(profileWrite.value.archivedDate);

  // And the reactivated profile reaches the directory, which it could not
  // while it was archived.
  const directoryWrite = writes.find((write) => write.path === 'memberDirectoryProfiles/user-1');

  assert.equal(directoryWrite.op, 'set');
  assert.equal(directoryWrite.value.name, 'Ada Lovelace');
});

test('an archived admin profile comes back as an ordinary member', async () => {
  // What went wrong once already: a payment reactivated an admin account.
  // Archiving strips the role now, so this is the legacy case - a profile
  // archived before that, whose role would otherwise come straight back.
  const { db, writes } = activationDb({
    profile: {
      archivedBy: 'Kurt Szeluga',
      membershipStatus: 'Archived',
      role: 'Admin',
      status: 'Inactive'
    }
  });

  await activatePaidMembership(db, 'reg-1');

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.role, 'General User');
  assert.deepEqual([...new Set(Object.values(profileWrite.value.permissions))], [false]);
});

test('a reactivated ordinary member keeps the role it had', async () => {
  // Nothing to strip, and writing a role over whatever is stored would be a
  // change this never promised to make.
  const { db, writes } = activationDb({
    profile: {
      archivedBy: 'Kurt Szeluga',
      membershipStatus: 'Archived',
      role: 'General User',
      status: 'Inactive'
    }
  });

  await activatePaidMembership(db, 'reg-1');

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.role, undefined);
  assert.equal(profileWrite.value.permissions, undefined);
});

test('a profile that is merely Inactive is not dragged back by a payment', async () => {
  // Not archived: no stamps, no Archived status. An admin made a smaller
  // decision there, and the signup itself already asked the registrant to
  // confirm a reactivation before it would take them.
  const { db, writes } = activationDb({
    profile: { membershipStatus: 'Inactive', status: 'Inactive' }
  });

  await activatePaidMembership(db, 'reg-1');

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipStatus, 'Active');
  assert.equal(profileWrite.value.status, undefined);
  assert.ok(!isArchivedProfile({ status: 'Inactive' }));
  assert.ok(isArchivedProfile({ archivedBy: 'Kurt Szeluga' }));
  assert.ok(isArchivedProfile({ status: 'Archived' }));
});

test('nothing happens for any other event type', async () => {
  const { db, writes } = activationDb({
    profile: { membershipStatus: 'Pending', status: 'Active' },
    registration: { ...PAID_MEMBERSHIP, eventType: 'Workshop' }
  });

  assert.equal((await activatePaidMembership(db, 'reg-1')).activated, false);
  assert.deepEqual(writes, []);
});

test('nothing happens until the money has actually arrived', async () => {
  // Waived and No Charge are an admin's decision about one person, and
  // whoever made it can set the membership too.
  for (const paymentStatus of ['Pending', 'Failed', 'Waived', 'No Charge', 'Refunded']) {
    const { db, writes } = activationDb({
      profile: { membershipStatus: 'Pending', status: 'Active' },
      registration: { ...PAID_MEMBERSHIP, paymentStatus }
    });

    assert.equal((await activatePaidMembership(db, 'reg-1')).activated, false, paymentStatus);
    assert.deepEqual(writes, []);
  }

  assert.ok(isPaidMembershipRegistration(PAID_MEMBERSHIP));
  assert.ok(!isPaidMembershipRegistration(null));
});

test('a membership registration with no profile behind it is left alone', async () => {
  // An older one, taken before a signup created a profile for a first-time
  // member. Inventing a profile here would hide that rather than fix it.
  const { db, writes } = activationDb({
    registration: { ...PAID_MEMBERSHIP, userId: '' }
  });

  assert.equal((await activatePaidMembership(db, 'reg-1')).activated, false);
  assert.deepEqual(writes, []);
});

test('a missing registration or profile is reported, not thrown', async () => {
  const noRegistration = activationDb({ registration: null });

  assert.equal((await activatePaidMembership(noRegistration.db, 'reg-1')).activated, false);

  const noProfile = activationDb({ profile: null });

  assert.equal((await activatePaidMembership(noProfile.db, 'reg-1')).activated, false);
  assert.deepEqual(noProfile.writes, []);

  assert.equal((await activatePaidMembership(noProfile.db, '')).activated, false);
});

test('a failure never reaches the payment it follows', async () => {
  // It runs after the money has been taken. Throwing here would turn a
  // successful payment into a failed request.
  const db = {
    collection: () => ({
      doc: () => ({
        get: async () => {
          throw new Error('Firestore is unavailable');
        }
      })
    })
  };
  const result = await activatePaidMembership(db, 'reg-1');

  assert.equal(result.activated, false);
  assert.match(result.reason, /Firestore is unavailable/);
});


// Four writes can mark a membership paid, and a membership activated by three
// of them would be the kind of bug nobody notices until a member complains
// they are not on the list. Pinned at the source, since each one lives after a
// commit inside a different endpoint.
test('every path that can mark a membership paid activates it', () => {
  const callers = [
    ['api/create-registration.js', /await activatePaidMembership\(db, result\.registrationId\)/],
    ['api/admin-update-registration-payment.js', /await activatePaidMembership\(db, registrationId\)/],
    ['api/square-webhook.js', /await activatePaidMembership\(db, reconciliation\?\.context\?\.registrationId/]
  ];

  callers.forEach(([file, call]) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

    assert.match(source, /activatePaidMembership/, `${file} must import the activation`);
    assert.match(source, call, `${file} must call it with the registration it just wrote`);
  });
});


test('the dues record which membership year they bought', async () => {
  // So a roster for a given year is a comparison, and the registration gate
  // can ask "paid for this year" instead of trusting that somebody ran the
  // Annual Refresh. The event is the year - the guild runs one per year.
  const { db, writes } = activationDb({
    event: { membershipYear: 2027 },
    profile: { membershipStatus: 'Unknown', status: 'Active' }
  });

  await activatePaidMembership(db, 'reg-1');

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipYearPaid, 2027);
});

test('an event with no year of its own falls back to what today would buy', async () => {
  // A membership event saved before the field existed. From 1 October the
  // dues buy the following year, which is the rule the fee schedule implies.
  const { db, writes } = activationDb({
    event: {},
    profile: { membershipStatus: 'Unknown', status: 'Active' }
  });

  await activatePaidMembership(db, 'reg-1');

  const { getPaidMembershipYear } = await import('../shared/membershipDues.js');
  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipYearPaid, getPaidMembershipYear(Date.now()));
});


// Asked for on 2026-12-05, after a live sandbox card payment on test: the
// membership went Active but the profile's payment panel still read
// "Imported, $0.00" from the last CSV, in User Controls AND on the member's
// own My Profile page. The money was on the registration and nowhere a person
// looks to ask "has she paid?".
test('the dues are recorded on the profile, not just on the registration', async () => {
  const { db, writes } = activationDb({
    profile: { membershipStatus: 'Inactive', status: 'Active' },
    registration: { ...PAID_MEMBERSHIP, amountDue: 11, amountPaid: 11, paymentMethod: 'Online' }
  });
  const result = await activatePaidMembership(db, 'reg-1');

  assert.equal(result.activated, true);
  assert.equal(result.paymentRecorded, true);

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipPaymentStatus, 'Paid');
  assert.equal(profileWrite.value.membershipPaymentMethod, 'Online');
  assert.equal(profileWrite.value.membershipPaymentAmount, 11);
  assert.equal(profileWrite.value.membershipYearPaid, 2027);
});

// The row behind both payment histories - User Controls' and My Profile's.
// Both read the payments collection by entityId, so without this the member
// has an Active membership with no record of paying for it.
test('a membership payment row is written for the history panels', async () => {
  const { db, writes } = activationDb({
    profile: { membershipStatus: 'Pending', status: 'Active' },
    registration: { ...PAID_MEMBERSHIP, amountDue: 11, amountPaid: 11, paymentMethod: 'Online', squareTransactionId: 'sq-99' }
  });

  await activatePaidMembership(db, 'reg-1');

  const payment = writes.find((write) => String(write.path).startsWith('payments/'));

  assert.ok(payment, 'the history panels read this collection');
  assert.equal(payment.value.entityType, 'Membership');
  assert.equal(payment.value.entityId, 'user-1');
  assert.equal(payment.value.status, 'Paid');
  assert.equal(payment.value.amount, 11);
  assert.equal(payment.value.processor, 'Square');
  assert.equal(payment.value.squareTransactionId, 'sq-99');
});

// The id is derived from the registration rather than generated. This runs
// after the payment commits and four routes may call it - the card, the Square
// webhook behind it, Payment Review, and cash taken at signup - so an auto-id
// would add a duplicate line to the member's history on every re-run.
test('running twice does not add a second history row', async () => {
  const registration = { ...PAID_MEMBERSHIP, amountPaid: 11, paymentMethod: 'Online' };
  const first = activationDb({ profile: { membershipStatus: 'Pending', status: 'Active' }, registration });
  const second = activationDb({ profile: { membershipStatus: 'Active', status: 'Active' }, registration });

  await activatePaidMembership(first.db, 'reg-1');
  await activatePaidMembership(second.db, 'reg-1');

  const paths = [...first.writes, ...second.writes]
    .filter((write) => String(write.path).startsWith('payments/'))
    .map((write) => write.path);

  assert.equal(paths.length, 2, 'both runs write');
  assert.equal(new Set(paths).size, 1, 'to the same document');
  assert.equal(paths[0], 'payments/membership-reg-1');
});

// A cash or check membership recorded in Payment Review comes through the same
// function, so the profile has to say Cash rather than defaulting to Online.
test('a cash membership records its own method, not Online', async () => {
  const { db, writes } = activationDb({
    profile: { membershipStatus: 'Pending', status: 'Active' },
    registration: { ...PAID_MEMBERSHIP, amountPaid: 50, paymentMethod: 'Check' }
  });

  await activatePaidMembership(db, 'reg-1');

  const profileWrite = writes.find((write) => write.path === 'users/user-1');
  const payment = writes.find((write) => String(write.path).startsWith('payments/'));

  assert.equal(profileWrite.value.membershipPaymentMethod, 'Check');
  assert.equal(payment.value.method, 'Check');
  assert.equal(payment.value.processor, 'Manual');
});

// A refunded membership puts the member back the way the payment found them.
//
// Kurt, 2026-12-05: "if we do a membership refund shouldn't the membership
// status revert to inactive or somethin?" - then, better: "revert the
// membership status and dates back to the previous state". The second version
// is the one built, and the renewal case below is why it matters.
const REFUNDED_MEMBERSHIP = {
  ...PAID_MEMBERSHIP,
  amountPaid: 50,
  paymentMethod: 'Online',
  paymentStatus: 'Refunded'
};

function paymentRow(before, after) {
  return {
    amount: 50,
    processor: 'Square',
    status: 'Paid',
    updatedMembershipSnapshot: { after, before }
  };
}

const LAPSED_BEFORE = {
  membershipPaymentAmount: 0,
  membershipPaymentMethod: null,
  membershipPaymentNote: null,
  membershipPaymentStatus: 'Pending',
  membershipStatus: 'Inactive',
  membershipYearPaid: null
};
const PAID_AFTER = {
  membershipPaymentAmount: 50,
  membershipPaymentMethod: 'Online',
  membershipPaymentNote: 'Membership dues recorded from the registration (Online).',
  membershipPaymentStatus: 'Paid',
  membershipStatus: 'Active',
  membershipYearPaid: 2027
};

test('a refunded membership is put back the way the payment found it', async () => {
  const { db, writes } = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const result = await revertRefundedMembership(db, 'reg-1');

  assert.equal(result.reverted, true);

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipStatus, 'Inactive');
  assert.equal(profileWrite.value.membershipPaymentStatus, 'Pending');
  assert.equal(profileWrite.value.membershipPaymentAmount, 0);
  // Was never set before the payment, so it has to go away rather than become
  // 0 - a profile reading "paid for year 0" is worse than one reading nothing.
  assert.equal(typeof profileWrite.value.membershipYearPaid, 'object');
  assert.notEqual(profileWrite.value.membershipYearPaid, 2027);
});

// The case a fixed "Inactive" gets wrong, and the reason this is a restore.
test('a renewal refund leaves this year\'s membership intact', async () => {
  const activeFor2026 = { ...LAPSED_BEFORE, membershipStatus: 'Active', membershipYearPaid: 2026 };
  const { db, writes } = activationDb({
    payments: { 'membership-reg-1': paymentRow(activeFor2026, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });

  await revertRefundedMembership(db, 'reg-1');

  const profileWrite = writes.find((write) => write.path === 'users/user-1');

  assert.equal(profileWrite.value.membershipStatus, 'Active', 'still a member of this year');
  assert.equal(profileWrite.value.membershipYearPaid, 2026);
});

test('a refund row is written so the history shows both halves', async () => {
  const { db, writes } = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });

  await revertRefundedMembership(db, 'reg-1');

  const refund = writes.find((write) => write.path === 'payments/membership-refund-reg-1');

  assert.ok(refund, 'the member paid and was refunded; both belong in the history');
  assert.equal(refund.value.status, 'Refunded');
  assert.equal(refund.value.amount, 50);
  assert.equal(refund.value.entityType, 'Membership');
});

// The guard that stops this undoing somebody else's work.
test('a membership changed since the payment is left alone', async () => {
  const { db, writes } = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    // An admin has since set them Archived, or a CSV import has run.
    profile: { ...PAID_AFTER, membershipStatus: 'Archived', status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const result = await revertRefundedMembership(db, 'reg-1');

  assert.equal(result.reverted, false);
  assert.match(result.reason, /changed since/i);
  assert.deepEqual(writes, [], 'nothing is touched');
});

test('a payment with no before-state is left alone', async () => {
  const { db, writes } = activationDb({
    payments: { 'membership-reg-1': { amount: 50, status: 'Paid' } },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const result = await revertRefundedMembership(db, 'reg-1');

  assert.equal(result.reverted, false);
  assert.match(result.reason, /nothing to put back/i);
  assert.deepEqual(writes, []);
});

test('running twice does nothing the second time', async () => {
  const { db, writes } = activationDb({
    payments: {
      'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER),
      'membership-refund-reg-1': { status: 'Refunded' }
    },
    profile: { ...LAPSED_BEFORE, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const result = await revertRefundedMembership(db, 'reg-1');

  assert.equal(result.reverted, false);
  assert.match(result.reason, /already been applied/i);
  assert.deepEqual(writes, []);
});

test('nothing happens for a membership that was not refunded, or another event type', async () => {
  const paid = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' }
  });

  assert.equal((await revertRefundedMembership(paid.db, 'reg-1')).reverted, false);
  assert.deepEqual(paid.writes, []);

  const workshop = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: { ...REFUNDED_MEMBERSHIP, eventType: 'Workshop' }
  });

  assert.equal((await revertRefundedMembership(workshop.db, 'reg-1')).reverted, false);
  assert.deepEqual(workshop.writes, []);
});

test('a missing registration is reported, not thrown', async () => {
  const { db } = activationDb({ registration: null });

  assert.equal((await revertRefundedMembership(db, 'reg-1')).reverted, false);
  assert.equal((await revertRefundedMembership(db, '')).reverted, false);
});

// The bug the live refund test found on 2026-12-05.
//
// activatePaidMembership is idempotent for the PROFILE, but it writes the
// payment row with set(), which rewrites the whole document. A second run -
// routine, since the Square webhook backstops the card payment and Payment
// Review can mark the same registration paid again - recaptured `before` from
// a profile the first run had already made Active. The snapshot then claimed
// the member was Active and paid up BEFORE they paid, so the refund restored
// that and changed nothing, while still writing its Refunded row. On test the
// member stayed Active with the refund sitting in their history.
test('a second activation keeps the first run\'s before-state', async () => {
  const registration = { ...PAID_MEMBERSHIP, amountPaid: 11, paymentMethod: 'Online' };
  const first = activationDb({
    profile: { membershipPaymentStatus: 'Imported', membershipStatus: 'Inactive', status: 'Active' },
    registration
  });

  await activatePaidMembership(first.db, 'reg-1');

  const firstRow = first.writes.find((write) => write.path === 'payments/membership-reg-1');

  assert.equal(firstRow.value.updatedMembershipSnapshot.before.membershipStatus, 'Inactive');
  assert.equal(firstRow.value.updatedMembershipSnapshot.before.membershipYearPaid, null);

  // The webhook arrives. The profile is Active and paid up by now, and the
  // row from the first run is already there.
  const second = activationDb({
    payments: { 'membership-reg-1': firstRow.value },
    profile: {
      membershipPaymentStatus: 'Paid',
      membershipStatus: 'Active',
      membershipYearPaid: 2027,
      status: 'Active'
    },
    registration
  });

  await activatePaidMembership(second.db, 'reg-1');

  const secondRow = second.writes.find((write) => write.path === 'payments/membership-reg-1');

  assert.equal(
    secondRow.value.updatedMembershipSnapshot.before.membershipStatus,
    'Inactive',
    'the original before-state has to survive, or a refund restores the paid state'
  );
  assert.equal(secondRow.value.updatedMembershipSnapshot.before.membershipYearPaid, null);
  // The after side is still current, so the drift guard keeps working.
  assert.equal(secondRow.value.updatedMembershipSnapshot.after.membershipYearPaid, 2027);
});

// Reported on 2026-12-11: refunded memberships "still say Active". Every one
// was a deliberate outcome, but the admin was never told which, so each
// outcome now carries a code and a sentence the refund confirmation shows.
test('every refund outcome tells the admin what happened to the membership', async () => {
  const activeBefore = { ...LAPSED_BEFORE, membershipStatus: 'Active', membershipYearPaid: 2026 };
  const stillActive = activationDb({
    payments: { 'membership-reg-1': paymentRow(activeBefore, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const reverted = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const changed = activationDb({
    payments: { 'membership-reg-1': paymentRow(LAPSED_BEFORE, PAID_AFTER) },
    profile: { ...PAID_AFTER, membershipStatus: 'Archived', status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const noBefore = activationDb({
    payments: { 'membership-reg-1': { amount: 50, status: 'Paid' } },
    profile: { ...PAID_AFTER, status: 'Active' },
    registration: REFUNDED_MEMBERSHIP
  });
  const guest = activationDb({ registration: { ...REFUNDED_MEMBERSHIP, userId: '' } });

  const message = async ({ db }) => describeMembershipRefundOutcome(await revertRefundedMembership(db, 'reg-1'));

  assert.match(await message(stillActive), /already Active before this payment, so they stay Active/);
  assert.match(await message(reverted), /put back to Inactive/);
  assert.match(await message(changed), /left at Archived.*changed after this payment/);
  assert.match(await message(noBefore), /before the app kept the membership's earlier state/);
  assert.match(await message(guest), /no member profile/);
  assert.match(describeMembershipRefundOutcome({ code: 'awaiting-square' }), /once Square confirms/);
});

test('a refund on anything but a membership adds nothing to the message', async () => {
  const workshop = activationDb({
    registration: { ...REFUNDED_MEMBERSHIP, eventType: 'Workshop' }
  });

  assert.equal(describeMembershipRefundOutcome(await revertRefundedMembership(workshop.db, 'reg-1')), '');
  assert.equal(describeMembershipRefundOutcome(), '');
});
