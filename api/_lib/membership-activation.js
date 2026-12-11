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

// The membership fields a dues payment writes, and therefore the exact set a
// refund has to put back.
//
// Deliberately NOT role, permissions or the archive stamps. Activating can
// strip an admin role from a profile that was archived carrying one, and
// putting that back on a refund would hand administrative access to somebody
// whose money has just been returned. Re-archiving is left alone for the same
// reason: archiving is an account decision somebody made, a refund is a money
// event, and silently locking an account out because a payment was reversed is
// a bigger act than the refund itself.
const REVERTIBLE_FIELDS = [
  'membershipStatus',
  'membershipYearPaid',
  'membershipPaymentStatus',
  'membershipPaymentMethod',
  'membershipPaymentAmount',
  'membershipPaymentNote'
];

// null rather than undefined for a field that was not set, because the
// snapshot has to be able to say "this had no value" - restoring it means
// deleting the field, not writing 0 or an empty string. A first-time member
// who pays and is refunded must end up with NO membershipYearPaid, not 0.
function snapshotMembership(source) {
  return REVERTIBLE_FIELDS.reduce(
    (snapshot, field) => ({
      ...snapshot,
      [field]: source?.[field] === undefined ? null : source[field]
    }),
    {}
  );
}

function sameMembershipState(profile, snapshot) {
  return REVERTIBLE_FIELDS.every((field) => {
    const current = profile?.[field] === undefined ? null : profile[field];

    return current === (snapshot?.[field] === undefined ? null : snapshot[field]);
  });
}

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
      const paymentRef = db.collection('payments').doc(`membership-${registrationId}`);
      const profileSnap = await transaction.get(profileRef);
      // Read before any write, and read it at all because of what the second
      // run would otherwise do - see the before-snapshot below.
      const existingPaymentSnap = await transaction.get(paymentRef);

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

      transaction.set(paymentRef, {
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
          userId: profile.userId || profileId,
          // What this payment changed, both sides of it, so a refund can put
          // back the state the member was actually in rather than guessing at
          // a fixed "Inactive". A member who was Active for this year and paid
          // early for the next one should come out of a refund still Active
          // for this year - a fixed value cannot express that.
          //
          // Nested inside this map on purpose: validPayment() in
          // firestore.rules pins the TOP-LEVEL keys with hasOnly, and nothing
          // client-side writes these rows, so keeping the pair in here avoids
          // a rules change that would only ever matter in theory.
          // The ORIGINAL before-state, kept across re-runs.
          //
          // This function is idempotent for the profile, but the payment row
          // is written with set(), which rewrites the whole document - so a
          // second run recaptured `before` from a profile the FIRST run had
          // already made Active. The snapshot then said the member was Active
          // and paid up before they paid, and a refund restoring it did
          // nothing at all while still writing its refund row.
          //
          // Found on test 2026-12-05 by paying dues and refunding them: the
          // Refunded row appeared, the membership stayed Active. A second run
          // is routine - the Square webhook backstops the card payment, and
          // Payment Review can mark the same registration paid again.
          before: existingPaymentSnap.exists
            && existingPaymentSnap.data().updatedMembershipSnapshot?.before
            ? existingPaymentSnap.data().updatedMembershipSnapshot.before
            : snapshotMembership(profile),
          after: snapshotMembership({ ...profile, ...duesPayment, ...activation })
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

// Whether this registration is a membership whose money has gone back.
export function isRefundedMembershipRegistration(registration) {
  return isMembershipEvent({ eventType: registration?.eventType })
    && registration?.paymentStatus === 'Refunded';
}

// The reverse of activatePaidMembership: a refunded membership puts the
// member back the way the payment found them.
//
// Asked for on 2026-12-05 - "if we do a membership refund shouldn't the
// membership status revert" - and built as a restore rather than a fixed
// "Inactive", on the user's own refinement. The fixed value is wrong for the
// renewal case: a member who is Active for this year and pays early for the
// next one, then gets refunded, is still a paid-up member of THIS year.
// Only the state the payment actually changed should come back.
//
// Optimistic: it restores only while the profile still looks the way the
// payment left it. If an admin edited the membership, or a CSV import ran, or
// another payment landed in between, the profile has moved on and putting the
// old values back would silently undo somebody's work - so it stops and says
// so, leaving the fix to a person who can see the whole picture.
//
// Called after the write that marked the registration refunded has committed,
// in the same places and for the same reasons as its opposite. Never throws:
// a membership that fails to revert is visible and fixable in User Controls,
// while an exception here would unwind a refund that has already been paid.
export async function revertRefundedMembership(db, registrationId) {
  if (!registrationId) {
    return { code: 'no-registration', reverted: false, reason: 'No registration was given.' };
  }

  try {
    const registrationSnap = await db.collection('registrations').doc(registrationId).get();

    if (!registrationSnap.exists) {
      return { code: 'no-registration', reverted: false, reason: 'The registration was not found.' };
    }

    const registration = registrationSnap.data();

    if (!isRefundedMembershipRegistration(registration)) {
      return { code: 'not-membership-refund', reverted: false, reason: 'This is not a refunded membership registration.' };
    }

    const profileId = String(registration.userId || '').trim();

    if (!profileId) {
      return { code: 'guest', reverted: false, reason: 'This registration carries no member profile.' };
    }

    return await db.runTransaction(async (transaction) => {
      const paymentRef = db.collection('payments').doc(`membership-${registrationId}`);
      const refundRef = db.collection('payments').doc(`membership-refund-${registrationId}`);
      const profileRef = db.collection('users').doc(profileId);
      const paymentSnap = await transaction.get(paymentRef);
      const refundSnap = await transaction.get(refundRef);
      const profileSnap = await transaction.get(profileRef);

      if (!profileSnap.exists) {
        return { code: 'profile-missing', reverted: false, reason: 'The member profile was not found.' };
      }

      if (refundSnap.exists) {
        return { code: 'already-applied', reverted: false, reason: 'This refund has already been applied.' };
      }

      // A membership paid before the before-snapshot existed, or one an admin
      // recorded straight onto the profile. There is no record of what to put
      // back, and inventing one would be worse than leaving it to a person.
      const previous = paymentSnap.exists ? paymentSnap.data().updatedMembershipSnapshot?.before : null;
      const applied = paymentSnap.exists ? paymentSnap.data().updatedMembershipSnapshot?.after : null;

      if (!previous || !applied) {
        return {
          code: 'no-before-state',
          reverted: false,
          reason: 'This payment carries no before-state, so there is nothing to put back.'
        };
      }

      const profile = profileSnap.data();

      if (!sameMembershipState(profile, applied)) {
        return {
          code: 'changed',
          currentStatus: profile.membershipStatus || null,
          reverted: false,
          reason: 'The membership has changed since this payment, so it was left alone.'
        };
      }

      const now = FieldValue.serverTimestamp();
      const restore = REVERTIBLE_FIELDS.reduce(
        (payload, field) => ({
          ...payload,
          [field]: previous[field] === null || previous[field] === undefined
            ? FieldValue.delete()
            : previous[field]
        }),
        {}
      );

      transaction.update(profileRef, {
        ...restore,
        membershipPaymentUpdatedDate: now,
        membershipUpdatedDate: now,
        updatedDate: now
      });

      // Its own row rather than rewriting the payment's: the member did pay,
      // and then was refunded. Both are true and both belong in the history.
      transaction.set(refundRef, {
        amount: Number(registration.amountPaid || paymentSnap.data().amount || 0),
        amountDue: 0,
        createdBy: profile.userId || profileId,
        createdByEmail: registration.email || profile.email || '',
        createdByName: registration.name || profile.name || '',
        createdDate: now,
        entityId: profileId,
        entityType: 'Membership',
        eventId: String(registration.eventId || ''),
        method: String(registration.paymentMethod || '').trim() || 'Online',
        note: 'Membership dues refunded; the membership was put back as it was before the payment.',
        paymentId: `membership-refund-${registrationId}`,
        processor: paymentSnap.data().processor || 'Manual',
        registrationId,
        registrationStatus: registration.status || '',
        squareTransactionId: String(registration.squareTransactionId || ''),
        status: 'Refunded',
        updatedMembershipSnapshot: {
          membershipStatus: previous.membershipStatus || 'Unknown',
          profileStatus: profile.status || 'Active',
          userId: profile.userId || profileId
        },
        updatedRegistrationSnapshot: {}
      });

      applyMemberDirectorySync(
        db,
        transaction,
        profileId,
        { ...profile, ...previous },
        now
      );

      return { code: 'reverted', profileId, reverted: true, restoredTo: previous.membershipStatus || null };
    });
  } catch (error) {
    console.error('Could not revert the refunded membership', registrationId, error);

    return { code: 'error', reverted: false, reason: error.message || 'The membership could not be reverted.' };
  }
}

// What a refund did to the member's membership, in words an admin can act on.
// Every outcome is deliberate, but "the registration says Refunded and the
// member still says Active" reads as a bug unless it comes with its reason -
// which is how it was reported on 2026-12-11, about members who were already
// Active before the payment that was refunded.
//
// Returns '' when the registration is not a membership at all, so a caller can
// append it to any refund message without checking the event type first.
export function describeMembershipRefundOutcome(result = {}) {
  switch (result.code) {
    case 'reverted':
      return result.restoredTo === 'Active'
        ? 'Membership: this member was already Active before this payment, so they stay Active.'
        : `Membership: put back to ${result.restoredTo || 'no status'}, as it was before this payment.`;
    case 'awaiting-square':
      return 'Membership: it will be put back once Square confirms the refund.';
    case 'guest':
      return 'Membership: nothing to change - this signup has no member profile.';
    case 'profile-missing':
      return 'Membership: nothing to change - the member profile no longer exists.';
    case 'already-applied':
      return 'Membership: this refund was already applied to the membership.';
    case 'no-before-state':
      return 'Membership: left as it is. This payment was recorded before the app kept the '
        + 'membership\'s earlier state, so set it by hand in User Controls if it is wrong.';
    case 'changed':
      return `Membership: left at ${result.currentStatus || 'its current status'}. It was changed after `
        + 'this payment (an edit, an import or another payment), so check it in User Controls.';
    case 'error':
      return `Membership: could not be updated (${result.reason || 'unknown error'}). Check it in User Controls.`;
    default:
      return '';
  }
}
