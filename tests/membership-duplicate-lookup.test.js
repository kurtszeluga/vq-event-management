import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPublicLookupResponse, getVerifiedLookupStatus } from '../api/registration-lookup.js';

const MEMBERSHIP = { eventType: 'Membership' };
const WORKSHOP = { eventType: 'Workshop' };

function context(overrides = {}) {
  return {
    allowNonMemberRegistration: true,
    event: MEMBERSHIP,
    hasExistingRegistration: false,
    profile: { email: 'member@example.com' },
    ...overrides
  };
}

test('a membership signup tells an anonymous caller the address is already registered', () => {
  // The point of it: otherwise a renewing member waits for a code, fetches it,
  // types it in, and is only then refused. This response is what the browser
  // reads at Submit.
  const response = buildPublicLookupResponse(context({ hasExistingRegistration: true }));

  assert.equal(response.status, 'already-registered');
  assert.equal(response.verificationRequired, false);
});

test('every other event still withholds it', () => {
  // This response goes to anyone who can type an address into a public form,
  // so saying "already registered" would confirm that this person signed up
  // for that class. They are still refused - after the emailed code, where
  // they have proved the address is theirs.
  const response = buildPublicLookupResponse(
    context({ event: WORKSHOP, hasExistingRegistration: true })
  );

  assert.equal(response.status, 'profile-verification-required');
  assert.equal(response.verificationRequired, true);
});

test('a membership signup with no existing registration is unaffected', () => {
  assert.equal(
    buildPublicLookupResponse(context()).status,
    'profile-verification-required'
  );
  assert.equal(
    buildPublicLookupResponse(context({ profile: null })).status,
    'email-verification-required'
  );
});

test('the no-membership refusal still wins over the duplicate one', () => {
  // Order matters: an address with no profile on an event that requires
  // membership is refused for that reason, which is the more useful thing to
  // say, and does not depend on a registration existing.
  //
  // Only while membership checking is ON, since 2026-12-04 - with it off, an
  // unknown address on a members-only event is taken as a member who is not
  // on file yet and is allowed to start.
  const response = buildPublicLookupResponse(context({
    allowNonMemberRegistration: false,
    hasExistingRegistration: true,
    profile: null,
    requireMembershipCheck: true
  }));

  assert.equal(response.status, 'membership-not-found');
});

test('an undefined event does not disclose', () => {
  // Defensive: isMembershipEvent reads eventType off whatever it is given, and
  // a missing event must not fall through to the disclosing branch.
  assert.equal(
    buildPublicLookupResponse(context({ event: undefined, hasExistingRegistration: true })).status,
    'profile-verification-required'
  );
});


// With membership checking OFF - the guild's rollout position, since there is
// no complete roster to import - a members-only event takes an unknown email
// as a member who is not on file yet, and the signup creates their profile.
// The lookup has to let them start, or the page refuses before the form.
test('an unknown email may start a members-only signup while checking is off', () => {
  const response = buildPublicLookupResponse(context({
    allowNonMemberRegistration: false,
    event: WORKSHOP,
    profile: null,
    requireMembershipCheck: false
  }));

  assert.equal(response.status, 'email-verification-required');
  assert.equal(response.verificationRequired, true);
  assert.equal(response.profileExists, false);
});

test('and is refused before the code once checking is on', () => {
  const response = buildPublicLookupResponse(context({
    allowNonMemberRegistration: false,
    event: WORKSHOP,
    profile: null,
    requireMembershipCheck: true
  }));

  assert.equal(response.status, 'membership-not-found');
  assert.equal(response.verificationRequired, false);
});

test('the verified status says this person is being taken for a member', () => {
  // Its own status, not 'non-member-registration-allowed': the page tells
  // them a profile will be created, rather than waving them through as a
  // guest.
  assert.equal(
    getVerifiedLookupStatus({
      allowNonMemberRegistration: false,
      hasExistingRegistration: false,
      membershipStatus: 'Unknown',
      profile: null,
      profileStatus: '',
      requireMembershipCheck: false
    }),
    'new-member-registration-allowed'
  );

  assert.equal(
    getVerifiedLookupStatus({
      allowNonMemberRegistration: false,
      hasExistingRegistration: false,
      membershipStatus: 'Unknown',
      profile: null,
      profileStatus: '',
      requireMembershipCheck: true
    }),
    'membership-not-found'
  );
});

test('that status does not block the form, the way a refusal does', async () => {
  const { isMembershipBlocked } = await import('../src/utils/registrationEligibility.js');

  assert.ok(!isMembershipBlocked({
    lookup: { status: 'new-member-registration-allowed' },
    lookupComplete: true
  }));
  assert.ok(isMembershipBlocked({
    lookup: { status: 'membership-not-found' },
    lookupComplete: true
  }));
});


// A lapsed member used to be told to contact an administrator, which is a dead
// end: renewing is self-service and the dues signup is live. The lookup finds
// the signup, since membership is listed nowhere and the page cannot.
test('a refused lookup carries the membership signup to renew at', () => {
  const response = buildPublicLookupResponse(context({
    allowNonMemberRegistration: false,
    event: WORKSHOP,
    membershipSignupEventId: 'membership-2027',
    profile: null,
    requireMembershipCheck: true
  }));

  assert.equal(response.status, 'membership-not-found');
  assert.equal(response.membershipSignupEventId, 'membership-2027');
});

test('and an empty one when there is no signup to offer', () => {
  const response = buildPublicLookupResponse(context({
    allowNonMemberRegistration: false,
    event: WORKSHOP,
    profile: null,
    requireMembershipCheck: true
  }));

  assert.equal(response.membershipSignupEventId, '');
});
