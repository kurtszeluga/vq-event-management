import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ACTIVATABLE_MEMBERSHIP_STATUSES,
  activatePaidMembership,
  isPaidMembershipRegistration,
  shouldActivateMembership
} from '../api/_lib/membership-activation.js';

// Paying the dues is what makes somebody a member here. The rule already
// existed for an admin recording a payment; these cover it being applied where
// the money actually lands - the card, the webhook behind it, Payment Review,
// and cash taken at signup.

const PAID_MEMBERSHIP = {
  eventType: 'Membership',
  paymentStatus: 'Paid',
  userId: 'user-1'
};

// Records every write so the directory half can be checked too: activating a
// membership is what puts a member in the directory, and nothing else would.
function activationDb({ profile = {}, registration = PAID_MEMBERSHIP } = {}) {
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
        get: async () => snapshot(name === 'registrations' ? registration : profile, id),
        ...ref(`${name}/${id}`)
      })
    }),
    runTransaction: async (callback) => callback({
      delete: (target) => writes.push({ op: 'delete', path: target.path }),
      get: async (target) => snapshot(
        target.path.startsWith('users/') ? profile : registration,
        target.path.split('/')[1]
      ),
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

test('a lapsed membership comes back, an archived one does not', async () => {
  // Same list as api/admin-create-user.js and admin-update-user-profile.js
  // apply. Archived is left out of all three on purpose: somebody decided
  // that about a person, and a card payment should not quietly undo it.
  assert.deepEqual(ACTIVATABLE_MEMBERSHIP_STATUSES, ['Pending', 'Unknown', 'Inactive']);

  for (const membershipStatus of ['Pending', 'Unknown', 'Inactive']) {
    const { db } = activationDb({ profile: { membershipStatus, status: 'Active' } });

    assert.equal((await activatePaidMembership(db, 'reg-1')).activated, true, membershipStatus);
  }

  for (const membershipStatus of ['Archived', 'Active']) {
    const { db, writes } = activationDb({ profile: { membershipStatus, status: 'Active' } });

    assert.equal((await activatePaidMembership(db, 'reg-1')).activated, false, membershipStatus);
    assert.deepEqual(writes, []);
  }

  // A profile with no membership field at all reads as Unknown, so it
  // activates rather than being skipped for having nothing to compare.
  assert.ok(shouldActivateMembership({}));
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
