import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  canManageWaitlist,
  canReleaseReservation,
  canRegisterOthers,
  getContactDetailsError,
  getProfileStatus,
  resolveMembershipAddress,
  validateRegistrationEligibility
} from '../api/create-registration.js';
import { getMembershipAddressErrors } from '../shared/membershipQuestions.js';
import { hashVerificationSecret } from '../api/_lib/registration-verification.js';

const OPEN_EVENT = {
  eventType: 'Workshop',
  registrationMode: 'now',
  registrationOpenAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
  registrationCloseAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  status: 'Published'
};

function assertRefused(fn, statusCode) {
  assert.throws(fn, (error) => {
    assert.equal(error.statusCode, statusCode);
    return true;
  });
}

function assertAllowed(fn) {
  assert.doesNotThrow(fn);
}

// requireMembershipCheck must only affect the membership-STATUS gate. These
// pin the two gates it must never touch, so a future edit can't accidentally
// widen its scope.
test('requireMembershipCheck does not affect the "no profile at all" gate', () => {
  assertRefused(
    () => validateRegistrationEligibility(OPEN_EVENT, {
      membershipStatus: 'Unknown',
      profile: null,
      profileStatus: '',
      requireMembershipCheck: false
    }),
    403
  );
});

test('requireMembershipCheck does not affect the reactivation-confirmation gate', () => {
  assertRefused(
    () => validateRegistrationEligibility(OPEN_EVENT, {
      membershipStatus: 'Active',
      profile: { id: 'user-1' },
      profileStatus: 'Archived',
      reactivateProfile: false,
      requireMembershipCheck: false
    }),
    400
  );
});

test('an active member always passes regardless of requireMembershipCheck', () => {
  for (const requireMembershipCheck of [true, false]) {
    assertAllowed(() => validateRegistrationEligibility(OPEN_EVENT, {
      membershipStatus: 'Active',
      profile: { id: 'user-1' },
      profileStatus: 'Active',
      requireMembershipCheck
    }));
  }
});

test('an inactive member is refused when requireMembershipCheck is on (default)', () => {
  assertRefused(
    () => validateRegistrationEligibility(OPEN_EVENT, {
      membershipStatus: 'Inactive',
      profile: { id: 'user-1' },
      profileStatus: 'Active',
      requireMembershipCheck: true
    }),
    403
  );
});

test('an inactive member is refused when requireMembershipCheck is omitted (fail closed)', () => {
  assertRefused(
    () => validateRegistrationEligibility(OPEN_EVENT, {
      membershipStatus: 'Inactive',
      profile: { id: 'user-1' },
      profileStatus: 'Active'
    }),
    403
  );
});

test('an inactive member is allowed when requireMembershipCheck is off - the actual testing use case', () => {
  assertAllowed(() => validateRegistrationEligibility(OPEN_EVENT, {
    membershipStatus: 'Inactive',
    profile: { id: 'user-1' },
    profileStatus: 'Active',
    requireMembershipCheck: false
  }));
});

test('an event that already allows non-member registration is unaffected by requireMembershipCheck either way', () => {
  const event = { ...OPEN_EVENT, allowNonMemberRegistration: true };

  for (const requireMembershipCheck of [true, false]) {
    assertAllowed(() => validateRegistrationEligibility(event, {
      membershipStatus: 'Inactive',
      profile: { id: 'user-1' },
      profileStatus: 'Active',
      requireMembershipCheck
    }));
  }
});

