import { Fragment, useCallback, useEffect, useState } from 'react';
import ConfirmDialog from '../ConfirmDialog.jsx';
import {
  PROFILE_TAG_OPTIONS,
  isServiceAccount,
  normalizeProfileTags
} from '../../data/profileTags.js';
import { DEFAULT_US_STATE, US_STATES } from '../../data/usStates.js';
import { membershipDuesAreCurrent } from '../../../shared/membershipState.js';
import {
  MEMBERSHIP_PAYMENT_STATUSES,
  normalizeMembershipPayment
} from '../../data/membershipPayments.js';
import {
  ALL_USER_PERMISSIONS,
  DEFAULT_USER_PERMISSIONS,
  USER_PERMISSION_OPTIONS,
  MEMBERSHIP_STATUS_OPTIONS,
  USER_ROLES,
  USER_STATUSES,
  normalizePermissions
} from '../../data/userRoles.js';
import {
  createUserByAdmin,
  archiveUserProfile,
  reactivateUserProfile,
  loadUserAuthStatus,
  subscribeToUsers,
  updateUserPasswordByAdmin,
  updateUserProfile
} from '../../services/userService.js';
import {
  fetchMembershipPaymentsForUser,
  subscribeToMembershipPaymentsForUser
} from '../../services/registrationService.js';
import {
  buildDisplayName,
  buildBillingAddress,
  formatPhoneNumber,
  getProfileFirstName,
  getProfileLastName,
  toTitleCase
} from '../../utils/profileFormat.js';

const MEMBERSHIP_FILTERS = ['All', 'Pending', 'Active', 'Inactive', 'Archived', 'Unknown'];
const MEMBERSHIP_PAYMENT_FILTERS = ['All', 'Pending', 'Paid', 'Imported', 'Waived', 'Refunded'];
const MEMBERSHIP_PAYMENT_METHODS = ['Cash', 'Check', 'Comped'];

// The methods an admin may choose, plus whatever this profile already carries.
// Only Cash, Check and Comped are things an admin does by hand; 'Online' is
// written by the server when dues are paid by card, and it has to be
// selectable or the select cannot display it.
// The year the dues on this profile bought, with whether that is still
// current - the number alone reads wrong in both directions, since dues paid
// from 1 October buy the FOLLOWING year.
function formatMembershipYearPaid(user) {
  const paidFor = Number(user?.membershipYearPaid);

  if (!Number.isInteger(paidFor)) {
    return 'Not recorded';
  }

  return membershipDuesAreCurrent(user) ? `${paidFor} (current)` : `${paidFor} (not current)`;
}

function getMembershipPaymentMethods(current) {
  const stored = String(current || '').trim();

  return stored && !MEMBERSHIP_PAYMENT_METHODS.includes(stored)
    ? [stored, ...MEMBERSHIP_PAYMENT_METHODS]
    : MEMBERSHIP_PAYMENT_METHODS;
}
const QUICK_FILTERS = [
  { key: 'all', label: 'All Profiles' },
  { key: 'pending-review', label: 'Pending Review' },
  { key: 'admins', label: 'Admins' },
  { key: 'archived', label: 'Archived' }
];

