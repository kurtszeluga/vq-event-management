import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ACTIVATABLE_MEMBERSHIP_STATUSES,
  membershipDuesAreCurrent,
  MEMBERSHIP_STATUSES,
  adminRoleIsAllowed,
  canActivateMembershipOnPayment,
  isArchivedProfileRecord,
  readMembershipStatus
} from '../shared/membershipState.js';

// Six writers set a membership status and each used to carry its own copy of
// these rules. The copies had drifted - the status list appeared in four
// places, "is this profile archived" in three, and whether a paid membership
// may activate itself in two, with different answers. These tests pin the
// shared rules and, at the end, that nobody has quietly started a seventh
// copy.

test('the five statuses are the ones the rules and the dropdowns use', () => {
  assert.deepEqual(MEMBERSHIP_STATUSES, ['Pending', 'Active', 'Inactive', 'Archived', 'Unknown']);

  // firestore.rules validates the same set in validStatus() calls; if that
  // list changes this has to change with it.
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');

  MEMBERSHIP_STATUSES.forEach((status) => {
    assert.ok(rules.includes(`'${status}'`), `${status} must appear in firestore.rules`);
  });
});

test('an unrecognised status reads as Unknown rather than itself', () => {
  assert.equal(readMembershipStatus({ membershipStatus: 'Active' }), 'Active');
  assert.equal(readMembershipStatus({ membershipStatus: 'Lapsed' }), 'Unknown');
  assert.equal(readMembershipStatus({}), 'Unknown');
  assert.equal(readMembershipStatus(null), 'Unknown');
});

test('paying the dues activates every status except the one already Active', () => {
  // The drift this closes: the signup's dues payment lifted an Archived
  // membership while an admin recording the same payment did not.
  assert.deepEqual(ACTIVATABLE_MEMBERSHIP_STATUSES, ['Pending', 'Unknown', 'Inactive', 'Archived']);

  ACTIVATABLE_MEMBERSHIP_STATUSES.forEach((membershipStatus) => {
    assert.ok(canActivateMembershipOnPayment({ membershipStatus }), membershipStatus);
  });

  assert.ok(!canActivateMembershipOnPayment({ membershipStatus: 'Active' }));
  // A profile with no membership field at all reads as Unknown, so it
  // activates rather than being skipped for having nothing to compare.
  assert.ok(canActivateMembershipOnPayment({}));
});

test('an archived account is recognised by any of its three markers', () => {
  // archiveUserProfile writes status 'Inactive' plus the stamps and never
  // writes status 'Archived', so reading `status` alone missed every archived
  // account - which had the Annual Refresh rewriting them.
  assert.ok(isArchivedProfileRecord({ archivedBy: 'Guild Owner' }));
  assert.ok(isArchivedProfileRecord({ archivedDate: 'then' }));
  assert.ok(isArchivedProfileRecord({ status: 'Archived' }));
  // A plain Inactive status is a smaller decision, not an archive.
  assert.ok(!isArchivedProfileRecord({ status: 'Inactive' }));
  assert.ok(!isArchivedProfileRecord({}));
  assert.ok(!isArchivedProfileRecord(null));
});

test('the Admin role needs both axes Active', () => {
  assert.ok(adminRoleIsAllowed({ membershipStatus: 'Active', status: 'Active' }));
  // An absent profile status reads as Active, which is how every profile
  // written before that field existed behaves elsewhere.
  assert.ok(adminRoleIsAllowed({ membershipStatus: 'Active' }));

  assert.ok(!adminRoleIsAllowed({ membershipStatus: 'Inactive', status: 'Active' }));
  assert.ok(!adminRoleIsAllowed({ membershipStatus: 'Active', status: 'Inactive' }));
  assert.ok(!adminRoleIsAllowed({}));
  assert.ok(!adminRoleIsAllowed());
});

test('nobody is keeping a private copy of these rules any more', () => {
  // The whole point of the module. A writer that inlines the status list or
  // its own archived check is how the copies drifted in the first place.
  const files = [
    'api/admin-create-user.js',
    'api/admin-update-user-profile.js',
    'api/_lib/membership-activation.js',
    'src/services/configurationService.js',
    'src/data/userRoles.js'
  ];

  files.forEach((file) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

    assert.match(source, /membershipState\.js/, `${file} must use the shared rules`);
    assert.ok(
      !/\['Pending', 'Active', 'Inactive', 'Archived', 'Unknown'\]/.test(source),
      `${file} must not keep its own copy of the status list`
    );
    assert.ok(
      !/\['Pending', 'Unknown', 'Inactive'\]/.test(source),
      `${file} must not keep its own copy of the activatable statuses`
    );
  });
});


test('Pending means one thing: a CSV row somebody has to fix', () => {
  // The two signups used to write Pending for "no dues yet", which made the
  // admin dashboard's review count meaningless - it counted people nobody
  // needed to look at. They write Unknown now, and both are activated by the
  // same rule when the dues arrive.
  const signupPage = readFileSync(new URL('../src/pages/SignupPage.jsx', import.meta.url), 'utf8');
  const createRegistration = readFileSync(new URL('../api/create-registration.js', import.meta.url), 'utf8');
  const configurationService = readFileSync(
    new URL('../src/services/configurationService.js', import.meta.url),
    'utf8'
  );

  assert.ok(!/membershipStatus: 'Pending'/.test(signupPage));
  assert.ok(!/membershipStatus: 'Pending'/.test(createRegistration));
  assert.match(signupPage, /membershipStatus: 'Unknown'/);
  assert.match(createRegistration, /membershipStatus: 'Unknown'/);

  // The import still parks a row it could not read, which is the job the
  // status is kept for.
  assert.match(configurationService, /blockingIssues\.length \? 'Pending'/);

  // And Unknown activates on payment exactly as Pending did.
  assert.ok(canActivateMembershipOnPayment({ membershipStatus: 'Unknown' }));
});


test('dues are current at or after this year, not only equal to it', () => {
  // Found by testing on test: a payment recorded in December stamps the
  // FOLLOWING year, because dues from 1 October buy next year. An equality
  // test called that member lapsed - so a reactivation brought them back
  // Inactive the day after they paid.
  const now = Date.parse('2026-12-04T17:00:00Z');

  assert.ok(membershipDuesAreCurrent({ membershipYearPaid: 2027 }, { now }));
  assert.ok(membershipDuesAreCurrent({ membershipYearPaid: 2026 }, { now }));
  assert.ok(!membershipDuesAreCurrent({ membershipYearPaid: 2025 }, { now }));

  // Nothing recorded is not paid up, and neither is a junk value.
  assert.ok(!membershipDuesAreCurrent({}, { now }));
  assert.ok(!membershipDuesAreCurrent(null, { now }));
  assert.ok(!membershipDuesAreCurrent({ membershipYearPaid: 'this year' }, { now }));
});