// canRegisterOthers reads only the caller's own stored profile - never the
// request body - so these fixtures represent that profile, not anything the
// admin's client could assert about itself.
describe('canRegisterOthers', () => {
  test('a Super User can register others regardless of their permissions object', () => {
    assert.equal(canRegisterOthers({ permissions: {}, role: 'Super User', status: 'Active' }), true);
  });

  test('an Active Admin with the permission can', () => {
    assert.equal(
      canRegisterOthers({ permissions: { registerOthers: true }, role: 'Admin', status: 'Active' }),
      true
    );
  });

  test('an Active Admin without the permission cannot', () => {
    assert.equal(
      canRegisterOthers({ permissions: { registerOthers: false }, role: 'Admin', status: 'Active' }),
      false
    );
    assert.equal(
      canRegisterOthers({ permissions: {}, role: 'Admin', status: 'Active' }),
      false
    );
  });

  test('an Inactive Admin cannot, even with the permission - the status gate wins', () => {
    assert.equal(
      canRegisterOthers({ permissions: { registerOthers: true }, role: 'Admin', status: 'Inactive' }),
      false
    );
  });

  test('a General User cannot, even if permissions somehow carries the key', () => {
    assert.equal(
      canRegisterOthers({ permissions: { registerOthers: true }, role: 'General User', status: 'Active' }),
      false
    );
  });

  test('a missing or empty profile cannot', () => {
    assert.equal(canRegisterOthers(null), false);
    assert.equal(canRegisterOthers({}), false);
  });
});

describe('canManageWaitlist', () => {
  test('a Super User can manage the waitlist regardless of their permissions object', () => {
    assert.equal(canManageWaitlist({ permissions: {}, role: 'Super User', status: 'Active' }), true);
  });

  test('an Active Admin with the permission can', () => {
    assert.equal(
      canManageWaitlist({ permissions: { manageWaitlist: true }, role: 'Admin', status: 'Active' }),
      true
    );
  });

  test('an Active Admin without the permission cannot', () => {
    assert.equal(
      canManageWaitlist({ permissions: { manageWaitlist: false }, role: 'Admin', status: 'Active' }),
      false
    );
    assert.equal(
      canManageWaitlist({ permissions: {}, role: 'Admin', status: 'Active' }),
      false
    );
  });

  test('an Inactive Admin cannot, even with the permission - the status gate wins', () => {
    assert.equal(
      canManageWaitlist({ permissions: { manageWaitlist: true }, role: 'Admin', status: 'Inactive' }),
      false
    );
  });

  test('a General User cannot, even if permissions somehow carries the key', () => {
    assert.equal(
      canManageWaitlist({ permissions: { manageWaitlist: true }, role: 'General User', status: 'Active' }),
      false
    );
  });

  test('a missing or empty profile cannot', () => {
    assert.equal(canManageWaitlist(null), false);
    assert.equal(canManageWaitlist({}), false);
  });
});

describe('getProfileStatus', () => {
  test('a Super User reads Active regardless of what their stored status field says', () => {
    assert.equal(getProfileStatus({ role: 'Super User' }), 'Active');
    assert.equal(getProfileStatus({ role: 'Super User', status: 'Inactive' }), 'Active');
    assert.equal(getProfileStatus({ role: 'Super User', status: '' }), 'Active');
  });

  test('an ordinary profile passes its stored status through', () => {
    assert.equal(getProfileStatus({ role: 'Admin', status: 'Active' }), 'Active');
    assert.equal(getProfileStatus({ role: 'General User', status: 'Inactive' }), 'Inactive');
  });

  test('an ordinary profile with no stored status reads Unknown, not Active', () => {
    assert.equal(getProfileStatus({ role: 'General User' }), 'Unknown');
  });

  test('archived fields win over a non-Super-User stored status', () => {
    assert.equal(getProfileStatus({ archivedDate: '2026-01-01', role: 'Admin', status: 'Active' }), 'Archived');
    assert.equal(getProfileStatus({ archivedBy: 'admin-1', role: 'Admin' }), 'Archived');
    assert.equal(getProfileStatus({ role: 'Admin', status: 'Archived' }), 'Archived');
  });

  test('a missing profile returns an empty string', () => {
    assert.equal(getProfileStatus(null), '');
  });
});