function UserControlPanel({
  canManageAdminUsers = false,
  currentUserProfile,
  initialMembershipFilter = 'All',
  initialQuickFilter = 'all'
}) {
  const [detailsUserId, setDetailsUserId] = useState('');
  const [editingUserId, setEditingUserId] = useState('');
  const [error, setError] = useState('');
  const [form, setForm] = useState(null);
  const [formError, setFormError] = useState('');
  const [loadingUsers, setLoadingUsers] = useState(true);
  const [lastEditedUserId, setLastEditedUserId] = useState('');
  const [membershipFilter, setMembershipFilter] = useState(initialMembershipFilter);
  const [membershipPaymentFilter, setMembershipPaymentFilter] = useState('All');
  const [payments, setPayments] = useState([]);
  const [quickFilter, setQuickFilter] = useState(initialQuickFilter);
  const [savingUserId, setSavingUserId] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [sortConfig, setSortConfig] = useState({ key: 'lastName', direction: 'asc' });
  const [successMessage, setSuccessMessage] = useState('');
  const [pendingArchiveUser, setPendingArchiveUser] = useState(null);
  const [users, setUsers] = useState([]);
  // Read live from Firebase Auth rather than stored on the profile - see
  // api/admin-user-auth-status.js. Keyed by uid; an absent entry just means
  // not loaded yet, which renders as a dash rather than as 'Never'.
  const [authStatus, setAuthStatus] = useState({});
  const canEditMembershipStatus =
    canManageAdminUsers || Boolean(currentUserProfile?.permissions?.manageMembershipStatus);
  const pendingReviewCount = getFilteredUsers(users, 'pending-review', 'All', 'All', payments).length;

  useEffect(() => {
    setMembershipFilter(initialMembershipFilter);
  }, [initialMembershipFilter]);

  useEffect(() => {
    setQuickFilter(initialQuickFilter);
  }, [initialQuickFilter]);

  useEffect(() => {
    const unsubscribe = subscribeToUsers(
      (snapshot) => {
        setUsers(
          snapshot.docs
            .map((userDoc) => ({ id: userDoc.id, ...userDoc.data() }))
            .sort((firstUser, secondUser) =>
              (firstUser.name || firstUser.email || '').localeCompare(
                secondUser.name || secondUser.email || ''
              )
            )
        );
        setLoadingUsers(false);
      },
      (snapshotError) => {
        setError(snapshotError.message);
        setLoadingUsers(false);
      },
      { includeAdminProfiles: canManageAdminUsers }
    );

    return unsubscribe;
  }, [canManageAdminUsers]);

  // Keyed on the id list, not the array, so an unrelated profile edit
  // re-rendering the list does not re-fetch the whole roster's history.
  const userIdKey = users.map((user) => user.userId || user.id).sort().join(',');

  useEffect(() => {
    let active = true;

    if (!userIdKey) {
      setAuthStatus({});
      return undefined;
    }

    loadUserAuthStatus(userIdKey.split(','))
      .then((accounts) => {
        if (active) {
          setAuthStatus(accounts);
        }
      })
      .catch(() => {
        if (active) {
          setAuthStatus({});
        }
      });

    return () => {
      active = false;
    };
  }, [userIdKey]);

  // Only the expanded member's rows, not the whole payments collection. The
  // filter buttons, their counts and the edit form all route through
  // getCurrentMembershipPayment(), which falls back to the profile's own
  // membershipPayment* fields when no row is loaded - and those are written in
  // the same operation as every payment row, so the fallback is the same answer,
  // not a degraded one. Only the Details panel's payment *history* needs the
  // rows themselves. Keyed by a joined string so the effect does not re-run on
  // a fresh array identity each render.
  const detailsUser = users.find((user) => user.id === detailsUserId) || null;
  const detailsUserKey = [detailsUser?.id, detailsUser?.userId].filter(Boolean).join('|');

  useEffect(() => {
    if (!detailsUserKey) {
      setPayments([]);
      return undefined;
    }

    const unsubscribe = subscribeToMembershipPaymentsForUser(
      detailsUserKey.split('|'),
      (snapshot) => {
        setPayments(snapshot.docs.map((paymentDoc) => ({ id: paymentDoc.id, ...paymentDoc.data() })));
      },
      () => {
        setPayments([]);
      }
    );

    return unsubscribe;
  }, [detailsUserKey]);

  const filteredUsers = getFilteredUsers(
    users,
    quickFilter,
    membershipFilter,
    membershipPaymentFilter,
    payments
  );
  const searchedUsers = searchUsers(filteredUsers, searchTerm);

  const startAddUser = useCallback(() => {
    setEditingUserId('new');
    setError('');
    setFormError('');
    setSuccessMessage('');
    setForm({
      billingAddress: {
        city: '',
        country: 'United States',
        postalCode: '',
        state: DEFAULT_US_STATE,
        street: ''
      },
      email: '',
      firstName: '',
      lastName: '',
      membershipReviewNote: '',
      membershipPaymentAmount: '',
      membershipPaymentMethod: '',
      membershipPaymentNote: '',
      membershipPaymentStatus: 'Pending',
      membershipStatus: 'Unknown',
      permissions: DEFAULT_USER_PERMISSIONS,
      phone: '',
      profileTags: [],
      role: 'General User',
      status: 'Active',
      temporaryPassword: '',
      userId: ''
    });
  }, []);

  async function startEdit(user) {
    const billingAddress = user.billingAddress || {};
    // This member's own rows, not `payments` - that holds only the expanded
    // member's rows now, and Edit is reachable from a collapsed one. If the read
    // fails we fall back to the profile fields, which carry the same status,
    // amount and method; only the note's import-mode suffix is lost.
    let ownPayments = [];

    try {
      ownPayments = await fetchMembershipPaymentsForUser([user.id, user.userId]);
    } catch {
      ownPayments = [];
    }

    const currentMembershipPayment = getCurrentMembershipPayment(user, ownPayments);

    setEditingUserId(user.id);
    setError('');
    setFormError('');
    setSuccessMessage('');
    setForm({
      billingAddress: {
        city: billingAddress.city || '',
        country: billingAddress.country || 'United States',
        postalCode: billingAddress.postalCode || '',
        state: billingAddress.state || '',
        street: billingAddress.street || ''
      },
      email: user.email || '',
      firstName: getProfileFirstName(user),
      lastName: getProfileLastName(user),
      membershipReviewNote: user.membershipReviewNote || '',
      membershipPaymentAmount: currentMembershipPayment.amount ?? '',
      membershipPaymentMethod: currentMembershipPayment.method || '',
      membershipPaymentNote: currentMembershipPayment.note || '',
      membershipPaymentStatus: currentMembershipPayment.status || 'Pending',
      membershipStatus: user.membershipStatus || 'Unknown',
      permissions: normalizePermissions(user.permissions),
      phone: formatPhoneNumber(user.phone || ''),
      profileTags: normalizeProfileTags(user.profileTags),
      role: user.role || 'General User',
      status: user.role === 'Super User' ? 'Active' : user.status || 'Active',
      temporaryPassword: '',
      userId: user.userId || user.id
    });
  }

  function updateFormField(name, value) {
    setFormError('');
    setSuccessMessage('');
    setForm((current) => applyMembershipAuthorityGuard({ ...current, [name]: value }));
  }

  function updateRole(role) {
    setFormError('');
    setSuccessMessage('');
    setForm((current) => {
      const requestedRole = role === 'Admin' && !canProfileHoldAdminAuthority(current)
        ? 'General User'
        : role;

      return applyMembershipAuthorityGuard({
        ...current,
        permissions: requestedRole === 'Admin'
          ? normalizePermissions(current.permissions)
          : DEFAULT_USER_PERMISSIONS,
        role: requestedRole,
        status: requestedRole === 'Super User' ? 'Active' : current.status
      });
    });
  }

  function updateMembershipPaymentStatus(paymentStatus) {
    setFormError('');
    setSuccessMessage('');
    setForm((current) => {
      if (paymentStatus === 'Pending') {
        return {
          ...current,
          membershipPaymentAmount: '0',
          membershipPaymentMethod: '',
          membershipPaymentStatus: paymentStatus
        };
      }

      if (paymentStatus === 'Waived') {
        return {
          ...current,
          membershipPaymentAmount: '0',
          membershipPaymentMethod: 'Comped',
          membershipPaymentStatus: paymentStatus
        };
      }

      if (paymentStatus === 'Imported') {
        return {
          ...current,
          membershipPaymentAmount: '0',
          membershipPaymentMethod: '',
          membershipPaymentStatus: paymentStatus
        };
      }

      if (paymentStatus === 'Paid' && !['Cash', 'Check'].includes(current.membershipPaymentMethod)) {
        return {
          ...current,
          membershipPaymentMethod: 'Cash',
          membershipPaymentStatus: paymentStatus
        };
      }

      return {
        ...current,
        membershipPaymentStatus: paymentStatus
      };
    });
  }

  function updatePermission(permissionKey, value) {
    setFormError('');
    setSuccessMessage('');
    setForm((current) => ({
      ...current,
      permissions: {
        ...current.permissions,
        [permissionKey]: value
      }
    }));
  }

  function updateProfileTag(tagKey, value) {
    setFormError('');
    setSuccessMessage('');
    setForm((current) => {
      const currentTags = normalizeProfileTags(current.profileTags);

      return {
        ...current,
        profileTags: value
          ? [...new Set([...currentTags, tagKey])]
          : currentTags.filter((tag) => tag !== tagKey)
      };
    });
  }

  function updateBillingAddressField(name, value) {
    setFormError('');
    setSuccessMessage('');
    setForm((current) => ({
      ...current,
      billingAddress: {
        ...current.billingAddress,
        [name]: value
      }
    }));
  }

  async function handleSave(user) {
    setError('');
    setFormError('');
    setSuccessMessage('');
    setSavingUserId(user.id);

    try {
      if (!form.firstName.trim() || !form.lastName.trim() || !form.email.trim()) {
        throw new Error('First name, last name, and email are required.');
      }

      if (form.temporaryPassword && form.temporaryPassword.length < 8) {
        throw new Error('Temporary password must be at least 8 characters.');
      }

      if (!canManageAdminUsers && form.role !== 'General User') {
        throw new Error('Admins can only update General User profiles.');
      }

      const normalizedPermissions = normalizePermissions(form.permissions);
      const formattedFirstName = toTitleCase(form.firstName);
      const formattedLastName = toTitleCase(form.lastName);
      const displayName = buildDisplayName(formattedFirstName, formattedLastName);
      const requestedMembershipStatusForSave =
        user.role === 'Super User'
          ? user.membershipStatus || 'Unknown'
          : canEditMembershipStatus
            ? form.membershipStatus || 'Unknown'
            : user.membershipStatus || 'Unknown';
      const membershipPayment =
        canEditMembershipStatus && user.role !== 'Super User'
          ? normalizeMembershipPayment(form)
          : undefined;
      const membershipStatusForSave =
        canEditMembershipStatus
          && user.role !== 'Super User'
          && membershipPayment?.status === 'Paid'
          && ['Pending', 'Unknown', 'Inactive'].includes(requestedMembershipStatusForSave)
          ? 'Active'
          : requestedMembershipStatusForSave;
      const statusForSave = form.role === 'Super User' ? 'Active' : form.status;
      const roleForSave = getAllowedFormRole({
        canManageAdminUsers,
        membershipStatus: membershipStatusForSave,
        requestedRole: form.role,
        status: statusForSave
      });
      // Only a Super User may change the tags; everyone else carries the
      // stored ones through untouched, which is the same rule
      // api/admin-update-user-profile.js enforces.
      const payloadProfileTags = canManageAdminUsers
        ? normalizeProfileTags(form.profileTags)
        : normalizeProfileTags(user.profileTags);
      // A Super User falls through neither of the branches below, so saving one
      // used to write DEFAULT_USER_PERMISSIONS - every flag false. Nothing
      // enforcing authority reads the map for that role, so it never removed
      // access, but the profile screen and the user list both read it back, and
      // an unrelated edit to the account quietly emptied what they showed.
      const permissionsForSave =
        roleForSave === 'Super User'
          ? ALL_USER_PERMISSIONS
          : canManageAdminUsers && roleForSave === 'Admin'
            ? normalizedPermissions
            : DEFAULT_USER_PERMISSIONS;

      // A service account is exempt. The guild wants to be able to strip a
      // role mailbox of every control for a while - a coordinator stepping
      // back, an area paused - without unticking Service Account to do it:
      // clearing that tag is what puts the mailbox back in reach of the annual
      // refresh, which would mark it Inactive and demote it for good. So the
      // rule that an Admin must hold something is kept for people, where an
      // admin with nothing ticked is a mistake, and dropped for a mailbox,
      // where it is a deliberate state.
      if (
        canManageAdminUsers &&
        roleForSave === 'Admin' &&
        !isServiceAccount({ profileTags: payloadProfileTags }) &&
        !hasSelectedAdminPermission(permissionsForSave)
      ) {
        throw new Error('Select at least one admin permission before saving an Admin profile.');
      }

      // registerOthers cannot do anything without viewRegistrations: the
      // Register A Member flow reads the event's existing registrations, and
      // firestore.rules refuses that read without it. The dashboard hides the
      // control and the server refuses the request, so this pair saves an
      // admin who has been told they may register members and will find no
      // button - the exact misconfiguration that sent Kurt looking for a bug
      // on 2026-12-04.
      //
      // Refused rather than warned. The note beside the checkbox came first
      // and was too easy to save straight past, which is a guard that only
      // works on somebody already paying attention. No service-account
      // exemption here: the pair is broken for a mailbox too, and that
      // exemption exists for holding NO permissions, which is a deliberate
      // state, not for holding a combination that cannot work.
      if (
        canManageAdminUsers &&
        roleForSave === 'Admin' &&
        permissionsForSave.registerOthers &&
        !permissionsForSave.viewRegistrations
      ) {
        throw new Error(
          'Register Members On Their Behalf needs View Registrations to work. '
            + 'Tick View Registrations as well, or untick Register Members On Their Behalf.'
        );
      }

      const payload = {
        billingAddress: buildBillingAddress(form.billingAddress),
        email: form.email.trim(),
        firstName: formattedFirstName,
        lastName: formattedLastName,
        name: displayName,
        permissions: permissionsForSave,
        phone: formatPhoneNumber(form.phone),
        profileTags: payloadProfileTags,
        membershipStatus:
          user.role === 'Super User' ? user.membershipStatus || 'Unknown' : membershipStatusForSave,
        membershipReviewNote:
          canEditMembershipStatus && user.role !== 'Super User'
            ? form.membershipReviewNote || ''
            : user.membershipReviewNote || '',
        membershipPayment,
        role: roleForSave,
        status: statusForSave,
        userId: form.userId
      };

      if (user.id === 'new') {
        const result = await createUserByAdmin({
          ...payload,
          temporaryPassword: form.temporaryPassword
        });
        setLastEditedUserId(result.user?.userId || form.userId || '');
        setSuccessMessage(`User added. Temporary password: ${result.temporaryPassword}`);
      } else {
        await updateUserProfile(user.id, payload);
        if (canManageAdminUsers && form.temporaryPassword) {
          await updateUserPasswordByAdmin(user.userId || user.id, form.temporaryPassword);
        }
        setLastEditedUserId(user.id);
        setSuccessMessage('User profile saved.');
      }

      setEditingUserId('');
      setForm(null);
    } catch (saveError) {
      const message = saveError?.message || saveError?.code || 'User profile could not be saved.';
      setError(message);
      setFormError(message);
    } finally {
      setSavingUserId('');
    }
  }

  async function handleArchiveToggle(user) {
    if (!canArchiveUser(user, canManageAdminUsers, currentUserProfile) || user.id === 'new') {
      return;
    }

    setPendingArchiveUser(user);
  }

  async function handleConfirmArchiveToggle() {
    if (!pendingArchiveUser) {
      return;
    }

    const user = pendingArchiveUser;
    const isArchived = isArchivedProfile(user);
    setError('');
    setFormError('');
    setSuccessMessage('');
    setSavingUserId(user.id);

    try {
      if (isArchived) {
        await reactivateUserProfile(user.id, currentUserProfile);
      } else {
        await archiveUserProfile(user.id, currentUserProfile);
      }

      if (editingUserId === user.id) {
        setEditingUserId('');
        setForm(null);
      }

      setQuickFilter(isArchived ? 'all' : 'archived');
      setSuccessMessage(isArchived ? 'User profile reactivated.' : 'User profile archived.');
    } catch (archiveError) {
      const message =
        archiveError?.message || archiveError?.code || 'User profile could not be updated.';
      setError(message);
      setFormError(message);
    } finally {
      setSavingUserId('');
      setPendingArchiveUser(null);
    }
  }

  function renderMembershipPaymentFields() {
    if (!form) {
      return null;
    }

    return (
      <div className="membership-payment-panel">
        <span className="field-label">Current Membership Payment</span>
        <label>
          <span>Payment Status</span>
          <select
            value={form.membershipPaymentStatus}
            onChange={(event) =>
              updateMembershipPaymentStatus(event.target.value)
            }
          >
            {MEMBERSHIP_PAYMENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Payment Method</span>
          <select
            disabled={!['Paid', 'Waived', 'Refunded'].includes(form.membershipPaymentStatus)}
            value={form.membershipPaymentMethod}
            onChange={(event) =>
              updateFormField('membershipPaymentMethod', event.target.value)
            }
          >
            <option value="">Not recorded until paid</option>
            {/* The stored method first when it is not one an admin can pick.
                Dues paid by card record 'Online', which is not in this list
                because nobody takes an online payment by hand - and a select
                whose value matches no option falls back to the placeholder,
                so a member who had just paid $11 by card read as "Not
                recorded until paid" beside a Paid status. */}
            {getMembershipPaymentMethods(form.membershipPaymentMethod).map((method) => (
              <option key={method} value={method}>
                {method}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Amount Paid</span>
          <input
            disabled={form.membershipPaymentStatus !== 'Paid'}
            min="0"
            step="0.01"
            type="number"
            value={form.membershipPaymentAmount}
            onChange={(event) =>
              updateFormField('membershipPaymentAmount', event.target.value)
            }
          />
        </label>
        <label>
          <span>Payment Note</span>
          <textarea
            placeholder={form.membershipPaymentStatus === 'Refunded'
              ? 'Enter refund date, who approved it, and why.'
              : 'Optional payment note'}
            rows="3"
            value={form.membershipPaymentNote}
            onChange={(event) =>
              updateFormField('membershipPaymentNote', event.target.value)
            }
          />
        </label>
        <span className="form-help">
          Current payment status is saved on the profile. A history entry is also added when this profile is saved.
        </span>
      </div>
    );
  }

  if (loadingUsers) {
    return (
      <section className="admin-list-panel">
        <div className="empty-state">
          <h2>Loading Users</h2>
          <p>Retrieving user profiles from Firestore.</p>
        </div>
      </section>
    );
  }

  // Pinned Active/Active/Waived on every write path, so the form disables
  // them rather than offering a value the save will overwrite.
  const formIsServiceAccount = isServiceAccount(form || {});
  const sortedFilteredUsers = sortUsers(searchedUsers, sortConfig);

  return (
    <>
      <section className="admin-list-panel" id="user-controls-card">
      <div className="form-section-header form-section-header-stacked">
        <h2>User Controls</h2>
        <div className="admin-list-panel-actions">
          <button
            className="button-link button-reset secondary-action"
            disabled={Boolean(editingUserId)}
            type="button"
            onClick={startAddUser}
          >
            Add User
          </button>
        </div>
      </div>
      <p className="form-help">
        {canManageAdminUsers
          ? 'Super Users control profile roles and admin permissions.'
          : 'Admins can add and update General User profiles.'}
      </p>
      {pendingReviewCount ? (
        <div className="status-panel pending-review-panel">
          <span className="status-dot pending" />
          <span>
            <strong>{pendingReviewCount}</strong> membership {pendingReviewCount === 1 ? 'profile is' : 'profiles are'} waiting for review.
          </span>
          <button
            className="button-link button-reset secondary-action compact-action"
            type="button"
            onClick={() => {
              setQuickFilter('pending-review');
              setMembershipFilter('Pending');
            }}
          >
            Open Pending Review
          </button>
        </div>
      ) : null}
      <div className="profile-search-row">
        <label>
          <span>Search Profiles</span>
          <input
            type="search"
            placeholder="Search name, email, phone, role, or membership"
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
          />
        </label>
        {searchTerm ? (
          <button
            className="button-link button-reset secondary-action"
            type="button"
            onClick={() => setSearchTerm('')}
          >
            Clear Search
          </button>
        ) : null}
      </div>
      <span className="form-help profile-match-count profile-search-count" aria-live="polite">
        {searchTerm
          ? `${searchedUsers.length} matching ${filteredUsers.length} filtered profiles`
          : `${filteredUsers.length} shown of ${users.length} total profiles`}
      </span>
      <div className="status-filter-group" aria-label="Quick profile filter">
        {QUICK_FILTERS.filter((filter) => canManageAdminUsers || filter.key !== 'admins').map((filter) => (
          <button
            className={`status-filter-button${quickFilter === filter.key ? ' active' : ''}${filter.key === 'archived' && quickFilter === filter.key ? ' archive-active' : ''}${filter.key === 'pending-review' && quickFilter === filter.key ? ' pending-active' : ''}`}
            key={filter.key}
            type="button"
            onClick={() => setQuickFilter(filter.key)}
          >
            {`${filter.label} (${getFilteredUsers(users, filter.key, membershipFilter, membershipPaymentFilter, payments).length})`}
          </button>
        ))}
      </div>
      {quickFilter === 'pending-review' ? (
        <p className="form-help pending-review-help">
          Pending Review shows active profiles that still need Guild membership approval or follow-up.
        </p>
      ) : null}
      <div className="status-filter-group separated-filter-row" aria-label="Membership filter">
        {MEMBERSHIP_FILTERS.map((status) => (
          <button
            className={`status-filter-button${membershipFilter === status ? ' active' : ''}${status === 'Archived' && membershipFilter === status ? ' archive-active' : ''}${status === 'Pending' && membershipFilter === status ? ' pending-active' : ''}`}
            disabled={quickFilter !== 'all'}
            key={status}
            type="button"
            onClick={() => setMembershipFilter(status)}
          >
            {status === 'All'
              ? `All Membership (${getFilteredUsers(users, 'all', status, membershipPaymentFilter, payments).length})`
              : `${status} (${getFilteredUsers(users, 'all', status, membershipPaymentFilter, payments).length})`}
          </button>
        ))}
      </div>
      <div className="status-filter-group separated-filter-row" aria-label="Membership payment filter">
        {MEMBERSHIP_PAYMENT_FILTERS.map((status) => (
          <button
            className={`status-filter-button${membershipPaymentFilter === status ? ' active' : ''}${status === 'Refunded' && membershipPaymentFilter === status ? ' archive-active' : ''}${status === 'Pending' && membershipPaymentFilter === status ? ' pending-active' : ''}`}
            disabled={quickFilter !== 'all'}
            key={status}
            type="button"
            onClick={() => setMembershipPaymentFilter(status)}
          >
            {status === 'All'
              ? `All Payments (${getFilteredUsers(users, 'all', membershipFilter, status, payments).length})`
              : `${status} (${getFilteredUsers(users, 'all', membershipFilter, status, payments).length})`}
          </button>
        ))}
      </div>
      {error ? <p className="form-error">{error}</p> : null}
      {successMessage ? <p className="form-success">{successMessage}</p> : null}
      <div className="event-admin-list">
        {editingUserId === 'new' ? (
          <article className="user-admin-card">
            <div>
              <div className="card-kicker">
                <span>New User</span>
                <strong>{form.status}</strong>
              </div>
              <div className="user-edit-grid">
                <label>
                  <span>First Name</span>
                  <input
                    required
                    value={form.firstName}
                    onChange={(event) => updateFormField('firstName', event.target.value)}
                    onBlur={(event) => updateFormField('firstName', toTitleCase(event.target.value))}
                  />
                </label>
                <label>
                  <span>Last Name</span>
                  <input
                    required
                    value={form.lastName}
                    onChange={(event) => updateFormField('lastName', event.target.value)}
                    onBlur={(event) => updateFormField('lastName', toTitleCase(event.target.value))}
                  />
                </label>
                <label>
                  <span>Email</span>
                  <input
                    required
                    type="email"
                    value={form.email}
                    onChange={(event) => updateFormField('email', event.target.value)}
                  />
                </label>
                <label>
                  <span>Phone</span>
                  <input
                    value={form.phone}
                    onChange={(event) =>
                      updateFormField('phone', formatPhoneNumber(event.target.value))
                    }
                  />
                </label>
                <label>
                  <span>Temporary Password</span>
                  <input
                    placeholder="Leave blank to generate"
                    minLength={8}
                    type="text"
                    value={form.temporaryPassword}
                    onChange={(event) =>
                      updateFormField('temporaryPassword', event.target.value)
                    }
                  />
                </label>
                <div className="profile-address-panel">
                  <span className="field-label">Billing Address</span>
                  <label>
                    <span>Street Address</span>
                    <input
                      value={form.billingAddress.street}
                      onBlur={(event) =>
                        updateBillingAddressField('street', toTitleCase(event.target.value))
                      }
                      onChange={(event) =>
                        updateBillingAddressField('street', event.target.value)
                      }
                    />
                  </label>
                  <label>
                    <span>City</span>
                    <input
                      value={form.billingAddress.city}
                      onBlur={(event) =>
                        updateBillingAddressField('city', toTitleCase(event.target.value))
                      }
                      onChange={(event) =>
                        updateBillingAddressField('city', event.target.value)
                      }
                    />
                  </label>
                  <label>
                    <span>State</span>
                    <select
                      value={form.billingAddress.state}
                      onChange={(event) =>
                        updateBillingAddressField('state', event.target.value)
                      }
                    >
                      <option value="">Select State</option>
                      {US_STATES.map((state) => (
                        <option key={state.value} value={state.value}>
                          {state.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span>ZIP Code</span>
                    <input
                      value={form.billingAddress.postalCode}
                      onChange={(event) =>
                        updateBillingAddressField('postalCode', event.target.value)
                      }
                    />
                  </label>
                  <label>
                    <span>Country</span>
                    <input
                      value={form.billingAddress.country}
                      onBlur={(event) =>
                        updateBillingAddressField('country', toTitleCase(event.target.value))
                      }
                      onChange={(event) =>
                        updateBillingAddressField('country', event.target.value)
                      }
                    />
                  </label>
                </div>
                {canEditMembershipStatus ? (
                  <div className="password-panel">
                    <span className="field-label">Membership</span>
                    <label>
                      <span>Membership Status</span>
                      <select
                        value={form.membershipStatus}
                        onChange={(event) =>
                          updateFormField('membershipStatus', event.target.value)
                        }
                      >
                        {MEMBERSHIP_STATUS_OPTIONS.map((status) => (
                          <option key={status} value={status}>
                            {status}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="form-help">
                      Admin roles and permissions require Active membership and Active profile status.
                    </span>
                    {renderMembershipPaymentFields()}
                  </div>
                ) : null}
                {canManageAdminUsers ? (
                  <label>
                    <span>Role</span>
                    <select
                      value={form.role}
                      onChange={(event) => updateRole(event.target.value)}
                    >
                      {USER_ROLES.map((role) => (
                        <option
                          disabled={role === 'Admin' && !canProfileHoldAdminAuthority(form)}
                          key={role}
                          value={role}
                        >
                          {role}
                        </option>
                      ))}
                    </select>
                    {!canProfileHoldAdminAuthority(form) ? (
                      <span className="form-help">
                        Set membership and profile status to Active before assigning Admin.
                      </span>
                    ) : null}
                  </label>
                ) : null}
                <label>
                  <span>Status</span>
                  <select
                    value={form.status}
                    onChange={(event) => updateFormField('status', event.target.value)}
                  >
                    {USER_STATUSES.map((status) => (
                      <option key={status} value={status}>
                        {status}
                      </option>
                    ))}
                  </select>
                </label>
                {canManageAdminUsers ? (
                  <PermissionPanel
                    canEditAdminPermissions={canProfileHoldAdminAuthority(form)}
                    isServiceAccountProfile={formIsServiceAccount}
                    permissions={form.permissions}
                    role={form.role}
                    onChange={updatePermission}
                  />
                ) : null}
                {canManageAdminUsers ? (
                  <ProfileTagPanel
                    canManageAdminUsers={canManageAdminUsers}
                    profileTags={form.profileTags}
                    onChange={updateProfileTag}
                  />
                ) : null}
              </div>
            </div>
            {formError ? <p className="form-error">{formError}</p> : null}
            <div className="card-actions">
              <button
                className="button-link button-reset"
                disabled={Boolean(savingUserId)}
                type="button"
                onClick={() => handleSave({ id: 'new' })}
              >
                {savingUserId === 'new' ? 'Adding...' : 'Add User'}
              </button>
              <button
                className="button-link button-reset secondary-action"
                disabled={Boolean(savingUserId)}
                type="button"
                onClick={() => {
                  setEditingUserId('');
                  setForm(null);
                }}
              >
                Cancel
              </button>
            </div>
          </article>
        ) : null}
        {!editingUserId ? (
          <UserTable
            authStatus={authStatus}
            canManageAdminUsers={canManageAdminUsers}
            currentUserProfile={currentUserProfile}
            detailsUserId={detailsUserId}
            lastEditedUserId={lastEditedUserId}
            sortConfig={sortConfig}
            users={sortedFilteredUsers}
            payments={payments}
            onDetails={(userId) =>
              setDetailsUserId((currentUserId) => (currentUserId === userId ? '' : userId))
            }
            onEdit={startEdit}
            onArchive={handleArchiveToggle}
            onSort={(key) => setSortConfig((current) => ({
              key,
              direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc'
            }))}
          />
        ) : null}
        {users.map((user) => {
          const isEditing = editingUserId === user.id;

          if (!isEditing) {
            return null;
          }

          return (
            <article className="user-admin-card" key={user.id}>
              <div>
                <div className="card-kicker">
                  <span>{user.role || 'General User'}</span>
                  <strong>{getDisplayProfileStatus(user)}</strong>
                </div>
                <div className="user-edit-grid">
                    <label>
                      <span>First Name</span>
                      <input
                        value={form.firstName}
                        onChange={(event) => updateFormField('firstName', event.target.value)}
                        onBlur={(event) => updateFormField('firstName', toTitleCase(event.target.value))}
                      />
                    </label>
                    <label>
                      <span>Last Name</span>
                      <input
                        value={form.lastName}
                        onChange={(event) => updateFormField('lastName', event.target.value)}
                        onBlur={(event) => updateFormField('lastName', toTitleCase(event.target.value))}
                      />
                    </label>
                    <label>
                      <span>Email</span>
                      <input
                        type="email"
                        value={form.email}
                        onChange={(event) => updateFormField('email', event.target.value)}
                      />
                    </label>
                    <label>
                      <span>Phone</span>
                      <input
                        value={form.phone}
                        onChange={(event) =>
                          updateFormField('phone', formatPhoneNumber(event.target.value))
                        }
                      />
                    </label>
                    <div className="profile-address-panel">
                      <span className="field-label">Billing Address</span>
                      <label>
                        <span>Street Address</span>
                        <input
                          value={form.billingAddress.street}
                          onBlur={(event) =>
                            updateBillingAddressField('street', toTitleCase(event.target.value))
                          }
                          onChange={(event) =>
                            updateBillingAddressField('street', event.target.value)
                          }
                        />
                      </label>
                      <label>
                        <span>City</span>
                        <input
                          value={form.billingAddress.city}
                          onBlur={(event) =>
                            updateBillingAddressField('city', toTitleCase(event.target.value))
                          }
                          onChange={(event) =>
                            updateBillingAddressField('city', event.target.value)
                          }
                        />
                      </label>
                      <label>
                        <span>State</span>
                        <select
                          value={form.billingAddress.state}
                          onChange={(event) =>
                            updateBillingAddressField('state', event.target.value)
                          }
                        >
                          <option value="">Select State</option>
                          {US_STATES.map((state) => (
                            <option key={state.value} value={state.value}>
                              {state.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>ZIP Code</span>
                        <input
                          value={form.billingAddress.postalCode}
                          onChange={(event) =>
                            updateBillingAddressField('postalCode', event.target.value)
                          }
                        />
                      </label>
                      <label>
                        <span>Country</span>
                        <input
                          value={form.billingAddress.country}
                          onBlur={(event) =>
                            updateBillingAddressField('country', toTitleCase(event.target.value))
                          }
                          onChange={(event) =>
                            updateBillingAddressField('country', event.target.value)
                          }
                        />
                      </label>
                    </div>
                    {canManageAdminUsers ? (
                      <label>
                        <span>Role</span>
                        <select
                          value={form.role}
                          onChange={(event) => updateRole(event.target.value)}
                        >
                          {USER_ROLES.map((role) => (
                            <option
                              disabled={role === 'Admin' && !canProfileHoldAdminAuthority(form)}
                              key={role}
                              value={role}
                            >
                              {role}
                            </option>
                          ))}
                        </select>
                        {!canProfileHoldAdminAuthority(form) ? (
                          <span className="form-help">
                            Set membership and profile status to Active before assigning Admin.
                          </span>
                        ) : null}
                      </label>
                    ) : null}
                    <label>
                      <span>Status</span>
                      <select
                        disabled={form.role === 'Super User' || formIsServiceAccount}
                        value={form.status}
                        onChange={(event) => updateFormField('status', event.target.value)}
                      >
                        {USER_STATUSES.map((status) => (
                          <option key={status} value={status}>
                            {status}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="password-panel">
                      <span className="field-label">Membership</span>
                      {canEditMembershipStatus && user.role !== 'Super User' ? (
                        <>
                          <label>
                            <span>Membership Status</span>
                            <select
                              disabled={formIsServiceAccount}
                              value={form.membershipStatus}
                              onChange={(event) =>
                                updateFormField('membershipStatus', event.target.value)
                              }
                            >
                              {MEMBERSHIP_STATUS_OPTIONS.map((status) => (
                                <option key={status} value={status}>
                                  {status}
                                </option>
                              ))}
                            </select>
                          </label>
                          {/* Read-only, and deliberately so: three things
                              already write this field - the signup's card
                              payment, a payment recorded in Payment Review,
                              and saving a Paid status in the block below - and
                              a box here would be a fourth writer able to
                              disagree with all of them. It is shown because
                              "is she paid up?" is a question about THIS field,
                              and until now it appeared nowhere in User
                              Controls at all. */}
                          <span className="form-help">
                            <strong>Membership Year:</strong>{' '}
                            {formatMembershipYearPaid(user)}
                          </span>
                          <label>
                            <span>Membership Review Note</span>
                            <textarea
                              placeholder="Add a short review note for this membership profile"
                              rows="3"
                              value={form.membershipReviewNote}
                              onChange={(event) =>
                                updateFormField('membershipReviewNote', event.target.value)
                              }
                            />
                          </label>
                          {renderMembershipPaymentFields()}
                          <span className="form-help">
                            Last reviewed by {user.membershipReviewedBy || 'not recorded'} on{' '}
                            {formatDateTime(user.membershipReviewedDate)}
                          </span>
                        </>
                      ) : (
                        <span className="form-help">
                          {getDisplayMembershipStatus(user)}
                          {user.membershipMatchedBy ? `, matched by ${user.membershipMatchedBy}` : ''}
                        </span>
                      )}
                    </div>
                    {canManageAdminUsers ? (
                      <PermissionPanel
                        canEditAdminPermissions={canProfileHoldAdminAuthority(form)}
                        isServiceAccountProfile={formIsServiceAccount}
                        permissions={form.permissions}
                        role={form.role}
                        onChange={updatePermission}
                      />
                    ) : null}
                    {canManageAdminUsers ? (
                      <ProfileTagPanel
                    canManageAdminUsers={canManageAdminUsers}
                    profileTags={form.profileTags}
                    onChange={updateProfileTag}
                  />
                    ) : null}
                    {canManageAdminUsers ? (
                      <div className="password-panel">
                        <span className="field-label">Change Password</span>
                        <label>
                          <span>New Temporary Password</span>
                          <input
                            minLength={8}
                            placeholder="Leave blank to keep current password"
                            type="text"
                            value={form.temporaryPassword}
                            onChange={(event) =>
                              updateFormField('temporaryPassword', event.target.value)
                            }
                          />
                        </label>
                        <span className="form-help">Use at least 8 characters.</span>
                      </div>
                    ) : null}
                </div>
              </div>
              {formError ? <p className="form-error">{formError}</p> : null}
              <div className="card-actions">
                <button
                  className="button-link button-reset"
                  disabled={Boolean(savingUserId)}
                  type="button"
                  onClick={() => handleSave(user)}
                >
                  {savingUserId === user.id ? 'Saving...' : 'Save User'}
                </button>
                <button
                  className="button-link button-reset secondary-action"
                  disabled={Boolean(savingUserId)}
                  type="button"
                  onClick={() => {
                    setEditingUserId('');
                    setForm(null);
                  }}
                >
                  Cancel
                </button>
                {canArchiveUser(user, canManageAdminUsers, currentUserProfile) ? (
                  <button
                    className={isArchivedProfile(user)
                      ? 'button-link button-reset secondary-action archive-action'
                      : 'danger-button archive-action'}
                    disabled={Boolean(savingUserId)}
                    type="button"
                    onClick={() => handleArchiveToggle(user)}
                  >
                    {isArchivedProfile(user) ? 'Reactivate' : 'Archive'}
                  </button>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
      </section>
      <ConfirmDialog
        busy={savingUserId === pendingArchiveUser?.id}
        cancelLabel={pendingArchiveUser && isArchivedProfile(pendingArchiveUser) ? 'Keep Archived' : 'Keep Active'}
        confirmLabel={pendingArchiveUser && isArchivedProfile(pendingArchiveUser) ? 'Reactivate Profile' : 'Archive Profile'}
        description={describeArchiveToggle(pendingArchiveUser)}
        open={Boolean(pendingArchiveUser)}
        title={pendingArchiveUser && isArchivedProfile(pendingArchiveUser) ? 'Reactivate Profile' : 'Archive Profile'}
        tone="danger"
        onCancel={() => {
          if (!savingUserId) {
            setPendingArchiveUser(null);
          }
        }}
        onConfirm={handleConfirmArchiveToggle}
      />
    </>
  );
}

function getPermissionSummary(permissions) {
  const selectedPermissions = USER_PERMISSION_OPTIONS
    .filter((permission) => permissions[permission.key])
    .map((permission) => permission.label);

  return selectedPermissions.length ? selectedPermissions.join(', ') : 'No Admin Permissions';
}

function hasSelectedAdminPermission(permissions) {
  return USER_PERMISSION_OPTIONS.some((permission) => permissions[permission.key]);
}

// A service account's membership and profile status are pinned Active and its
// dues Waived, by applyServiceAccountLock on every write path. The form
// disables them rather than letting an admin set a value the save will
// silently overwrite.
function canProfileHoldAdminAuthority(profile) {
  return profile.role === 'Super User'
    || profile.status === 'Active' && profile.membershipStatus === 'Active';
}

function applyMembershipAuthorityGuard(profile) {
  if (canProfileHoldAdminAuthority(profile)) {
    return profile;
  }

  return {
    ...profile,
    permissions: DEFAULT_USER_PERMISSIONS,
    role: 'General User'
  };
}

function getAllowedFormRole({ canManageAdminUsers, membershipStatus, requestedRole, status }) {
  if (canManageAdminUsers && requestedRole === 'Super User') {
    return 'Super User';
  }

  if (
    canManageAdminUsers
    && requestedRole === 'Admin'
    && membershipStatus === 'Active'
    && status === 'Active'
  ) {
    return 'Admin';
  }

  return 'General User';
}

function getDisplayMembershipStatus(user) {
  return user.role === 'Super User' ? 'N/A' : user.membershipStatus || 'Unknown';
}

function getDisplayProfileStatus(user) {
  return user.role === 'Super User' ? 'Active' : user.status || 'Active';
}

function isVisibleAdminProfile(user) {
  return ['Admin', 'Super User'].includes(user.role)
    && !isArchivedProfile(user);
}

function isArchivedProfile(user) {
  return Boolean(user.archivedDate || user.archivedBy)
    || getDisplayProfileStatus(user) === 'Archived';
}

function sortUsers(users, sortConfig) {
  return [...users].sort((firstUser, secondUser) => {
    const firstValue = getUserSortValue(firstUser, sortConfig.key);
    const secondValue = getUserSortValue(secondUser, sortConfig.key);
    const comparison = firstValue.localeCompare(secondValue, undefined, {
      numeric: true,
      sensitivity: 'base'
    });

    return sortConfig.direction === 'asc' ? comparison : -comparison;
  });
}

function getUserSortValue(user, key) {
  if (key === 'lastName') {
    return [
      getProfileLastName(user),
      getProfileFirstName(user),
      user.email || ''
    ].join(' ');
  }

  if (key === 'role') {
    return user.role || 'General User';
  }

  if (key === 'email') {
    return user.email || '';
  }

  return user.name || user.email || '';
}

function getFilteredUsers(
  users,
  quickFilter,
  membershipFilter,
  membershipPaymentFilter = 'All',
  payments = []
) {
  return users.filter((user) => {
    if (quickFilter === 'pending-review') {
      return !isArchivedProfile(user)
        && user.role !== 'Super User'
        && getDisplayMembershipStatus(user) === 'Pending';
    }

    if (quickFilter === 'admins') {
      return isVisibleAdminProfile(user);
    }

    if (quickFilter === 'archived') {
      return isArchivedProfile(user);
    }

    const membershipStatus = getDisplayMembershipStatus(user);
    const membershipPaymentStatus = getCurrentMembershipPayment(user, payments).status || 'Pending';

    return !isArchivedProfile(user)
      && (membershipFilter === 'All'
        || (user.role !== 'Super User' && membershipStatus === membershipFilter))
      && (membershipPaymentFilter === 'All'
        || (user.role !== 'Super User' && membershipPaymentStatus === membershipPaymentFilter));
  });
}

function searchUsers(users, searchTerm) {
  const normalizedSearch = searchTerm.trim().toLowerCase();

  if (!normalizedSearch) {
    return users;
  }

  return users.filter((user) => getUserSearchText(user).includes(normalizedSearch));
}

function getUserSearchText(user) {
  return [
    user.name,
    getProfileFirstName(user),
    getProfileLastName(user),
    user.email,
    user.phone,
    user.role,
    getDisplayMembershipStatus(user),
    user.membershipPaymentStatus,
    user.membershipPaymentMethod,
    getDisplayProfileStatus(user),
    user.membershipMatchedBy,
    user.membershipMemberId,
    user.userId,
    user.id
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function formatAddress(address = {}) {
  return [
    address.street,
    address.city,
    [address.state, address.postalCode].filter(Boolean).join(' '),
    address.country
  ]
    .filter(Boolean)
    .join(', ') || 'No Billing Address';
}

// Three distinct states, and the difference matters to whoever is reading the
// list: not loaded yet, loaded and never signed in, and a real date. "Never"
// must not be shown for a lookup that simply has not answered.
function formatLastSignIn(account) {
  if (!account) {
    return '-';
  }

  if (!account.lastSignInAt) {
    return 'Never';
  }

  return formatDateTime(new Date(account.lastSignInAt));
}

function formatDateTime(value) {
  if (!value) {
    return 'Not Set';
  }

  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);

  return Number.isNaN(date.getTime()) ? 'Not Set' : date.toLocaleString();
}


function MembershipPaymentHistory({ payments }) {
  if (!payments.length) {
    return (
      <div className="payment-history-list membership-payment-history">
        <strong>Membership Payment History</strong>
        <p className="form-help">No membership payment history has been recorded yet.</p>
      </div>
    );
  }

  return (
    <div className="payment-history-list membership-payment-history">
      <strong>Membership Payment History</strong>
      {payments.map((payment) => (
        <div className="payment-history-item" key={payment.id || payment.paymentId}>
          <div>
            <strong>
              {payment.status || 'Pending'}
              {payment.method ? ` (${payment.method})` : ''}
            </strong>
            <span>{formatDateTime(payment.createdDate)}</span>
          </div>
          <div>
            <span>{formatCurrencyValue(payment.amount || 0)}</span>
            <span>{payment.createdByName || payment.createdByEmail || 'Recorded by system'}</span>
          </div>
          {payment.note ? <p>{payment.note}</p> : null}
        </div>
      ))}
    </div>
  );
}

function getMembershipPaymentHistory(user, payments = []) {
  const ids = new Set([user.id, user.userId].filter(Boolean));

  return payments
    .filter((payment) =>
      payment.entityType === 'Membership'
      && (ids.has(payment.entityId) || ids.has(payment.updatedMembershipSnapshot?.userId))
    )
    .sort((first, second) => getDateSortValue(second.createdDate) - getDateSortValue(first.createdDate));
}

function getCurrentMembershipPayment(user, payments = []) {
  const [latestPayment] = getMembershipPaymentHistory(user, payments);

  if (latestPayment) {
    return {
      amount: latestPayment.amount ?? '',
      method: latestPayment.method || '',
      note: latestPayment.note || '',
      status: latestPayment.status || 'Pending',
      updatedDate: latestPayment.createdDate
    };
  }

  return {
    amount: user.membershipPaymentAmount ?? '',
    method: user.membershipPaymentMethod || '',
    note: user.membershipPaymentNote || '',
    status: user.membershipPaymentStatus || 'Pending',
    updatedDate: user.membershipPaymentUpdatedDate
  };
}

function getDateSortValue(value) {
  if (!value) {
    return 0;
  }

  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);

  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function formatCurrencyValue(value) {
  const amount = Number(value || 0);

  return amount.toLocaleString(undefined, {
    currency: 'USD',
    style: 'currency'
  });
}

function UserTable({
  authStatus,
  canManageAdminUsers,
  currentUserProfile,
  detailsUserId,
  lastEditedUserId,
  payments,
  sortConfig,
  users,
  onDetails,
  onEdit,
  onSort
}) {
  if (!users.length) {
    return (
      <div className="empty-state compact-empty-state">
        <h2>No matching profiles</h2>
        <p>Clear the search box or choose a different profile or membership filter.</p>
      </div>
    );
  }

  return (
    <div className="user-table-wrap">
      <table className="user-table">
        <thead>
          <tr>
            <SortableHeader label="Name" sortKey="lastName" sortConfig={sortConfig} onSort={onSort} />
            <SortableHeader label="Role" sortKey="role" sortConfig={sortConfig} onSort={onSort} />
            <SortableHeader label="Email" sortKey="email" sortConfig={sortConfig} onSort={onSort} />
            {/* "Member", not "Membership": nine columns, and this header was
                one of the two setting a column's width from the label rather
                than from the "Active" underneath it. The cell below carries
                the same short label, since that is what the stacked mobile
                layout prints in front of the value. */}
            <th>Member</th>
            <th>Profile Status</th>
            {/* A non-breaking hyphen (U+2011). With the ordinary one the
                smaller header font let "LAST SIGN-" fit a line on its own and
                the column broke as "LAST SIGN-" / "IN"; this breaks it at the
                space instead. The cell's data-label below keeps the plain
                hyphen, since the mobile label has a column of its own to sit
                in. */}
            <th>Last Sign{'\u2011'}In</th>
            <th>Permissions</th>
            <th>Actions</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => {
            const isCurrentUser =
              user.id === currentUserProfile?.id ||
              user.userId === currentUserProfile?.userId;
            const displayPermissions = normalizePermissions(user.permissions);
            const displayMembership = getDisplayMembershipStatus(user);
            const displayStatus = getDisplayProfileStatus(user);
            const userId = user.userId || user.id;
            const detailsOpen = detailsUserId === user.id;
            const membershipPaymentHistory = getMembershipPaymentHistory(user, payments);
            const currentMembershipPayment = getCurrentMembershipPayment(user, payments);
            const wasLastEdited = lastEditedUserId
              && (user.id === lastEditedUserId || user.userId === lastEditedUserId);

            return (
              <Fragment key={user.id}>
                <tr className={wasLastEdited ? 'recently-edited-row' : ''}>
                  <td data-label="Name">
                    <strong>{user.name || 'Unnamed User'}</strong>
                  </td>
                  <td data-label="Role">{user.role || 'General User'}</td>
                  <td data-label="Email">{user.email || 'Email TBD'}</td>
                  <td data-label="Member">{displayMembership}</td>
                  <td data-label="Profile Status">{displayStatus}</td>
                  <td data-label="Last Sign-In">{formatLastSignIn(authStatus[userId])}</td>
                  <td data-label="Permissions">
                    {user.role === 'Super User'
                      ? 'All Permissions'
                      : getPermissionSummary(displayPermissions)}
                  </td>
                  <td data-label="Actions">
                    <div className="card-actions">
                      {isCurrentUser ? (
                        <span className="form-help">Current User</span>
                      ) : canEditUser(user, canManageAdminUsers) ? (
                        <>
                          <button
                            className="button-link button-reset"
                            type="button"
                            onClick={() => onEdit(user)}
                          >
                            Edit
                          </button>
                        </>
                      ) : (
                        <span className="form-help">Admin Profile</span>
                      )}
                    </div>
                  </td>
                  <td data-label="Details">
                    <button
                      className="button-link button-reset secondary-action"
                      type="button"
                      onClick={() => onDetails(user.id)}
                    >
                      {detailsOpen ? 'Hide Details' : 'Details'}
                    </button>
                  </td>
                </tr>
                {detailsOpen ? (
                  <tr className="configuration-detail-row">
                    <td className="configuration-detail-cell" colSpan={9}>
                      <div className="user-detail-grid">
                        <span>
                          <strong>Name</strong>
                          {user.name || 'Unnamed User'}
                        </span>
                        <span>
                          <strong>First Name</strong>
                          {getProfileFirstName(user) || 'Not Set'}
                        </span>
                        <span>
                          <strong>Last Name</strong>
                          {getProfileLastName(user) || 'Not Set'}
                        </span>
                        <span>
                          <strong>Email</strong>
                          {user.email || 'Email TBD'}
                        </span>
                        <span>
                          <strong>Phone</strong>
                          {user.phone || 'Phone TBD'}
                        </span>
                        <span>
                          <strong>Role</strong>
                          {user.role || 'General User'}
                        </span>
                        <span>
                          <strong>Status</strong>
                          {displayStatus}
                        </span>
                        <span>
                          <strong>Membership Status</strong>
                          {displayMembership}
                        </span>
                        {/* Beside the status it qualifies. The status says
                            whether somebody is a member; this says which year
                            they are paid through, and from 1 January those two
                            stop agreeing for anybody who has not renewed. */}
                        <span>
                          <strong>Membership Year</strong>
                          {formatMembershipYearPaid(user)}
                        </span>
                        <span>
                          <strong>Current Membership Payment</strong>
                          {currentMembershipPayment.status || 'Pending'}
                        </span>
                        <span>
                          <strong>Payment Amount</strong>
                          {formatCurrencyValue(currentMembershipPayment.amount || 0)}
                        </span>
                        <span>
                          <strong>Payment Method</strong>
                          {currentMembershipPayment.method || 'Not Recorded'}
                        </span>
                        <span>
                          <strong>Payment Updated</strong>
                          {formatDateTime(currentMembershipPayment.updatedDate)}
                        </span>
                        <span>
                          <strong>Membership Review Note</strong>
                          {user.membershipReviewNote || 'No Review Note'}
                        </span>
                        <span>
                          <strong>Membership Reviewed By</strong>
                          {user.membershipReviewedBy || 'Not Recorded'}
                        </span>
                        <span>
                          <strong>Membership Reviewed</strong>
                          {formatDateTime(user.membershipReviewedDate)}
                        </span>
                        <span>
                          <strong>Permissions</strong>
                          {user.role === 'Super User'
                            ? 'All Permissions'
                            : getPermissionSummary(displayPermissions)}
                        </span>
                        {canManageAdminUsers ? (
                          <span>
                            <strong>Tags</strong>
                            {normalizeProfileTags(user.profileTags).join(', ') || 'No Tags'}
                          </span>
                        ) : null}
                        <span>
                          <strong>Billing Address</strong>
                          {formatAddress(user.billingAddress)}
                        </span>
                        <span>
                          <strong>Matched By</strong>
                          {user.membershipMatchedBy || 'Not Matched'}
                        </span>
                        <span>
                          <strong>Member ID</strong>
                          {user.membershipMemberId || 'No Member Link'}
                        </span>
                        <span>
                          <strong>User ID</strong>
                          {userId}
                        </span>
                        <span>
                          <strong>Created</strong>
                          {formatDateTime(user.createdDate)}
                        </span>
                        <span>
                          <strong>Updated</strong>
                          {formatDateTime(user.updatedDate)}
                        </span>
                        <span>
                          <strong>Membership Updated</strong>
                          {formatDateTime(user.membershipUpdatedDate)}
                        </span>
                      </div>
                      <MembershipPaymentHistory payments={membershipPaymentHistory} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SortableHeader({ label, sortKey, sortConfig, onSort }) {
  const isActive = sortConfig.key === sortKey;

  return (
    <th>
      <button
        className={`table-sort-button${isActive ? ' active' : ''}`}
        type="button"
        onClick={() => onSort(sortKey)}
      >
        {label}
        <span>{isActive ? (sortConfig.direction === 'asc' ? 'A-Z' : 'Z-A') : 'Sort'}</span>
      </button>
    </th>
  );
}

function PermissionPanel({
  canEditAdminPermissions = true,
  isServiceAccountProfile = false,
  permissions,
  role,
  onChange
}) {
  return (
    <div className="permission-panel">
      <span className="field-label">Admin Permissions</span>
      {!canEditAdminPermissions ? (
        <span className="form-help">
          Admin permissions require Active membership and Active profile status.
        </span>
      ) : null}
      {/* Said here because the save no longer says it. Every other Admin is
          refused with "select at least one"; a service account can be saved
          with none, and without this the empty state reads as something the
          form forgot to stop. */}
      {isServiceAccountProfile ? (
        <span className="form-help">
          This is a service account, so it can be saved with none of these ticked -
          leave the tag in place while the mailbox is parked.
        </span>
      ) : null}
      {USER_PERMISSION_OPTIONS.map((permission) => (
        <label className="checkbox-label" key={permission.key}>
          <input
            checked={Boolean(permissions[permission.key])}
            disabled={role !== 'Admin' || !canEditAdminPermissions}
            type="checkbox"
            onChange={(event) => onChange(permission.key, event.target.checked)}
          />
          {/* Same strong/small pairing the event form's checkboxes use, so a
              permission reads like every other explained option in the app. */}
          <span className="checkbox-label-copy">
            <strong>{permission.label}</strong>
            <small>{permission.description}</small>
          </span>
        </label>
      ))}
      {/* registerOthers cannot stand on its own: the panel behind Register A
          Member reads the registrations collection for the duplicate check and
          the seat count, and firestore.rules allows that read only to
          viewRegistrations. Said at the moment the box is ticked, because
          otherwise the symptom surfaces days later on somebody else's screen,
          as a button that blanks the page instead of opening anything. */}
      {role === 'Admin' && permissions.registerOthers && !permissions.viewRegistrations ? (
        <span className="form-help">
          <strong>Register Members On Their Behalf</strong> also needs{' '}
          <strong>View Registrations</strong>: signing someone up means reading that
          event&apos;s existing registrations, so on its own it does nothing. Saving
          this combination is refused.
        </span>
      ) : null}
    </div>
  );
}

function ProfileTagPanel({ canManageAdminUsers = false, profileTags, onChange }) {
  const normalizedTags = normalizeProfileTags(profileTags);

  return (
    <div className="permission-panel">
      <span className="field-label">Profile Tags</span>
      {!canManageAdminUsers ? (
        <span className="form-help">
          Only a Super User can change these.
        </span>
      ) : null}
      {PROFILE_TAG_OPTIONS.map((tag) => (
        <label className="checkbox-label" key={tag.key}>
          <input
            checked={normalizedTags.includes(tag.key)}
            disabled={!canManageAdminUsers}
            type="checkbox"
            onChange={(event) => onChange(tag.key, event.target.checked)}
          />
          <span className="checkbox-label-copy">
            <strong>{tag.label}</strong>
            <small>{tag.description}</small>
          </span>
        </label>
      ))}
    </div>
  );
}

function canEditUser(user, canManageAdminUsers) {
  return canManageAdminUsers || user.role === 'General User';
}

// What the admin is agreeing to. Archiving ends the membership as well as the
// record, and reactivating does NOT bring the membership back unless the dues
// for this year are already paid - neither of which an admin can be expected
// to infer from "Archive this profile?".
function describeArchiveToggle(user) {
  if (!user) {
    return '';
  }

  const who = user.name || user.email || 'this profile';

  if (isArchivedProfile(user)) {
    // Said accurately either way: a member whose dues are recorded comes back
    // as a member, and one whose are not does not. Saying "stays inactive" to
    // somebody who is paid up would be a lie the next screen contradicts.
    return membershipDuesAreCurrent(user)
      ? `Reactivate "${who}"? The profile becomes active again, and their Guild`
        + " membership is restored to Active - this year's dues are recorded."
      : `Reactivate "${who}"? The profile becomes active again. Their Guild`
        + ' membership stays inactive until the dues for this year are paid.';
  }

  const membership = getDisplayMembershipStatus(user);
  const membershipNote = membership === 'Active'
    ? ' Their Guild membership is Active and will be marked Archived as well.'
    : ' Their Guild membership will be marked Archived.';

  return `Archive "${who}"?${membershipNote} An archived profile keeps no admin`
    + ' authority, is left out of the member directory, and is skipped by the'
    + ' Annual Refresh.';
}

function canArchiveUser(user, canManageAdminUsers, currentUserProfile) {
  const isCurrentUser =
    user.id === currentUserProfile?.id || user.userId === currentUserProfile?.userId;

  return !isCurrentUser && user.role !== 'Super User' && (canManageAdminUsers || user.role === 'General User');
}

export default UserControlPanel;
