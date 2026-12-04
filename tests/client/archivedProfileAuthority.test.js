import { beforeEach, describe, expect, it, vi } from 'vitest';

// Two rules the user set on 2026-12-02, both about an archived profile:
// archiving it strips its admin authority, and paying dues brings it back as
// an ordinary member. The second half lives server-side in
// tests/membership-activation.test.js; this is the archiving half, plus the
// list that was hiding profiles from the member search.

const h = vi.hoisted(() => ({ batch: null, profile: {}, queryArgs: [] }));

vi.mock('../../src/lib/firebase.js', () => ({ auth: {}, db: {} }));

vi.mock('firebase/firestore', () => ({
  collection: (...args) => ({ __collection: args }),
  // reactivateUserProfile rebuilds the member directory entry, which deletes
  // or writes one document outside the batch.
  deleteDoc: vi.fn(),
  deleteField: () => '__deleteField',
  doc: (...args) => ({ __doc: args }),
  getDoc: async () => ({ data: () => h.profile, exists: () => true }),
  getDocs: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
  orderBy: (...args) => ({ __orderBy: args }),
  query: (...args) => {
    h.queryArgs.push(args);

    return { __query: args };
  },
  serverTimestamp: () => '__serverTimestamp',
  setDoc: vi.fn(),
  where: vi.fn(),
  writeBatch: () => h.batch
}));

const { archiveUserProfile } = await import('../../src/services/userService.js');
const { subscribeToMembershipProfiles } =
  await import('../../src/services/configurationService.js');

beforeEach(() => {
  h.queryArgs = [];
  h.batch = {
    commit: vi.fn(async () => {}),
    delete: vi.fn(),
    set: vi.fn(),
    update: vi.fn()
  };
});

function archivedPayload() {
  // The first update is the profile; the directory sync and audit log follow.
  return h.batch.update.mock.calls[0][1];
}

describe('archiving a profile', () => {
  it('strips an Admin down to a General User with nothing granted', async () => {
    h.profile = { email: 'admin@example.com', name: 'Ada Lovelace', role: 'Admin' };

    await archiveUserProfile('user-1', { name: 'Guild Owner' });

    const payload = archivedPayload();

    expect(payload.role).toBe('General User');
    expect([...new Set(Object.values(payload.permissions))]).toEqual([false]);
    expect(payload.status).toBe('Archived');
    expect(payload.archivedBy).toBe('Guild Owner');
  });

  it('strips a Super User too', async () => {
    // The user's instruction. An archived profile that keeps an admin role
    // gets that role back the moment anything reactivates it - and paying dues
    // now reactivates a profile.
    h.profile = { email: 'owner@example.com', name: 'Guild Owner', role: 'Super User' };

    await archiveUserProfile('user-1', { name: 'Someone Else' });

    expect(archivedPayload().role).toBe('General User');
    expect([...new Set(Object.values(archivedPayload().permissions))]).toEqual([false]);
  });

  it('leaves a General User\'s role and permissions alone', async () => {
    // Nothing to strip, and writing the defaults over whatever is stored
    // would be a change this action never promised to make.
    h.profile = { email: 'member@example.com', name: 'Grace Hopper', role: 'General User' };

    await archiveUserProfile('user-1', { name: 'Guild Owner' });

    expect(archivedPayload().role).toBeUndefined();
    expect(archivedPayload().permissions).toBeUndefined();
    expect(archivedPayload().status).toBe('Archived');
  });

  it('refuses a service account before any of that', async () => {
    h.profile = { name: 'VQ Hosting', profileTags: ['serviceAccount'], role: 'Admin' };

    await expect(archiveUserProfile('user-1', { name: 'Guild Owner' }))
      .rejects.toThrow(/service account/i);
    expect(h.batch.update).not.toHaveBeenCalled();
  });
});

describe('the member profiles list', () => {
  it('is not ordered by name, which hid profiles that have none', () => {
    // Firestore drops a document with no value for the ordered field, so a
    // profile whose name was never set was missing from the card whose whole
    // job is finding member profiles - with nothing on screen to say so. The
    // card sorts by last name in the browser anyway.
    subscribeToMembershipProfiles(() => {}, () => {});

    const [args] = h.queryArgs;

    expect(args.some((argument) => argument?.__orderBy)).toBe(false);
  });
});


describe('archiving ends the membership with the record', () => {
  it('marks the membership Archived in the same write', () => {
    // Archiving says this person is no longer part of the guild. Leaving the
    // membership Active is what made a profile read as archived on one screen
    // and as a paid-up member on another.
    h.profile = { email: 'member@example.com', name: 'Grace Hopper', role: 'General User' };

    return archiveUserProfile('user-1', { name: 'Guild Owner' }).then(() => {
      expect(archivedPayload().membershipStatus).toBe('Archived');
      expect(archivedPayload().membershipUpdatedDate).toBeTruthy();
    });
  });
});

describe('reactivating a profile', () => {
  function reactivatedPayload() {
    return h.batch.update.mock.calls[0][1];
  }

  it('brings the record back but not the membership', async () => {
    // The record coming back says "this person is with us again", not "their
    // dues are settled". Paying is what makes them Active.
    h.profile = { membershipStatus: 'Archived', name: 'Grace Hopper', role: 'General User' };

    const { reactivateUserProfile } = await import('../../src/services/userService.js');

    await reactivateUserProfile('user-1', { name: 'Guild Owner' });

    expect(reactivatedPayload().status).toBe('Active');
    expect(reactivatedPayload().membershipStatus).toBe('Inactive');
    expect(reactivatedPayload().archivedBy).toBe('__deleteField');
    expect(reactivatedPayload().archivedDate).toBe('__deleteField');
  });

  it('restores the membership when the dues for this year are already paid', async () => {
    const { getMembershipYear } = await import('../../shared/membershipDues.js');

    h.profile = {
      membershipStatus: 'Archived',
      membershipYearPaid: getMembershipYear(Date.now()),
      name: 'Grace Hopper',
      role: 'General User'
    };

    const { reactivateUserProfile } = await import('../../src/services/userService.js');

    await reactivateUserProfile('user-1', { name: 'Guild Owner' });

    expect(reactivatedPayload().membershipStatus).toBe('Active');
  });

  it('counts dues paid for a FUTURE year as current', async () => {
    // The bug live testing found. Dues paid from 1 October buy the following
    // year, so in December a member who has just paid carries next year -
    // and an equality test called them lapsed and reactivated them Inactive.
    const { getMembershipYear } = await import('../../shared/membershipDues.js');

    h.profile = {
      membershipStatus: 'Archived',
      membershipYearPaid: getMembershipYear(Date.now()) + 1,
      name: 'Grace Hopper',
      role: 'General User'
    };

    const { reactivateUserProfile } = await import('../../src/services/userService.js');

    await reactivateUserProfile('user-1', { name: 'Guild Owner' });

    expect(reactivatedPayload().membershipStatus).toBe('Active');
  });

  it('does not count last year\'s dues as this year\'s', async () => {
    const { getMembershipYear } = await import('../../shared/membershipDues.js');

    h.profile = {
      membershipStatus: 'Archived',
      membershipYearPaid: getMembershipYear(Date.now()) - 1,
      name: 'Grace Hopper',
      role: 'General User'
    };

    const { reactivateUserProfile } = await import('../../src/services/userService.js');

    await reactivateUserProfile('user-1', { name: 'Guild Owner' });

    expect(reactivatedPayload().membershipStatus).toBe('Inactive');
  });
});
