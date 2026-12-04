import {
  collection,
  doc,
  deleteField,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { auth } from '../lib/firebase.js';
import { db } from '../lib/firebase.js';
import { applyMemberDirectorySync, syncMemberDirectoryProfile } from './memberDirectoryProfile.js';
import { DEFAULT_USER_PERMISSIONS } from '../data/userRoles.js';
import { isServiceAccount } from '../../shared/profileTags.js';
import { getMembershipYear } from '../../shared/membershipDues.js';

const usersCollection = () => collection(db, 'users');
const auditLogsCollection = () => collection(db, 'auditLogs');

export function subscribeToUsers(onNext, onError, { includeAdminProfiles = false } = {}) {
  const usersQuery = includeAdminProfiles
    ? query(usersCollection(), orderBy('name', 'asc'))
    : query(usersCollection(), where('role', '==', 'General User'));

  return onSnapshot(usersQuery, onNext, onError);
}

export async function updateUserProfile(userId, updates) {
  const idToken = await getAdminIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to update users.');
  }

  const response = await fetch('/api/admin-update-user-profile', {
    body: JSON.stringify({
      ...updates,
      profileId: userId
    }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'User profile could not be saved.');
  }

  return result;
}

// A member changing their OWN email address, in two steps. Both act on the
// signed-in account only - the server takes the uid from the verified token
// and never reads a profileId for these, so neither can be pointed at anybody
// else. Step one sends a code to the new address; step two applies it, moving
// the Firebase Auth record along with the profile, the member directory copy
// and every coordinator assignment copy.
export async function startOwnEmailChange(newEmail) {
  return postOwnEmailChange({ action: 'startEmailChange', newEmail });
}

export async function confirmOwnEmailChange(code) {
  return postOwnEmailChange({ action: 'confirmEmailChange', code });
}

async function postOwnEmailChange(body) {
  const idToken = await getAdminIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to change your email address.');
  }

  const response = await fetch('/api/admin-update-user-profile', {
    body: JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Your email address could not be changed.');
  }

  return result;
}

// Sign-in history for the admin user list, read live from Firebase Auth rather
// than from a mirrored field - see the handleAuthStatus note in
// api/admin-update-user-profile.js for why there is no stored copy, and why it
// shares that endpoint. Returns {} rather than throwing: the list is perfectly
// usable without it, and a failed lookup should not blank the page.
export async function loadUserAuthStatus(userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean))];

  if (!ids.length) {
    return {};
  }

  const idToken = await getAdminIdToken();

  if (!idToken) {
    return {};
  }

  try {
    const response = await fetch('/api/admin-update-user-profile', {
      body: JSON.stringify({ action: 'authStatus', userIds: ids }),
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json'
      },
      method: 'POST'
    });

    if (!response.ok) {
      return {};
    }

    const result = await parseJsonResponse(response);

    return result.accounts || {};
  } catch {
    return {};
  }
}

export async function archiveUserProfile(userId, actorProfile) {
  const userRef = doc(db, 'users', userId);
  const userSnap = await getDoc(userRef);
  const before = userSnap.exists() ? userSnap.data() : {};

  // The same two-step as archiveMembershipProfile: clear the Service Account
  // tag first. Archiving sets status Inactive and demotes an Admin, which is
  // exactly what the tag exists to prevent happening by accident.
  if (isServiceAccount(before)) {
    throw new Error(
      'This is a service account. Clear its Service Account tag before archiving it.'
    );
  }
  const archivedBy = actorProfile?.name || actorProfile?.email || 'Unknown Admin';
  const batch = writeBatch(db);
  const after = {
    archivedBy,
    archivedDate: serverTimestamp(),
    // The membership ends with the record. Archiving says this person is no
    // longer part of the guild - they died, they left, they asked to be
    // removed - and leaving the membership Active meant the profile read as
    // archived on one screen and as a paid-up member on another. The confirm
    // dialog says so before the admin presses it.
    //
    // NOTE: this makes archiving a write that touches a membership field, so
    // the admin doing it needs manageMembershipStatus as well as addUsers -
    // see membershipStatusEditable() in firestore.rules. Nobody in production
    // has one without the other.
    membershipStatus: 'Archived',
    membershipUpdatedDate: serverTimestamp(),
    // 'Archived', not 'Inactive'. Archiving used to write Inactive and rely on
    // the two stamps to mean archived, which left a plain Inactive profile as
    // a third state nobody could explain - and meant a status test alone
    // could not tell an archived account from a deactivated one.
    status: 'Archived',
    updatedDate: serverTimestamp(),
    // An archived account keeps no admin authority, whatever it had. Demoting
    // is also what makes the write legal at all: the closing clause of
    // validUserAdminUpdate() only accepts role Admin alongside status Active,
    // so archiving one while it stayed Admin was refused outright as "Missing
    // or insufficient permissions" - the Archive button simply did nothing on
    // an admin row.
    //
    // Super User is in the list on the user's instruction (2026-12-02): an
    // archived profile that still carries an admin role gets that role back
    // the moment anything reactivates it, and paying dues now reactivates a
    // profile. The UI never offers Archive on a Super User row
    // (canArchiveUser in UserControlPanel.jsx), so this is the belt to that
    // braces rather than a path anybody walks - and note that demoting the
    // last Super User leaves nobody able to promote one back, which only
    // scripts/setupFirstAdmin.mjs can undo.
    ...(['Admin', 'Super User'].includes(before.role)
      ? { permissions: DEFAULT_USER_PERMISSIONS, role: 'General User' }
      : {})
  };

  batch.update(userRef, after);
  applyMemberDirectorySync(batch, userId, {
    ...before,
    membershipStatus: 'Archived',
    status: 'Archived'
  });
  addAuditLog(batch, {
    actorProfile,
    after,
    before,
    entityId: userId,
    summary: before.role === 'Admin'
      ? `Archived user "${before.name || before.email || userId}" and demoted it from Admin to General User`
      : `Archived user "${before.name || before.email || userId}"`
  });

  return batch.commit();
}

