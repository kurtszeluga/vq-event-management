import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { validateRegistrationEligibility } from '../api/create-registration.js';
import { SERVICE_ACCOUNT_TAG } from '../shared/profileTags.js';

// A service account is a standing role mailbox - programs@, workshops@ - that
// runs part of the guild rather than belonging to a person. The coordinators
// sign in on one to record walk-in signups through the system, which is what
// keeps the seat count and the payment total right.
//
// The mailbox itself must never hold a registration: it would take a seat and
// raise a charge against an account nobody attends as, and it would sit in the
// unpaid list waiting for money there is nobody to collect from.
const OPEN_EVENT = {
  eventType: 'Workshop',
  registrationMode: 'now',
  registrationOpenAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
  registrationCloseAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  status: 'Published'
};

const MEMBER = { id: 'user-1', name: 'Jo Member' };
const ROLE_MAILBOX = {
  id: 'user-2',
  name: 'Workshops Coordinator',
  profileTags: [SERVICE_ACCOUNT_TAG]
};

function refusal(profile, overrides = {}) {
  try {
    validateRegistrationEligibility(OPEN_EVENT, {
      membershipStatus: 'Active',
      profile,
      profileStatus: 'Active',
      requireMembershipCheck: false,
      ...overrides
    });
  } catch (error) {
    return error;
  }

  return null;
}

describe('a service account cannot be registered for an event', () => {
  test('the role mailbox is refused where an ordinary member passes', () => {
    assert.equal(refusal(MEMBER), null);

    const error = refusal(ROLE_MAILBOX);

    assert.ok(error, 'a service account profile must not be registrable');
    assert.equal(error.statusCode, 403);
    assert.match(error.message, /service account/i);
  });

  test('an event that allows non-members does not let it through', () => {
    // allowNonMemberRegistration returns early for a registrant with no
    // profile at all - the check has to sit above that return, or the one
    // event type open to the public would be the way round it.
    const error = refusal(ROLE_MAILBOX, { membershipStatus: 'Unknown' });

    assert.ok(error);
    assert.equal(error.statusCode, 403);

    let openEventError = null;

    try {
      validateRegistrationEligibility(
        { ...OPEN_EVENT, allowNonMemberRegistration: true },
        {
          membershipStatus: 'Unknown',
          profile: ROLE_MAILBOX,
          profileStatus: 'Active',
          requireMembershipCheck: false
        }
      );
    } catch (thrown) {
      openEventError = thrown;
    }

    assert.ok(openEventError, 'an open event must not be the way round this');
    assert.equal(openEventError.statusCode, 403);
  });

  test('the check reads the registrant, never the actor', () => {
    // The coordinator signed in on workshops@ registering a walk-in is the
    // whole point of the service accounts. Only `profile` - who is being
    // registered - is looked at here; the actor's identity is resolved
    // separately by authorizeAdminRegistrationRequest and never reaches this
    // function, so a member registered BY a role mailbox passes.
    assert.equal(refusal(MEMBER), null);
    assert.equal(refusal({ ...MEMBER, profileTags: [] }), null);
  });

  test('an unrecognised tag does not make a profile a service account', () => {
    assert.equal(refusal({ ...MEMBER, profileTags: ['vqHosting'] }), null);
  });
});
