import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// The Membership Profiles card has three writers that replace the WHOLE
// users/{id} document - a manual save, a membership status change, and the
// Annual Refresh's inactivation - so a field missing from one of those
// payloads is a field deleted from the member's record.
//
// Five were missing from all three: the two account-archive stamps and the
// three membership-review fields. The damage was invisible: a status change
// un-archived an account, and the record of who approved a membership and why
// was gone, with nothing on screen to say either had happened.
//
// These tests are written against firestore.rules' own field list rather than
// a list copied here, so a field added to validUser() in the future fails this
// until the builders carry it.

// configurationService.js builds Firestore refs at module scope, so
// firebase.js has to be mocked even for pure functions.
import { vi } from 'vitest';

vi.mock('../../src/lib/firebase.js', () => ({ auth: {}, db: {} }));

const {
  buildInactivatedMembershipProfile,
  buildManualMembershipProfile,
  buildMembershipStatusProfile,
  getProfilesMissingFromImport,
  isArchivedProfileRecord,
  preserveArchiveAndReview
} = await import('../../src/services/configurationService.js');

function allowedUserFields() {
  // Read from the project root rather than import.meta.url: under vitest's
  // jsdom environment that URL is not a file:// one.
  const rules = readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  return rules
    .slice(rules.indexOf('function validUser()'))
    .match(/hasOnly\(\[([^\]]*)\]/)[1]
    .match(/'([^']+)'/g)
    .map((quoted) => quoted.replaceAll("'", ''));
}

// A profile carrying every field the rules allow, so anything a builder drops
// shows up as a missing key rather than having to be guessed at.
function fullProfile(overrides = {}) {
  return {
    archivedBy: 'Guild Owner',
    archivedDate: 'archived-then',
    billingAddress: { city: 'Knoxville', country: 'United States', postalCode: '37902', state: 'TN', street: '12 Market Square' },
    createdDate: 'created-then',
    email: 'ada@example.com',
    firstName: 'Ada',
    id: 'user-1',
    lastName: 'Lovelace',
    membershipMatchedBy: 'csv',
    membershipMemberId: 'member-9',
    membershipPaymentAmount: 25,
    membershipPaymentMethod: 'Check',
    membershipPaymentNote: 'Cheque 1182',
    membershipPaymentStatus: 'Paid',
    membershipPaymentUpdatedDate: 'paid-then',
    membershipReviewNote: 'Possible duplicate - check before activating',
    membershipReviewedBy: 'Guild Owner',
    membershipReviewedDate: 'reviewed-then',
    membershipStatus: 'Active',
    membershipUpdatedDate: 'membership-then',
    membershipYearPaid: 2027,
    name: 'Ada Lovelace',
    permissions: {},
    phone: '(865) 555-0100',
    profileTags: [],
    role: 'General User',
    status: 'Inactive',
    termsAccepted: true,
    termsAcceptedDate: 'agreed-then',
    termsVersion: 'Membership Terms v3',
    updatedDate: 'updated-then',
    userId: 'user-1',
    ...overrides
  };
}

const WRITERS = [
  ['a manual save', (profile) => buildManualMembershipProfile(
    { email: profile.email, firstName: profile.firstName, lastName: profile.lastName, membershipStatus: 'Active', name: profile.name, phone: profile.phone },
    profile,
    profile.id
  )],
  ['a membership status change', (profile) => buildMembershipStatusProfile(profile, 'Archived')],
  ['the Annual Refresh inactivation', (profile) => buildInactivatedMembershipProfile(profile)]
];