export async function reactivateUserProfile(userId, actorProfile) {
  const userRef = doc(db, 'users', userId);
  const userSnap = await getDoc(userRef);
  const before = userSnap.exists() ? userSnap.data() : {};
  const batch = writeBatch(db);
  // The record comes back; the membership only comes back if it was paid for.
  // Bringing somebody out of the archive says "this person is with us again",
  // not "their dues are settled" - so unless they are paid up for the current
  // membership year, the membership reads Inactive and paying is what makes
  // them Active again (activatePaidMembership).
  const paidForThisYear = Number(before.membershipYearPaid) === getMembershipYear(Date.now());
  const after = {
    archivedBy: deleteField(),
    archivedDate: deleteField(),
    membershipStatus: paidForThisYear ? 'Active' : 'Inactive',
    membershipUpdatedDate: serverTimestamp(),
    status: 'Active',
    updatedDate: serverTimestamp()
  };

  batch.update(userRef, after);
  addAuditLog(batch, {
    action: 'Reactivate',
    actorProfile,
    after: {
      status: 'Active'
    },
    before,
    entityId: userId,
    summary: `Reactivated user "${before.name || before.email || userId}"`
  });

  await batch.commit();
  // The directory rule's eligibility check reads users/{id} with get(),
  // which only sees pre-commit state - this write can make the profile
  // newly eligible, so the directory sync has to happen after it lands.
  return syncMemberDirectoryProfile(userId, { ...before, status: 'Active' });
}

export async function createUserByAdmin(userData) {
  const idToken = await getAdminIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to add users.');
  }

  const response = await fetch('/api/admin-create-user', {
    body: JSON.stringify(userData),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'User could not be added.');
  }

  return result;
}

export async function updateUserPasswordByAdmin(userId, password) {
  const idToken = await getAdminIdToken();

  if (!idToken) {
    throw new Error('You must be signed in to change user passwords.');
  }

  const response = await fetch('/api/admin-update-user-profile', {
    body: JSON.stringify({ action: 'setPassword', password, userId }),
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    method: 'POST'
  });
  const result = await parseJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || 'Password could not be changed.');
  }

  return result;
}

async function parseJsonResponse(response) {
  const contentType = response.headers.get('content-type') || '';
  const bodyText = await response.text();

  if (contentType.includes('application/json')) {
    try {
      return bodyText ? JSON.parse(bodyText) : {};
    } catch {
      return { error: bodyText || 'Unexpected server response.' };
    }
  }

  if (!bodyText) {
    return {};
  }

  try {
    return JSON.parse(bodyText);
  } catch {
    return { error: bodyText };
  }
}

async function getAdminIdToken() {
  if (!auth) {
    return '';
  }

  const currentUser = auth.currentUser || (await waitForCurrentUser());

  if (!currentUser) {
    return '';
  }

  return currentUser.getIdToken();
}

function waitForCurrentUser() {
  return new Promise((resolve) => {
    const unsubscribe = onAuthStateChanged(
      auth,
      (firebaseUser) => {
        unsubscribe();
        resolve(firebaseUser);
      },
      () => {
        unsubscribe();
        resolve(null);
      }
    );
  });
}

function addAuditLog(batch, { actorProfile, after, before, entityId, summary }) {
  const auditRef = doc(auditLogsCollection());
  const actor = {
    email: actorProfile?.email || '',
    name: actorProfile?.name || actorProfile?.email || 'Unknown Admin',
    role: actorProfile?.role || '',
    userId: actorProfile?.userId || actorProfile?.id || ''
  };

  batch.set(auditRef, {
    action: 'Update',
    actorEmail: actor.email,
    actorName: actor.name,
    actorRole: actor.role,
    actorUserId: actor.userId,
    after,
    before,
    createdDate: serverTimestamp(),
    entityId,
    entityType: 'User',
    summary
  });
}
