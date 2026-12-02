import { FieldValue } from 'firebase-admin/firestore';
import { isMembershipEvent } from '../../shared/membershipDues.js';
import { applyMemberDirectorySync } from './member-directory-profile.js';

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
// Archived is deliberately NOT in the list, exactly as in those two endpoints.
// An archived membership is a decision somebody made about a person, and a
// card payment is not the thing that should quietly undo it - the registration
// flow already asks an archived PROFILE to confirm a reactivation before it
// will take the signup, and an archived MEMBERSHIP is for an admin to lift.
export const ACTIVATABLE_MEMBERSHIP_STATUSES = ['Pending', 'Unknown', 'Inactive'];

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

      transaction.update(profileRef, activation);
      // An Active membership on an Active profile belongs in the member
      // directory, and nothing else would have put it there - the directory is
      // only ever rebuilt by whoever changes the profile.
      applyMemberDirectorySync(db, transaction, profileId, { ...profile, ...activation }, now);

      return { activated: true, profileId };
    });
  } catch (error) {
    console.error('Could not activate the paid membership', registrationId, error);

    return { activated: false, reason: error.message || 'The membership could not be activated.' };
  }
}
