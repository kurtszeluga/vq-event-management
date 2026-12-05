import { FieldValue } from 'firebase-admin/firestore';
import { getPaidMembershipYear, isMembershipEvent } from '../../shared/membershipDues.js';
import {
  ACTIVATABLE_MEMBERSHIP_STATUSES,
  canActivateMembershipOnPayment,
  isArchivedProfileRecord
} from '../../shared/membershipState.js';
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
// Both of these now live in shared/membershipState.js, which is where the
// same questions are asked from the browser. Re-exported under the names this
// module's callers and tests already use.
export { ACTIVATABLE_MEMBERSHIP_STATUSES, isArchivedProfileRecord as isArchivedProfile };

export function shouldActivateMembership(profile) {
  return canActivateMembershipOnPayment(profile);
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
// The membership year a paid registration bought. Reads the event because the
// event IS the year ("2027 Annual Guild Membership"); an older membership
// event saved before that field existed falls back to the rule the dues
// schedule implies.
async function resolvePaidYear(db, registration) {
  const eventId = String(registration?.eventId || '').trim();

  if (eventId) {
    const eventSnap = await db.collection('events').doc(eventId).get();
    const membershipYear = Number(eventSnap.exists ? eventSnap.data().membershipYear : 0);

    if (Number.isInteger(membershipYear) && membershipYear > 0) {
      return membershipYear;
    }
  }

  return getPaidMembershipYear(Date.now());
}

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
      const now = FieldValue.serverTimestamp();
      // Whether the STATUS changes. Separate from whether the money gets
      // recorded, which it always does: a member renewing while still Active
      // has nothing to activate, but their dues and the year those dues bought
      // still have to land on the profile. Treating "already Active" as
      // nothing to do left a renewal invisible and, worse, left
      // membershipYearPaid on last year.
      const activatable = shouldActivateMembership(profile);
      const paidYear = await resolvePaidYear(db, registration);
      const method = String(registration.paymentMethod || '').trim() || 'Online';
      const amount = Number(registration.amountPaid || 0);
      const note = `Membership dues recorded from the registration (${method}).`;

      // What the PROFILE says about the dues, so "has she paid?" is answerable
      // where it is asked - User Controls, and the member's own My Profile -
      // without opening the registration. The same five fields an admin
      // recording dues by hand writes in api/admin-update-user-profile.js, so
      // however the money arrived the profile ends up the same shape.
      //
      // Before this, a member could pay by card and their profile still read
      // "Imported, $0.00" from whatever CSV last touched it.
      const duesPayment = {
        membershipPaymentAmount: amount,
        membershipPaymentMethod: method,
        membershipPaymentNote: note,
        membershipPaymentStatus: 'Paid',
        membershipPaymentUpdatedDate: now,
        membershipYearPaid: paidYear,
        updatedDate: now
      };
      const activation = activatable
        ? {
          membershipStatus: 'Active',
          membershipUpdatedDate: now
        }
        : {};
      // Normally the registration flow has already lifted the archive - it
      // refuses a signup on an archived profile until the registrant confirms
      // a reactivation. This covers the rest: a cash or check membership
      // recorded weeks later, and a profile archived between registering and
      // paying. Written as the profile that comes back, so the directory sync
      // below sees the finished state.
      const reactivation = activatable && isArchivedProfileRecord(profile)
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

      transaction.update(profileRef, { ...duesPayment, ...activation, ...reactivation });

      // The history row behind both payment panels. At a DETERMINISTIC id
      // derived from the registration, because this runs after the payment
      // commits and four routes may call it - an auto-id would add a duplicate
      // line to the member's history every time one of them ran again.
      const paymentId = `membership-${registrationId}`;

      transaction.set(db.collection('payments').doc(paymentId), {
        amount,
        amountDue: Number(registration.amountDue || 0),
        createdBy: profile.userId || profileId,
        createdByEmail: registration.email || profile.email || '',
        createdByName: registration.name || profile.name || '',
        createdDate: now,
        entityId: profileId,
        entityType: 'Membership',
        eventId: String(registration.eventId || ''),
        method,
        note,
        paymentId,
        processor: method === 'Online' ? 'Square' : 'Manual',
        registrationId,
        registrationStatus: registration.status || '',
        squareTransactionId: String(registration.squareTransactionId || ''),
        status: 'Paid',
        updatedMembershipSnapshot: {
          membershipStatus: activatable ? 'Active' : (profile.membershipStatus || 'Unknown'),
          profileStatus: reactivation.status || profile.status || 'Active',
          userId: profile.userId || profileId
        },
        updatedRegistrationSnapshot: {}
      });

      // An Active membership on an Active profile belongs in the member
      // directory, and nothing else would have put it there - the directory is
      // only ever rebuilt by whoever changes the profile.
      applyMemberDirectorySync(
        db,
        transaction,
        profileId,
        {
          ...profile,
          ...duesPayment,
          ...activation,
          ...reactivation,
          status: reactivation.status || profile.status
        },
        now
      );

      return {
        activated: activatable,
        paymentRecorded: true,
        profileId,
        reactivated: Boolean(reactivation.status)
      };

    });
  } catch (error) {
    console.error('Could not activate the paid membership', registrationId, error);

    return { activated: false, reason: error.message || 'The membership could not be activated.' };
  }
}