describe('canReleaseReservation', () => {
  const RESERVATION_ID = 'reservation-1';
  const TOKEN = 'the-real-token';
  const ACTIVE_RESERVATION = {
    status: 'Active',
    tokenHash: hashVerificationSecret(RESERVATION_ID, TOKEN)
  };

  test('an Active reservation releases when the token matches', () => {
    assert.equal(canReleaseReservation(ACTIVE_RESERVATION, RESERVATION_ID, TOKEN), true);
  });

  test('the wrong token is refused, even against a real Active reservation', () => {
    assert.equal(canReleaseReservation(ACTIVE_RESERVATION, RESERVATION_ID, 'wrong-token'), false);
  });

  test('a token issued for a different reservation id is refused', () => {
    assert.equal(canReleaseReservation(ACTIVE_RESERVATION, 'reservation-2', TOKEN), false);
  });

  test('a reservation that already finished (Reserved into a real registration) is refused, not silently re-released', () => {
    assert.equal(
      canReleaseReservation({ ...ACTIVE_RESERVATION, status: 'Consumed' }, RESERVATION_ID, TOKEN),
      false
    );
  });

  test('an already-Released reservation is refused rather than released twice', () => {
    assert.equal(
      canReleaseReservation({ ...ACTIVE_RESERVATION, status: 'Released' }, RESERVATION_ID, TOKEN),
      false
    );
  });

  test('a missing reservation is refused rather than throwing', () => {
    assert.equal(canReleaseReservation(null, RESERVATION_ID, TOKEN), false);
    assert.equal(canReleaseReservation(undefined, RESERVATION_ID, TOKEN), false);
  });
});

describe('getContactDetailsError', () => {
  const COMPLETE = { email: 'ada@example.com', name: 'Ada Lovelace', phone: '9195551234' };

  test('a self-registrant must give a phone number', () => {
    assert.equal(getContactDetailsError(COMPLETE, false), '');
    assert.equal(
      getContactDetailsError({ ...COMPLETE, phone: '' }, false),
      'Name, email, and phone are required.'
    );
  });

  // The admin form shows the phone read-only from the stored profile and
  // offers no way to type one, so requiring it made a member with no number on
  // file impossible to register rather than merely incomplete.
  test('an admin registering a matched member does not', () => {
    assert.equal(getContactDetailsError({ ...COMPLETE, phone: '' }, true), '');
    assert.equal(getContactDetailsError({ ...COMPLETE, phone: undefined }, true), '');
  });

  test('name and email are required of both', () => {
    for (const isAdminRegister of [false, true]) {
      assert.equal(
        getContactDetailsError({ ...COMPLETE, name: '' }, isAdminRegister),
        'Name and email are required.'
      );
      assert.equal(
        getContactDetailsError({ ...COMPLETE, email: '' }, isAdminRegister),
        'Name and email are required.'
      );
    }
  });
});


// Which address a membership signup is judged on - the one it leaves behind on
// the profile, since that is what the registration sheet shows the
// coordinator.
describe('the mailing address a membership registration ends up with', () => {
  const STORED = {
    city: 'Knoxville',
    postalCode: '37902',
    state: 'TN',
    street: '12 Market Square'
  };

  test('what the registrant typed replaces what the profile held', () => {
    const resolved = resolveMembershipAddress(
      { billingAddress: STORED },
      { billingAddress: { city: 'Maryville', postalCode: '37801', state: 'tn', street: '9 oak lane' } }
    );

    assert.equal(resolved.street, '9 Oak Lane');
    assert.equal(resolved.city, 'Maryville');
    assert.equal(resolved.state, 'TN');
    assert.equal(resolved.postalCode, '37801');
    assert.deepEqual(getMembershipAddressErrors(resolved), {});
  });

  test('a request carrying no address at all falls back to the stored one', () => {
    // A returning member who was shown their profile and did not open the
    // editor. The write leaves billingAddress alone in that case, so the
    // stored address is what the sheet will show and what has to be judged.
    assert.deepEqual(getMembershipAddressErrors(resolveMembershipAddress({ billingAddress: STORED }, {})), {});
  });

  test('an address cleared out in the request does not pass on the stored one', () => {
    // The key IS present, so the write replaces the profile's address with
    // this - which would empty the coordinator's columns.
    const resolved = resolveMembershipAddress(
      { billingAddress: STORED },
      { billingAddress: { city: '', postalCode: '', state: '', street: '' } }
    );

    assert.deepEqual(Object.keys(getMembershipAddressErrors(resolved)).sort(), [
      'billingCity',
      'billingPostalCode',
      'billingState',
      'billingStreet'
    ]);
  });

  test('a member with no profile and no typed address has nothing to fall back on', () => {
    assert.ok(getMembershipAddressErrors(resolveMembershipAddress(null, {})).billingStreet);
  });
});
