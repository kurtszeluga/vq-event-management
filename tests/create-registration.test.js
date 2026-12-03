import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  buildNewMemberProfile,
  canManageWaitlist,
  describeDuplicateRegistration,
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


// The member record a first-time membership signup creates for itself. Before
// it existed the guild took dues from somebody it held no member record for,
// and everything they typed - the address included - was dropped.
describe('the profile a membership signup creates', () => {
  const ADDRESS = {
    city: 'Knoxville',
    postalCode: '37902',
    state: 'TN',
    street: '12 Market Square'
  };

  function build(overrides = {}) {
    return buildNewMemberProfile({
      billingAddress: ADDRESS,
      email: 'ada@example.com',
      firstName: 'Ada',
      lastName: 'Lovelace',
      name: 'Ada Lovelace',
      phone: '(865) 555-0100',
      termsVersion: 'Membership Terms v3',
      userId: 'user-new',
      ...overrides
    });
  }

  test('carries the address, which is the whole reason the coordinator needs it', () => {
    const profile = build();

    assert.deepEqual(profile.billingAddress, {
      city: 'Knoxville',
      country: 'United States',
      postalCode: '37902',
      state: 'TN',
      street: '12 Market Square'
    });
  });

  test('waits for review rather than activating itself', () => {
    // Dues paid is not membership reviewed. Activating here would hand out
    // member-only access without anybody approving it.
    const profile = build();

    assert.equal(profile.membershipStatus, 'Pending');
    assert.equal(profile.status, 'Active');
    assert.equal(profile.role, 'General User');
    assert.equal(profile.membershipMatchedBy, 'membership signup');
  });

  test('grants nothing', () => {
    // Every permission false, from the same list the admin endpoints use.
    const { permissions } = build();

    assert.ok(Object.keys(permissions).length >= 9);
    assert.deepEqual([...new Set(Object.values(permissions))], [false]);
  });

  test('records what was agreed to', () => {
    assert.equal(build().termsAccepted, true);
    assert.equal(build().termsVersion, 'Membership Terms v3');
    // A signup that somehow carried no version still names the agreement,
    // since the profile is the record of it.
    assert.equal(build({ termsVersion: '' }).termsVersion, 'Membership Terms');
  });

  test('stores the email exactly as the lookup will search for it', () => {
    // findUserProfileByEmail matches on this field with ==, so the profile
    // this creates has to be findable by the same normalized address next
    // time the member registers.
    assert.equal(build({ email: 'ada@example.com' }).email, 'ada@example.com');
  });

  test('builds the display name from the parts, not from what was typed', () => {
    assert.equal(build({ name: 'ADA L' }).name, 'Ada Lovelace');
    // And falls back to the typed name when there are no parts to build from.
    assert.equal(build({ firstName: '', lastName: '', name: 'Ada Lovelace' }).name, 'Ada Lovelace');
  });

  test('carries the duplicate check\'s finding where the coordinator reads it', () => {
    const flagged = build({
      reviewNote: 'Possible duplicate of an existing record - check before activating: Ada Lovelace'
    });

    assert.match(flagged.membershipReviewNote, /Possible duplicate/);
    // And a clean signup leaves it empty: the field is read as "there is
    // something to look at here".
    assert.equal(build().membershipReviewNote, '');
  });

  test('writes no undefined values, which Firestore refuses outright', () => {
    for (const [key, value] of Object.entries(build({ termsVersion: undefined }))) {
      assert.notEqual(value, undefined, `${key} must not be undefined`);
    }
  });

  // The three lines that make the feature work, pinned at the source like
  // tests/admin-user-write-no-undefined.test.js does: the whole thing happens
  // inside one Firestore transaction, which no unit test here can drive.
  test('is created only for a membership, only when there is none, and is what the registration points at', () => {
    const source = readFileSync(new URL('../api/create-registration.js', import.meta.url), 'utf8');

    assert.match(
      source,
      /const newMemberProfileRef = membershipRegistration && !profile/,
      'a profile must be created for a membership with no profile, and for nothing else'
    );
    assert.match(
      source,
      /const userId = profile\?\.userId \|\| profile\?\.id \|\| newMemberProfileRef\?\.id \|\| '';/,
      "the registration's userId must fall back to the profile this request creates"
    );
    assert.match(
      source,
      /transaction\.set\(newMemberProfileRef, buildNewMemberProfile\(/,
      'the profile must be written in the same transaction as the registration'
    );
    assert.match(
      source,
      /const possibleDuplicates = newMemberProfileRef\s*\?\s*await findPossibleMemberRecords\(/,
      'a profile must never be created without the duplicate check having run'
    );
    assert.match(
      source,
      /reviewNote: describePossibleMemberRecords\(possibleDuplicates\),/,
      "the check's finding must reach the profile it is about"
    );
  });

  // The hasOnly trap: a key this writes that validUser() does not list makes
  // every later client-side edit of the profile fail with PERMISSION_DENIED -
  // the member's own Profile page, and the admin's User Controls save.
  test('writes only fields firestore.rules allows on a user profile', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    const allowed = rules
      .slice(rules.indexOf('function validUser()'))
      .match(/hasOnly\(\[([^\]]*)\]/)[1]
      .match(/'([^']+)'/g)
      .map((quoted) => quoted.replaceAll("'", ''));

    for (const key of Object.keys(build())) {
      assert.ok(allowed.includes(key), `validUser() does not allow ${key}`);
    }
  });
});


describe('what somebody already signed up is told', () => {
  test('a membership says so in words a member can act on', () => {
    const message = describeDuplicateRegistration({ eventType: 'Membership' });

    assert.match(message, /already been signed up for Guild membership/);
    assert.match(message, /contact the Guild/i);
    // Not the registration-and-event sentence, which means nothing to
    // somebody renewing their membership.
    assert.ok(!/registration already exists/.test(message));
  });

  test('every other event keeps the sentence it had', () => {
    for (const event of [{ eventType: 'Workshop' }, null]) {
      assert.equal(
        describeDuplicateRegistration(event),
        'An active registration already exists for this email and event.'
      );
    }
  });

  test('the browser and the server say the same thing', () => {
    // Two copies of a sentence drift. The browser cannot import this module -
    // it is a Vercel function - so this is what catches it.
    const source = readFileSync(new URL('../src/pages/RegisterPage.jsx', import.meta.url), 'utf8');

    assert.ok(
      source.includes('This email address has already been signed up for Guild membership.'),
      'RegisterPage must show the same membership wording as the API returns'
    );
  });
});


// The renewal guard. Membership is sold as ONE event running to 2028, and the
// duplicate check is "one active registration per email per event" - so
// without a membership year a member who joined once could never renew, and
// the signup's own "Renewing Membership" answer could never be used.
describe('a past membership registration does not block a renewal', () => {
  test('all three duplicate checks ask the same question', () => {
    // Two in create-registration (the registration itself and the Square
    // reservation that precedes it) and one in the lookup that decides what
    // the page says. Any one of them left out would refuse the renewal from a
    // different direction.
    const createSource = readFileSync(new URL('../api/create-registration.js', import.meta.url), 'utf8');
    const lookupSource = readFileSync(new URL('../api/registration-lookup.js', import.meta.url), 'utf8');

    const createGuards = createSource.match(/!isFromEarlierMembershipYear\(registration, event\)/g) || [];

    assert.equal(createGuards.length, 2, 'both create-registration checks must be scoped');
    assert.match(lookupSource, /isFromEarlierMembershipYear\(registration, event\)/);
    // And the lookup has to be given the event to ask it about.
    assert.match(lookupSource, /findActiveRegistration\(\s*db,\s*eventId,\s*email,[\s\S]{0,80}event\s*\)/);
  });
});
