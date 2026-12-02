import { FieldValue } from 'firebase-admin/firestore';
import { isMembershipEvent } from '../../shared/membershipDues.js';
import { applyMemberDirectorySync } from './member-directory-profile.js';
// The one server-side source of the permission key set; api/ cannot import
// src/data/userRoles.js.
import { getPermissionsForRole } from '../admin-update-user-profile.js';

// Paying the dues is what makes somebody a member of this guild, so a paid
// membership registration activates the member's profile.
//
// That rule is not new here - api/admin-create-user.js and
// api/admin-update-user-profile.js have both applied it for as long as an
// admin has been able to record a membership payment: a payment recorded as
// Paid activates a Pending, Unknown or Inactive membership with no review
// step. What was missing is that dues paid through the registration flow never
// reached it, so a member could pay by card and stay Pending. This is that
// same rule, applied where the money actually lands.
//
// Archived is in the list on the user's instruction (2026-12-02): "for any
// archived profile if the user pays their dues the profile should be
// reactivated and status as active in both cases". So dues paid lift an
// archived membership as readily as a lapsed one. It is safe to do that
// without a second thought about admin authority because archiving now strips
// it (archiveUserProfile in src/services/userService.js) - the profile that
// comes back is a General User.
//
// The two admin endpoints that apply this rule when an admin records a payment
// still stop at Inactive. That is their own call to make: an admin looking at
// an archived membership can see it and decide, where a member paying online
// cannot.
export const ACTIVATABLE_MEMBERSHIP_STATUSES = ['Pending', 'Unknown', 'Inactive', 'Archived'];

// The other half of the same instruction: both statuses, not just membership.
// A profile is archived by `status` plus the two archive stamps, and all three
// have to come off together - isArchivedProfile() in UserControlPanel.jsx
// reads any one of them as archived, which is why clearing only the status
// would leave the profile invisible in every list but the Archived one.
// Mirrors isArchivedProfile() in UserControlPanel.jsx exactly, including that
// a plain Inactive status is NOT archived. An admin who set a profile Inactive
// without archiving it made a smaller decision, and the registration flow has
// already had the registrant confirm a reactivation before it would take the
// signup at all - so there is nothing left here to lift.
export function isArchivedProfile(profile) {
  return Boolean(profile?.archivedBy)
    || Boolean(profile?.archivedDate)
    || profile?.status === 'Archived';
}

export function shouldActivateMembership(profile) {
  return ACTIVATABLE_MEMBERSHIP_STATUSES.includes(profile?.membershipStatus || 'Unknown');
}

// Whether this registration is a membership whose money has arrived. Waived
// and No Charge are not paid: those are an admin's decision about one person,
// and the one who made it can set the membership too.
export function isPaidMembershipRegistration(registration) {
  return isMembershipEvent({ eventType: registration?.eventType })
    && registration?.paymentStatus === 'Paid';
}

// Called AFTER the write that marked the registration paid has committed, in
// the same place and for the same reason as syncEventRegistrantNames and
// syncEventRegistrationSheet: it reads the state it is acting on, and it must
// not be able to break the payment it follows.
//
// Idempotent, so the four paths that can mark a membership paid - the card
// payment, the Square webhook that backstops it, a cash or check payment
// recorded in Payment Review, and an admin collecting cash at signup - can all
// call it without caring whether another already did.
//
// Never throws. A membership that fails to activate is visible and fixable in
// User Controls; a failure thrown here would unwind a payment that has already
// been taken, which is not a trade worth making.
export async function activatePaidMembership(db, registrationId) {
  if (!registrationId) {
    return { activated: false, reason: 'No registration was given.' };
  }

  try {
    const registrationSnap = await db.collection('registrations').doc(registrationId).get();

    if (!registrationSnap.exists) {
      return { activated: false, reason: 'The registration was not found.' };
    }

    const registration = registrationSnap.data();

    if (!isPaidMembershipRegistration(registration)) {
      return { activated: false, reason: 'This is not a paid membership registration.' };
    }

    // A membership registration with no profile behind it: an older one taken
    // before the signup created a profile for a first-time member. There is
    // nothing to activate, and inventing a profile here would hide that.
    const profileId = String(registration.userId || '').trim();

    if (!profileId) {
      return { activated: false, reason: 'This registration carries no member profile.' };
    }

    return await db.runTransaction(async (transaction) => {
      const profileRef = db.collection('users').doc(profileId);
      const profileSnap = await transaction.get(profileRef);

      if (!profileSnap.exists) {
        return { activated: false, reason: 'The member profile was not found.' };
      }

      const profile = { id: profileSnap.id, ...profileSnap.data() };

      if (!shouldActivateMembership(profile)) {
        return { activated: false, reason: `Membership is ${profile.membershipStatus || 'Unknown'}.` };
      }

      const now = FieldValue.serverTimestamp();
      const activation = {
        membershipStatus: 'Active',
        membershipUpdatedDate: now,
        updatedDate: now
      };
      // Normally the registration flow has already lifted the archive - it
      // refuses a signup on an archived profile until the registrant confirms
      // a reactivation. This covers the rest: a cash or check membership
      // recorded weeks later, and a profile archived between registering and
      // paying. Written as the profile that comes back, so the directory sync
      // below sees the finished state.
      const reactivation = isArchivedProfile(profile)
        ? {
          archivedBy: FieldValue.delete(),
          archivedDate: FieldValue.delete(),
          status: 'Active',
          // An archived profile that still carries an admin role is from
          // before archiving started stripping it, and bringing it back with
          // that role is exactly what went wrong once already: a payment
          // reactivated an admin account. The rule is the same one archiving
          // applies - an archived profile comes back as an ordinary member -
          // and it matters more here, because nobody is watching this write.
          ...(['Admin', 'Super User'].includes(profile.role)
            ? { permissions: getPermissionsForRole('General User', {}), role: 'General User' }
            : {})
        }
        : {};

      transaction.update(profileRef, { ...activation, ...reactivation });
      // An Active membership on an Active profile belongs in the member
      // directory, and nothing else would have put it there - the directory is
      // only ever rebuilt by whoever changes the profile.
      applyMemberDirectorySync(
        db,
        transaction,
        profileId,
        { ...profile, ...activation, ...reactivation, status: reactivation.status || profile.status },
        now
      );

      return { activated: true, profileId, reactivated: Boolean(reactivation.status) };
    });
  } catch (error) {
    console.error('Could not activate the paid membership', registrationId, error);

    return { activated: false, reason: error.message || 'The membership could not be activated.' };
  }
}
