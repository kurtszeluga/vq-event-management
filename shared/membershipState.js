// What a membership status MEANS, in one place.
//
// Six writers set a membership status - the account signup, the membership
// signup, the dues payment, the two admin profile endpoints, and the
// Membership Profiles card with its CSV import - and until now each carried
// its own copy of the rules. The copies had drifted: the list of statuses
// appeared in four places, "is this profile archived" in three, and whether a
// paid membership may activate itself in two, with different answers.
//
// Shared rather than server-only because the same questions are asked in the
// browser (what the admin card may do) and in the Vercel functions (what a
// request may do), and those two disagreeing is how a profile ends up in a
// state no screen admits to.
//
// This module answers questions about state. It deliberately builds no write
// payloads: the client and the server create timestamps with different SDKs,
// and a shared module that tried to produce both would have to know which
// runtime it was in.

import { getMembershipYear } from './membershipDues.js';

export const MEMBERSHIP_STATUSES = ['Pending', 'Active', 'Inactive', 'Archived', 'Unknown'];

// The statuses a paid membership lifts to Active.
//
// Archived is in the list on the user's instruction (2026-12-02): "for any
// archived profile if the user pays their dues the profile should be
// reactivated and status as active in both cases". Safe to do without
// weighing admin authority, because archiving a profile now strips it.
//
// Active is absent because there is nothing to do, not because it is refused.
export const ACTIVATABLE_MEMBERSHIP_STATUSES = ['Pending', 'Unknown', 'Inactive', 'Archived'];

// Whether this member's dues are current - the question "are they paid up?"
// asked of membershipYearPaid rather than of a status somebody set by hand.
//
// At or AFTER the current year, not equal to it. Dues paid from 1 October buy
// the FOLLOWING year, so in December a member who has just paid carries 2027
// while the guild is still living in 2026 - and they are the most paid-up
// person in the room. An equality test called them lapsed, which is how this
// was found: a payment recorded in December reactivated as Inactive.
export function membershipDuesAreCurrent(profile, options = {}) {
  const { now = Date.now() } = options;
  const paidFor = Number(profile?.membershipYearPaid);

  return Number.isInteger(paidFor) && paidFor >= getMembershipYear(now, options);
}

export function readMembershipStatus(profile) {
  const status = profile?.membershipStatus;

  return MEMBERSHIP_STATUSES.includes(status) ? status : 'Unknown';
}

// Whether a membership payment arriving now should make this member Active.
//
// Paying the dues is what makes somebody a member of this guild, so this is
// true for every status except the one that is already Active. The rule is the
// same whoever took the money: a card payment through the signup, a cash or
// check payment recorded in Payment Review, or an admin recording dues on the
// profile itself.
export function canActivateMembershipOnPayment(profile) {
  return ACTIVATABLE_MEMBERSHIP_STATUSES.includes(readMembershipStatus(profile));
}

// Whether the ACCOUNT is archived - a different question from the membership
// status, and not answered by `status` alone.
//
// archiveUserProfile() in src/services/userService.js writes status 'Inactive'
// plus the two stamps and never writes status 'Archived', so a test that only
// reads `status` misses every archived account. That mistake had the Annual
// Refresh rewriting archived profiles and the CSV import writing an Active
// membership onto one.
//
// A plain Inactive status is NOT archived: an admin who set that made a
// smaller decision.
export function isArchivedProfileRecord(profile) {
  return Boolean(profile?.archivedBy)
    || Boolean(profile?.archivedDate)
    || profile?.status === 'Archived';
}

// Whether a profile in this state may hold the Admin role.
//
// Admin authority depends on BOTH axes being Active: a lapsed membership or a
// deactivated account loses it. Super User is exempt wherever it is checked -
// the account able to promote people is not demoted by a membership lapse -
// so callers handle that role before asking this.
//
// Said once because it was being asked twice, in two shapes: the server
// resolving a requested role (getAllowedRoleForMembership in
// api/admin-update-user-profile.js) and the browser preserving or demoting a
// stored one (getMembershipAllowedRole in src/services/configurationService.js).
export function adminRoleIsAllowed({ membershipStatus, status } = {}) {
  return membershipStatus === 'Active' && (status || 'Active') === 'Active';
}