describe.each(WRITERS)('%s', (_label, build) => {
  it('drops no field the rules allow on a profile', () => {
    const profile = fullProfile();
    const written = build(profile);
    const allowed = allowedUserFields();

    // Sanity: the list was actually read out of the rules file.
    expect(allowed).toContain('archivedBy');
    expect(allowed.length).toBeGreaterThan(20);

    // And the fixture covers every field the rules allow - otherwise this
    // test silently stops checking a field as soon as one is added to the
    // rules, which is exactly how it missed membershipYearPaid.
    const uncovered = allowed.filter((field) => profile[field] === undefined);

    expect(uncovered).toEqual([]);

    const dropped = allowed.filter((field) => profile[field] !== undefined && written[field] === undefined);

    expect(dropped).toEqual([]);
  });

  it('keeps the account archive and the review trail as they were', () => {
    const written = build(fullProfile());

    expect(written.archivedBy).toBe('Guild Owner');
    expect(written.archivedDate).toBe('archived-then');
    expect(written.membershipReviewNote).toBe('Possible duplicate - check before activating');
    expect(written.membershipReviewedBy).toBe('Guild Owner');
    expect(written.membershipReviewedDate).toBe('reviewed-then');
  });

  it('invents none of them for a profile that never had them', () => {
    // Firestore refuses undefined, and writing an empty archivedBy would make
    // an ordinary profile look archived to isArchivedProfile().
    const written = build(fullProfile({
      archivedBy: undefined,
      archivedDate: undefined,
      membershipReviewNote: undefined,
      membershipReviewedBy: undefined,
      membershipReviewedDate: undefined
    }));

    expect('archivedBy' in written).toBe(false);
    expect('archivedDate' in written).toBe(false);
    expect('membershipReviewNote' in written).toBe(false);
    expect('membershipReviewedBy' in written).toBe(false);
    expect('membershipReviewedDate' in written).toBe(false);
  });
});

describe('preserveArchiveAndReview', () => {
  it('passes over a blank value rather than writing it', () => {
    expect(preserveArchiveAndReview({ archivedBy: '', membershipReviewNote: null })).toEqual({});
    expect(preserveArchiveAndReview()).toEqual({});
  });
});

describe('what the Annual Refresh leaves alone', () => {
  it('skips an archived account, which archiving marks with stamps and not a status', () => {
    // archiveUserProfile writes status 'Inactive' plus the stamps - never
    // status 'Archived' - so the old `status !== 'Archived'` check matched
    // every archived account and the refresh rewrote the lot.
    const archived = { archivedBy: 'Guild Owner', id: 'user-1', role: 'General User', status: 'Inactive' };
    const ordinary = { id: 'user-2', role: 'General User', status: 'Active' };

    const missing = getProfilesMissingFromImport([archived, ordinary], new Set());

    expect(missing.map((profile) => profile.id)).toEqual(['user-2']);
  });

  it('still skips a Super User, a service account and an archived membership', () => {
    const profiles = [
      { id: 'super', role: 'Super User' },
      { id: 'service', profileTags: ['serviceAccount'], role: 'General User' },
      { id: 'archived-membership', membershipStatus: 'Archived', role: 'General User' },
      { id: 'ordinary', role: 'General User' }
    ];

    const missing = getProfilesMissingFromImport(profiles, new Set());

    expect(missing.map((profile) => profile.id)).toEqual(['ordinary']);
  });

  it('skips anyone the import already covered', () => {
    const profiles = [{ id: 'imported', role: 'General User' }];

    expect(getProfilesMissingFromImport(profiles, new Set(['imported']))).toEqual([]);
  });
});

describe('isArchivedProfileRecord', () => {
  it('reads any of the three markers, the same as the admin list does', () => {
    expect(isArchivedProfileRecord({ archivedBy: 'Guild Owner' })).toBe(true);
    expect(isArchivedProfileRecord({ archivedDate: 'then' })).toBe(true);
    expect(isArchivedProfileRecord({ status: 'Archived' })).toBe(true);
    // Inactive on its own is a smaller decision, not an archive.
    expect(isArchivedProfileRecord({ status: 'Inactive' })).toBe(false);
    expect(isArchivedProfileRecord({})).toBe(false);
  });
});


describe('a CSV row for an archived profile', () => {
  it('reactivates it, because the roster saying "member" is the admin saying so', () => {
    // The case that drove it: a member renews by check, the admin updates the
    // roster file and runs the Annual Refresh. Skipping the row left them
    // archived and not a member, with only a line of import output to say so.
    // This mirrors what paying by card does - see
    // api/_lib/membership-activation.js.
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/services/configurationService.js'),
      'utf8'
    );

    expect(source).toMatch(/const reactivation = existingByEmail && isArchivedProfileRecord\(existingByEmail\)/);
    expect(source).toMatch(/archivedBy: deleteField\(\)/);
    expect(source).toMatch(/reactivatedArchivedNames\.push\(/);
    // Named, not counted: the roster file is hand-maintained, so a stale row
    // would bring somebody back who has left.
    expect(source).toMatch(/reactivatedArchivedNames,/);
    expect(/skippedArchivedCount/.test(source)).toBe(false);
  });
});
