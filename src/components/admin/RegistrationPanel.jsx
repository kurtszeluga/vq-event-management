import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import AdminRegisterMemberPanel from './AdminRegisterMemberPanel.jsx';
import EventGoogleSheetCard from './EventGoogleSheetCard.jsx';
import ConfirmDialog from '../ConfirmDialog.jsx';
import ModalDialog from '../ModalDialog.jsx';
import {
  DEFAULT_PAYMENT_SETTINGS,
  subscribeToPaymentSettings
} from '../../services/configurationService.js';
import {
  subscribeToAdminEvents,
  subscribeToPublishedEvents
} from '../../services/eventService.js';
import {
  cancelRegistration,
  manuallyPromoteWaitlisted,
  passWaitlistOffer,
  subscribeToAllRegistrationPayments,
  subscribeToRegistrations,
  updateRegistrationPayment
} from '../../services/registrationService.js';
import { subscribeToRegistrationSheetSignupCounts } from '../../services/eventRegistrationSheet.js';
import { subscribeToUsers } from '../../services/userService.js';
import { formatDateOnly, formatEventDate, formatTimeRange } from '../../utils/eventFormat.js';
import { isEventFullForSeats } from '../../utils/registrationAvailability.js';
import { hasOutstandingWaitlistOffer, holdsSeat, isPaymentPending } from '../../utils/registrationEligibility.js';
import { getTotalPaidAmount } from '../../utils/registrationFinancials.js';
import { UNLISTED_EVENT_TYPES } from '../../data/eventOptions.js';
import { isMembershipEvent } from '../../../shared/membershipDues.js';
import { isServiceAccount } from '../../../shared/profileTags.js';
import {
  getRegistrationWindowState,
  isRegistrationWindowOpen,
  isWaitlistEnabled
} from '../../../shared/registrationWindow.js';
import {
  getMembershipPhoneTypeLabel,
  getMembershipRenewalTypeLabel,
  getMembershipVeteranLabel
} from '../../../shared/membershipQuestions.js';

const REGISTRATION_STATUS_FILTERS = ['All', 'Pending Payment', 'Registered', 'Waitlisted', 'Cancelled'];
const PAYMENT_STATUS_FILTERS = ['All', 'Pending', 'Paid', 'Refund Pending', 'Refunded', 'Failed', 'Waived', 'No Charge'];
const EVENT_STATUS_FILTERS = ['Active', 'Archived'];
const MANUAL_PAYMENT_METHOD_OPTIONS = ['Cash', 'Check'];
// Membership and Other come last, after the four real activities, because
// neither is one. Both still belong here: a type with no button of its own
// matched none of them, so picking any filter hid it and nothing selected it.
//
// Other is the catch-all - Business Listing, For Sale, Other, and any type
// added later before anyone maps it. It earns a button for the same reason
// Membership did, and for one more: without it the row's counts came to less
// than the list, with no way to tell which card was unaccounted for. Two
// archived events with one Programs (1) beside them reads as a miscount.
export const ACTIVITY_FILTERS = ['Programs', 'Workshops', 'Retreat', 'Challenges', 'Membership', 'Other'];
// All Years, not the current one.
//
// The guild's programme year runs into the next calendar year, so from about
// October onward nearly every live event is dated next year - and defaulting
// to this year hid them. Worse, it hid them silently: a membership event has
// no date and so matched every year, which was enough to suppress the "try
// All Years" empty-state hint. An admin opening Registrations in December saw
// one membership and concluded that was all there was.
//
// The year filter is a narrowing tool. Archiving already keeps history out of
// the Active list, so there is nothing for this default to protect against.
export const DEFAULT_YEAR_FILTER = '';

// null means unrestricted, and stays null rather than defaulting to
// ACTIVITY_FILTERS: the two are equivalent now that every type maps to a
// button, so the shorter one that cannot fall out of step with that list wins.
// An admin scoped to Programs still never sees an Other-type event - 'Other'
// is simply not in their allowed list.
function isActivityInScope(eventType, allowedActivityFilters) {
  return !allowedActivityFilters
    || allowedActivityFilters.includes(getActivityFilterValue(eventType));
}

function RegistrationPanel({
  allowedActivityFilters = null,
  canManageEvents = false,
  canManageWaitlist = false,
  canRegisterOthers = false,
  currentUserProfile,
  initialEventId = '',
  initialRegisterMemberOpen = false,
  initialRegisterSelf = false,
  isSuperUser = false,
  onReturnToSource
}) {
  const visibleActivityFilters = allowedActivityFilters
    ? ACTIVITY_FILTERS.filter((filter) => allowedActivityFilters.includes(filter))
    : ACTIVITY_FILTERS;
  // Kept apart from the panel-wide `error`, which renders at the top of the
  // card: a refusal to save the payment edit belongs beside the button that
  // was pressed, not above a form the admin has scrolled past.
  const [paymentEditError, setPaymentEditError] = useState('');
  // Which event's Google Sheet card is open, if any.
  const [sheetCardEventId, setSheetCardEventId] = useState('');
  const [activityFilter, setActivityFilter] = useState('');
  const [eventStatusFilter, setEventStatusFilter] = useState('Active');
  const [registerMemberOpen, setRegisterMemberOpen] = useState(false);
  // Whether this modal was opened by the Events/Activities shortcut rather
  // than from inside this module. It decides where Close goes: an admin who
  // arrived by the shortcut never intended to browse Registrations, so
  // closing should put them back on the card list they clicked from - the way
  // the member-facing page's own Back control does. An admin already working
  // in this module stays where they were.
  const [registerMemberFromShortcut, setRegisterMemberFromShortcut] = useState(false);
  // Whether the open modal is registering the admin themselves rather than
  // someone they searched for.
  const [registerSelfMode, setRegisterSelfMode] = useState(false);
  const [error, setError] = useState('');
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [payments, setPayments] = useState([]);
  const [paymentSettings, setPaymentSettings] = useState(DEFAULT_PAYMENT_SETTINGS);
  const [registrations, setRegistrations] = useState([]);
  const [sheetSignupsByEventId, setSheetSignupsByEventId] = useState({});
  const [registrationSortConfig, setRegistrationSortConfig] = useState({
    direction: 'desc',
    key: 'registeredDate'
  });
  const [savingRegistrationId, setSavingRegistrationId] = useState('');
  const [promotingRegistrationId, setPromotingRegistrationId] = useState('');
  const [passingRegistration, setPassingRegistration] = useState(null);
  const [passingBusy, setPassingBusy] = useState(false);
  const [passError, setPassError] = useState('');
  const [expandedRegistrationId, setExpandedRegistrationId] = useState('');
  const [selectedEventId, setSelectedEventId] = useState('');
  const [selectedRegistrationId, setSelectedRegistrationId] = useState('');
  const [selectedPaymentAmount, setSelectedPaymentAmount] = useState('');
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState('');
  const [selectedPaymentNote, setSelectedPaymentNote] = useState('');
  const [selectedPaymentStatus, setSelectedPaymentStatus] = useState('Pending');
  const [successMessage, setSuccessMessage] = useState('');
  const [refundConfirmation, setRefundConfirmation] = useState(null);
  const [cancelConfirmationOpen, setCancelConfirmationOpen] = useState(false);
  const [users, setUsers] = useState([]);
  const [yearFilter, setYearFilter] = useState(DEFAULT_YEAR_FILTER);

  useEffect(() => {
    let pendingLoads = 5;
    const markLoaded = () => {
      pendingLoads -= 1;

      if (pendingLoads <= 0) {
        setLoading(false);
      }
    };
    const handleError = (snapshotError) => {
      setError(snapshotError.message);
      setLoading(false);
    };
    const unsubscribeEvents = (
      canManageEvents ? subscribeToAdminEvents : subscribeToPublishedEvents
    )(
      (snapshot) => {
        // Scoped here rather than at each of the dozen places that read it,
        // so the type buttons, the status counts and every list below follow
        // from one filter instead of each remembering to apply it.
        setEvents(
          snapshot.docs
            .map((eventDoc) => ({ id: eventDoc.id, ...eventDoc.data() }))
            .filter((event) => isActivityInScope(event.eventType, allowedActivityFilters))
        );
        markLoaded();
      },
      handleError
    );
    const unsubscribeRegistrations = subscribeToRegistrations(
      (snapshot) => {
        setRegistrations(
          snapshot.docs
            .map((registrationDoc) => ({ id: registrationDoc.id, ...registrationDoc.data() }))
            // A registration carries its own eventType, which is what the rest
            // of this panel falls back to when the event is not loaded.
            .filter((registration) => isActivityInScope(
              registration.eventType,
              allowedActivityFilters
            ))
        );
        markLoaded();
      },
      handleError
    );
    const unsubscribePayments = subscribeToAllRegistrationPayments(
      (snapshot) => {
        setPayments(snapshot.docs.map((paymentDoc) => ({
          id: paymentDoc.id,
          ...paymentDoc.data()
        })));
        markLoaded();
      },
      handleError
    );
    // Anyone can register for an event regardless of their own site role, so
    // ideally this lookup would never exclude Admin/Super User profiles - an
    // admin's own registration otherwise shows "Unknown" membership instead
    // of their real status. But firestore.rules only lets a plain Admin read
    // users docs where role == 'General User' (see UserControlPanel's
    // identical canManageAdminUsers gating) - only a Super User can safely
    // fetch the unfiltered collection. Without this gate, a plain Admin's
    // query for every user regardless of role gets refused outright with
    // "Missing or insufficient permissions", taking down the whole panel.
    const unsubscribeUsers = subscribeToUsers(
      (snapshot) => {
        setUsers(snapshot.docs.map((userDoc) => ({ id: userDoc.id, ...userDoc.data() })));
        markLoaded();
      },
      handleError,
      { includeAdminProfiles: isSuperUser }
    );
    const unsubscribePaymentSettings = subscribeToPaymentSettings(
      (settings) => {
        setPaymentSettings(settings);
        markLoaded();
      },
      handleError
    );
    // Deliberately NOT handleError, and deliberately not counted in
    // pendingLoads: every other read here is something the panel is for,
    // while this one only adds the door signups to the seat counts. A panel
    // that will not load is a far bigger problem than a capacity figure that
    // is short, so a failure here leaves the counts as they were.
    const unsubscribeSheetSignups = subscribeToRegistrationSheetSignupCounts(
      setSheetSignupsByEventId,
      (snapshotError) => {
        console.error('Could not read the hand-entered sheet signup counts', snapshotError);
      }
    );

    return () => {
      unsubscribeEvents();
      unsubscribePaymentSettings();
      unsubscribePayments();
      unsubscribeRegistrations();
      unsubscribeSheetSignups();
      unsubscribeUsers();
    };
  }, [canManageEvents, isSuperUser]);

  // Arrives from an Events/Activities card's "Review/Edit Registrations" or
  // "Register A Member" shortcut (AdminDashboardPage.jsx) - reproduces the
  // same combined select+open behavior as this panel's own "Register A
  // Member" button below (handleSelectEvent + setRegisterMemberOpen
  // together), just triggered externally instead of by a click here.
  useEffect(() => {
    if (!initialEventId) {
      return;
    }

    setSelectedEventId(initialEventId);
    setExpandedRegistrationId('');

    // A deep link names ONE event, so none of this list's filters may be left
    // in a state that hides it. The year defaults to the current one, and
    // groupedRegistrations only builds a group for an event that survives the
    // filters - so arriving here for an event from an earlier year left
    // selectedEventGroup null. The drilled-in view then showed nothing, and
    // (when the shortcut also asked for it) the Register A Member panel opened
    // with no event behind it, which crashed on submit at `event.id`.
    //
    // Only cleared when an event is actually named; a plain visit to this
    // panel keeps the current-year default it has always had.
    setActivityFilter('');
    setYearFilter('');

    if (initialRegisterMemberOpen) {
      setSuccessMessage('');
      setRegisterMemberOpen(true);
      setRegisterMemberFromShortcut(true);
      setRegisterSelfMode(Boolean(initialRegisterSelf));
    }
  }, [initialEventId, initialRegisterMemberOpen, initialRegisterSelf]);

  // Register Myself hands the panel the admin's own profile rather than
  // relying on the member search, which only lists admin profiles for a Super
  // User - a plain admin could not find themselves there at all. Set both by
  // the Events/Activities shortcut and by this module's own Register Myself
  // buttons, so the two behave identically.
  // A service account is a role mailbox rather than a person: it records other
  // people's walk-in signups and never attends one, so it gets Register A
  // Member without Register Myself. The server refuses to register it either
  // way - see validateRegistrationEligibility in api/create-registration.js -
  // so this is about not offering a control that ends in a refusal.
  const canRegisterSelf = !isServiceAccount(currentUserProfile);
  const registerSelfProfile = registerSelfMode && canRegisterSelf ? currentUserProfile : null;

  const eventMap = useMemo(
    () => new Map(events.map((event) => [event.id, event])),
    [events]
  );
  const userMap = useMemo(() => {
    const byEmail = new Map();
    const byId = new Map();

    users.forEach((user) => {
      if (user.userId || user.id) {
        byId.set(user.userId || user.id, user);
      }

      if (user.email) {
        byEmail.set(normalizeEmail(user.email), user);
      }
    });

    return { byEmail, byId };
  }, [users]);
  // One entry per event that has at least one registration record, whatever
  // that record's status. This card lists registrations, so an event nobody
  // has signed up for has nothing to show here: it used to get a card anyway,
  // with every pill reading zero, and those empty cards buried the events that
  // did have registrations. An event whose only registrations are cancelled
  // still belongs - the registration happened, and a refund may still be owed.
  //
  // The event document may be gone (deleted outright rather than archived), so
  // each entry carries the type and date the filters read, taken from the event
  // when it exists and from the registration's own copy of them when it does
  // not. Every filter, every filter-button count and the card list itself now
  // work from this one list, which is what stopped the counts and the cards
  // from disagreeing: they used to apply the filters in two different places,
  // with two different date rules.
  const registrationScopes = useMemo(() => {
    const groups = new Map();

    registrations.filter(Boolean).forEach((registration) => {
      if (!registration.eventId) {
        return;
      }

      const existing = groups.get(registration.eventId) || [];

      existing.push(registration);
      groups.set(registration.eventId, existing);
    });

    return [...groups.entries()].map(([eventId, eventRegistrations]) => {
      const event = eventMap.get(eventId) || null;
      const snapshot = eventRegistrations[0] || {};

      return {
        event,
        eventDate: event?.date || snapshot.eventDate || '',
        eventId,
        eventType: event?.eventType || snapshot.eventType || '',
        registrations: eventRegistrations,
        snapshot
      };
    });
  }, [eventMap, registrations]);
  // The counts read top-down, the way the rows are stacked: the status row is
  // the scope, the activity row narrows inside the status you are on, and the
  // year applies to both.
  //
  // So Active/Archived deliberately ignore the activity row. Counting them
  // with it applied was consistent in its own way - every button reported
  // exactly what pressing it would show - but it meant the TOP row moved when
  // you touched the row beneath it: picking Membership turned Archived (2)
  // into Archived (0), which reads as the filters miscounting.
  const eventStatusCounts = useMemo(() => {
    const counts = Object.fromEntries(EVENT_STATUS_FILTERS.map((filter) => [filter, 0]));

    registrationScopes.forEach((scope) => {
      if (!matchesScopeYear(scope, yearFilter)) {
        return;
      }

      EVENT_STATUS_FILTERS.forEach((filter) => {
        if (matchesScopeEventStatus(scope, filter)) {
          counts[filter] += 1;
        }
      });
    });

    return counts;
  }, [registrationScopes, yearFilter]);
  // Held per status rather than for the selected one alone, so changing the
  // status can tell whether the activity already chosen still has anything
  // under it - without that, switching to Archived left Membership selected
  // and reading (0) above an empty list, and nothing said why.
  const activityCountsByStatus = useMemo(() => {
    const byStatus = Object.fromEntries(EVENT_STATUS_FILTERS.map((status) => [
      status,
      Object.fromEntries(ACTIVITY_FILTERS.map((filter) => [filter, 0]))
    ]));

    registrationScopes.forEach((scope) => {
      if (!matchesScopeYear(scope, yearFilter)) {
        return;
      }

      const filterValue = getActivityFilterValue(scope.eventType);

      EVENT_STATUS_FILTERS.forEach((status) => {
        // The `in` check is the guard for a mapping added without a button to
        // put it under; getActivityFilterValue itself always names one.
        if (matchesScopeEventStatus(scope, status) && filterValue in byStatus[status]) {
          byStatus[status][filterValue] += 1;
        }
      });
    });

    return byStatus;
  }, [registrationScopes, yearFilter]);
  const activityCounts = activityCountsByStatus[eventStatusFilter]
    || Object.fromEntries(ACTIVITY_FILTERS.map((filter) => [filter, 0]));
  // An activity with nothing under the current status is not applied, however
  // it got selected - a live Firestore update can empty one out from under the
  // admin. Derived rather than written back to state, so the button it belongs
  // to deselects and disables in the same render that empties it, and the list
  // can never show nothing while a filter sits selected above it reading (0).
  const effectiveActivityFilter = activityFilter && activityCounts[activityFilter]
    ? activityFilter
    : '';
  const groupedRegistrations = useMemo(
    () => registrationScopes
      .filter((scope) => matchesScopeFilters(scope, {
        activityFilter: effectiveActivityFilter,
        eventStatusFilter,
        yearFilter
      }))
      .map((scope) => buildRegistrationGroup(scope, sheetSignupsByEventId[scope.eventId]))
      .sort(compareRegistrationGroups),
    [
      effectiveActivityFilter,
      eventStatusFilter,
      registrationScopes,
      sheetSignupsByEventId,
      yearFilter
    ]
  );
  const yearOptions = useMemo(() => {
    const years = new Set();

    registrationScopes.forEach((scope) => {
      const year = getScopeYear(scope);

      if (year) {
        years.add(year);
      }
    });

    // Keeps whatever year is selected on the list even when nothing is
    // registered in it, so the control never displays a value it does not
    // offer.
    if (yearFilter) {
      years.add(yearFilter);
    }

    return [...years].sort((first, second) => Number(second) - Number(first));
  }, [registrationScopes, yearFilter]);
  const selectedRegistration = useMemo(
    () => registrations.find((registration) => registration.id === selectedRegistrationId) || null,
    [registrations, selectedRegistrationId]
  );
  // A deep link, or the Events/Activities shortcut, can name an event with no
  // registrations yet - exactly the event the card list now leaves out. The
  // drilled-in view still has to open for it, because Register A Member lives
  // there and a first registration has to come from somewhere. Built straight
  // from the event document in that case, with no registrations in it.
  const selectedEventGroup = useMemo(() => {
    if (!selectedEventId) {
      return null;
    }

    const grouped = groupedRegistrations.find((group) => group.eventId === selectedEventId);

    if (grouped) {
      return grouped;
    }

    const event = eventMap.get(selectedEventId);

    return event
      ? buildRegistrationGroup({
        event,
        eventId: selectedEventId,
        registrations: [],
        snapshot: {}
      }, sheetSignupsByEventId[selectedEventId])
      : null;
  }, [eventMap, groupedRegistrations, selectedEventId, sheetSignupsByEventId]);
  const selectedDisplayRegistrations = useMemo(
    () => sortRegistrationsForDisplay(
      combineRegistrationsByRegistrant(selectedEventGroup?.registrations || []),
      registrationSortConfig,
      userMap
    ),
    [registrationSortConfig, selectedEventGroup, userMap]
  );
  // Rank is always by registrationDate ascending (first come, first offered)
  // regardless of the table's own sort column, computed from the event
  // group's full registration list rather than the display-sorted one.
  const waitlistRankById = useMemo(() => {
    const waitlisted = (selectedEventGroup?.registrations || [])
      .filter((registration) => registration.status === 'Waitlisted')
      .slice()
      .sort((first, second) => getTimestampValue(first.registrationDate) - getTimestampValue(second.registrationDate));
    const ranks = new Map();

    waitlisted.forEach((registration, index) => {
      ranks.set(registration.id, index + 1);
    });

    return ranks;
  }, [selectedEventGroup]);
  // A full event is detected before the admin ever picks a member, rather than
  // by a submit-time refusal. This used to add up the group's registered and
  // pendingPayment tallies, which overlap by design, so an event with cash or
  // cheques outstanding could read as full while seats remained.
  const selectedEventFull = useMemo(
    () => Boolean(selectedEventGroup?.event)
      && isEventFullForSeats(selectedEventGroup.event, selectedEventGroup.seatsTaken),
    [selectedEventGroup]
  );
  const selectedRegistrationEvent = selectedRegistration
    ? eventMap.get(selectedRegistration.eventId)
    : null;
  const selectedDerivedRegistrationStatus = getRegistrationStatusForPayment(
    selectedRegistration,
    selectedPaymentStatus
  );
  const selectedPaymentHistory = useMemo(
    () => getPaymentHistoryForRegistration(selectedRegistration, payments),
    [payments, selectedRegistration]
  );
  const appInitiatedSquareRefund = shouldInitiateSquareRefund(
    selectedRegistration,
    selectedPaymentStatus,
    paymentSettings
  );
  const paymentEditState = getPaymentEditState(selectedRegistration, selectedPaymentStatus);
  const paymentMethodOptions = getPaymentMethodOptions(selectedRegistration, selectedPaymentStatus);
  const paymentStatusOptions = getPaymentStatusOptions(selectedRegistration);
  const canCancelFreeRegistration = canCancelRegistrationWithoutRefund(selectedRegistration);

  function handleResetFilters() {
    setActivityFilter('');
    setEventStatusFilter('Active');
    setSelectedEventId('');
    setExpandedRegistrationId('');
    setYearFilter(DEFAULT_YEAR_FILTER);
  }

  function handleEventStatusFilter(nextFilter) {
    setEventStatusFilter(nextFilter);
    setSelectedEventId('');
    setExpandedRegistrationId('');

    // Cleared for real, not just ignored for this render: left in place it
    // would spring back the moment the admin returned to the status it does
    // have matches under, which reads as the filter re-selecting itself.
    if (activityFilter && !activityCountsByStatus[nextFilter]?.[activityFilter]) {
      setActivityFilter('');
    }
  }

  function handleActivityFilter(nextFilter) {
    setActivityFilter((currentFilter) => (currentFilter === nextFilter ? '' : nextFilter));
    setSelectedEventId('');
    setExpandedRegistrationId('');
  }

  function handleYearFilter(nextYear) {
    setYearFilter(nextYear);
    setSelectedEventId('');
    setExpandedRegistrationId('');
  }

  function handleSelectEvent(eventId) {
    setSelectedEventId(eventId);
    setExpandedRegistrationId('');
  }

  // Still viewing the event the Events/Activities shortcut jumped to (no
  // filter change or manual reselection since) - "Return" should go back to
  // that card list instead of this module's own event picker, since the
  // admin never intended to browse the Registrations module itself.
  function handleBackToEvents() {
    if (initialEventId && selectedEventId === initialEventId && onReturnToSource) {
      onReturnToSource();
      return;
    }

    setSelectedEventId('');
    setExpandedRegistrationId('');
  }

  function handleRegistrationSort(sortKey) {
    setRegistrationSortConfig((currentConfig) => ({
      direction: currentConfig.key === sortKey && currentConfig.direction === 'asc' ? 'desc' : 'asc',
      key: sortKey
    }));
  }

  function handleToggleDetails(registrationId) {
    setExpandedRegistrationId((currentId) => (currentId === registrationId ? '' : registrationId));
  }

  function handleOpenEdit(registration) {
    setError('');
    setSuccessMessage('');
    setSelectedRegistrationId(registration.id);
    setSelectedPaymentAmount(String(registration.amountPaid ?? ''));
    setSelectedPaymentMethod(normalizePaymentMethod(registration.paymentMethod));
    setSelectedPaymentNote(registration.paymentNote || '');
    setPaymentEditError('');
    setSelectedPaymentStatus(registration.paymentStatus || 'Pending');
  }

  function handlePaymentStatusChange(nextStatus) {
    setSelectedPaymentStatus(nextStatus);
    setPaymentEditError('');

    if (nextStatus === 'Pending') {
      setSelectedPaymentMethod('');
      setSelectedPaymentAmount('0');
      return;
    }

    if (nextStatus === 'Waived') {
      setSelectedPaymentMethod('Comped');
      setSelectedPaymentAmount('0');
      return;
    }

    if (nextStatus === 'No Charge') {
      setSelectedPaymentMethod('');
      setSelectedPaymentAmount('0');
      return;
    }

    if (nextStatus === 'Refunded') {
      setSelectedPaymentMethod(normalizePaymentMethod(selectedRegistration?.paymentMethod));
      setSelectedPaymentAmount(String(selectedRegistration?.amountPaid ?? 0));
      // Emptied so the requirement is visible. The box opens holding whatever
      // note the registration already carries - for an online payment that is
      // "Paid online through Square." - which is why a non-empty check never
      // stopped anybody. Nothing is lost: the Paid branch of
      // normalizePaymentEdit ignores this field and keeps the stored note.
      setSelectedPaymentNote('');
      return;
    }

    if (nextStatus === 'Paid') {
      if (isOnlinePayment(selectedRegistration)) {
        setSelectedPaymentMethod('Online');
      } else if (!MANUAL_PAYMENT_METHOD_OPTIONS.includes(selectedPaymentMethod)) {
        setSelectedPaymentMethod('Cash');
      }

      if (!Number(selectedPaymentAmount || 0)) {
        setSelectedPaymentAmount(String(getAmountDue(selectedRegistration || {})));
      }
    }
  }

  function handleCloseDetails() {
    if (savingRegistrationId) {
      return;
    }

    setSelectedRegistrationId('');
    setSelectedPaymentAmount('');
    setSelectedPaymentMethod('');
    setSelectedPaymentNote('');
    setSelectedPaymentStatus('Pending');
  }

  async function saveRegistrationChanges(registration, nextPayment, { appInitiatedSquareRefund: processSquareRefund }) {
    setSavingRegistrationId(registration.id);

    try {
      const result = await updateRegistrationPayment(
        registration.id,
        nextPayment,
        currentUserProfile
      );

      // On a membership refund the server says what happened to the member's
      // membership - often "stays Active", for a reason the admin cannot see.
      setSuccessMessage([
        processSquareRefund
          ? 'Square refund submitted. The registration was cancelled and the seat was returned.'
          : 'Registration changes saved.',
        result?.membershipRefundMessage || ''
      ].filter(Boolean).join(' '));
      setSelectedRegistrationId('');
      setSelectedPaymentAmount('');
      setSelectedPaymentMethod('');
      setSelectedPaymentNote('');
      setSelectedPaymentStatus('Pending');
    } catch (saveError) {
      setError(saveError.message || 'Registration changes could not be saved.');
    } finally {
      setSavingRegistrationId('');
    }
  }

  async function handleSaveChanges() {
    if (!selectedRegistration) {
      return;
    }

    const nextPayment = normalizePaymentEdit(selectedRegistration, {
      amountPaid: selectedPaymentAmount,
      paymentMethod: selectedPaymentMethod,
      paymentNote: selectedPaymentNote.trim(),
      paymentStatus: selectedPaymentStatus
    });

    if (nextPayment.error) {
      setPaymentEditError(nextPayment.error);
      setSuccessMessage('');
      return;
    }

    setPaymentEditError('');

    const paymentChanged = hasPaymentChanged(selectedRegistration, nextPayment.payment);

    if (!paymentChanged) {
      return;
    }

    setError('');
    setSuccessMessage('');

    if (appInitiatedSquareRefund) {
      setRefundConfirmation({
        payment: nextPayment.payment,
        registrationId: selectedRegistration.id
      });
      return;
    }

    await saveRegistrationChanges(selectedRegistration, nextPayment.payment, {
      appInitiatedSquareRefund: false
    });
  }

  async function handleCancelFreeRegistration() {
    if (!selectedRegistration || !canCancelRegistrationWithoutRefund(selectedRegistration)) {
      return;
    }
    setCancelConfirmationOpen(true);
  }

  async function handleConfirmCancelFreeRegistration() {
    if (!selectedRegistration || !canCancelRegistrationWithoutRefund(selectedRegistration)) {
      return;
    }

    setError('');
    setSuccessMessage('');
    setSavingRegistrationId(selectedRegistration.id);

    try {
      await cancelRegistration(selectedRegistration.id, {
        cancelNote: selectedPaymentNote.trim()
      });
      setSuccessMessage('Registration cancelled and the seat was returned.');
      setSelectedRegistrationId('');
      setSelectedPaymentAmount('');
      setSelectedPaymentMethod('');
      setSelectedPaymentNote('');
      setSelectedPaymentStatus('Pending');
    } catch (cancelError) {
      setError(cancelError.message || 'Registration could not be cancelled.');
    } finally {
      setSavingRegistrationId('');
      setCancelConfirmationOpen(false);
    }
  }

  // Bypasses the offer/email/payment flow entirely - an admin vouching for
  // someone registers them outright. Any payment still owed is collected
  // afterward through the same payment-status edit every other registration
  // already uses, not a separate flow here.
  async function handleConfirmPassWaitlistOffer() {
    if (!passingRegistration) {
      return;
    }

    setPassError('');
    setPassingBusy(true);

    try {
      await passWaitlistOffer(passingRegistration.id);
      setSuccessMessage(
        `${passingRegistration.name || 'Registrant'}'s offer was passed to the next person on the waitlist.`
      );
      setPassingRegistration(null);
    } catch (error) {
      setPassError(error.message || 'This offer could not be passed on.');
    } finally {
      setPassingBusy(false);
    }
  }

  async function handlePromoteWaitlisted(registration) {
    setError('');
    setSuccessMessage('');
    setPromotingRegistrationId(registration.id);

    try {
      await manuallyPromoteWaitlisted(registration.id);
      setSuccessMessage(`${registration.name || 'Registrant'} was promoted off the waitlist.`);
    } catch (promoteError) {
      setError(promoteError.message || 'Registration could not be promoted.');
    } finally {
      setPromotingRegistrationId('');
    }
  }

  if (loading) {
    return (
      <section className="admin-list-panel">
        <div className="empty-state">
          <h2>Loading Registrations</h2>
          <p>Retrieving registration records from Firestore.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="admin-list-panel" id="registrations-card">
      <div className="form-section-header form-section-header-stacked">
        <div className="form-section-header-top">
          <h2>Registrations</h2>
          <span>
            {selectedEventGroup
              ? `${selectedDisplayRegistrations.length} registrants shown`
              : `${groupedRegistrations.length} event${groupedRegistrations.length === 1 ? '' : 's'} with registrations`}
          </span>
        </div>
      </div>
      <div className="registration-activity-filters" aria-label="Registration event status filters">
        {EVENT_STATUS_FILTERS.map((filter) => (
          <button
            className={`status-filter-button${eventStatusFilter === filter ? ' active' : ''}${filter === 'Archived' && eventStatusFilter === filter ? ' archive-active' : ''}`}
            key={filter}
            type="button"
            onClick={() => handleEventStatusFilter(filter)}
          >
            {filter} ({eventStatusCounts[filter] || 0})
          </button>
        ))}
      </div>
      {/* Hidden entirely when there is only one kind of activity in scope:
          a single button that filters to everything already on screen is a
          control with nothing to do. */}
      {visibleActivityFilters.length > 1 ? (
      <div className="registration-activity-filters" aria-label="Registration activity filters">
        {visibleActivityFilters.map((filter) => (
          <button
            className={`status-filter-button${effectiveActivityFilter === filter ? ' active' : ''}`}
            disabled={!activityCounts[filter]}
            key={filter}
            title={activityCounts[filter]
              ? undefined
              : `No ${filter} registrations under the current filters`}
            type="button"
            onClick={() => handleActivityFilter(filter)}
          >
            {filter} ({activityCounts[filter] || 0})
          </button>
        ))}
      </div>
      ) : null}
      <div className="registration-date-filters" aria-label="Registration year filter">
        <label className="registration-year-filter">
          <span>Year</span>
          <select value={yearFilter} onChange={(event) => handleYearFilter(event.target.value)}>
            <option value="">All Years</option>
            {yearOptions.map((year) => (
              <option key={year} value={year}>
                {year}
              </option>
            ))}
          </select>
        </label>
        <button
          className="button-link button-reset secondary-action compact-action registration-reset-button"
          type="button"
          onClick={handleResetFilters}
        >
          Reset Filters
        </button>
      </div>
      {error ? <p className="form-error">{error}</p> : null}
      {successMessage ? <p className="form-success">{successMessage}</p> : null}
      {!groupedRegistrations.length ? (
        <div className="empty-state compact-empty-state">
          <h2>No registrations match these filters</h2>
          <p>
            This list only shows events that someone has registered for. Try
            All Years, select another year, or use Reset Filters.
          </p>
        </div>
      ) : null}
      <div className="registration-admin-list">
        {groupedRegistrations.length && !selectedEventGroup ? (
          groupedRegistrations.map((group) => {
            const eventTitle = getEventDisplayTitle(group.event, group.eventId, group.snapshot);
            const registrationStatusPill = getRegistrationStatusPill(group.event);

            return (
              <article className="registration-event-card" key={group.eventId}>
                <div className="registration-event-stats">
                  <span className={registrationStatusPill.className}>
                    {registrationStatusPill.label}
                  </span>
                  {/* Seats held, the same figure that decides whether the
                      event is full and whether the waitlist opens (holdsSeat
                      over the raw records). It used to read the combined
                      Registered tally, which counts something else: a card
                      could say seats were open on an event that was refusing
                      registrations as full. */}
                  <span className={getStatPillClass(getCapacitySummaryCount(group.event, group.seatsTaken))}>
                    {getCapacitySummary(group.event, group.seatsTaken, group.sheetSignups)}
                  </span>
                  <span className={getStatPillClass(group.counts.registered)}>
                    {group.counts.registered} Registered
                  </span>
                  <span className={getStatPillClass(group.counts.pendingPayment)}>
                    {group.counts.pendingPayment} Pending Payment
                  </span>
                  <span className={getStatPillClass(group.counts.waitlisted)}>
                    {group.counts.waitlisted} Waitlisted
                  </span>
                  <span className={getStatPillClass(group.counts.cancelled)}>
                    {group.counts.cancelled} Cancelled
                  </span>
                  {group.event?.isPaid ? (
                    <span className={getStatPillClass(group.totalPaid)}>
                      {formatCurrencyValue(group.totalPaid)} Total Paid
                    </span>
                  ) : null}
                </div>
                <div className="registration-event-card-main">
                  <div className="card-kicker">
                    <span>{group.event?.eventType || group.snapshot.eventType || 'Event / Activity'}</span>
                    <strong>
                      {group.displayRegistrationCount} registrant{group.displayRegistrationCount === 1 ? '' : 's'}
                      {group.rawRegistrationCount !== group.displayRegistrationCount
                        ? ` (${group.rawRegistrationCount} records)`
                        : ''}
                    </strong>
                  </div>
                  <h3>{eventTitle}</h3>
                  <EventInfoPills
                    event={group.event}
                    registrationSnapshot={group.snapshot}
                    registeredCount={group.seatsTaken}
                    sheetSignups={group.sheetSignups}
                    showCapacity={false}
                  />
                </div>
                <div className="registration-event-card-actions">
                  <button
                    className="button-link button-reset compact-action registration-event-edit-button"
                    type="button"
                    onClick={() => handleSelectEvent(group.eventId)}
                  >
                    View/Edit Registrations
                  </button>
                  {/* Register A Member is offered on an unlisted signup too;
                      only Register Myself is not. Same rule as the event card
                      in EventList - one control, not two - and the Membership
                      card needs it, because a member paying their dues by
                      cheque has to be recordable somewhere. */}
                  {canRegisterOthers && group.event ? (
                    <button
                      className="button-link button-reset secondary-action compact-action"
                      type="button"
                      onClick={() => {
                        handleSelectEvent(group.eventId);
                        setSuccessMessage('');
                        setRegisterMemberOpen(true);
                        setRegisterMemberFromShortcut(false);
                        setRegisterSelfMode(false);
                      }}
                    >
                      {isWaitlistOnlyEvent(group) ? 'Waitlist A Member' : 'Register A Member'}
                    </button>
                  ) : null}
                  {canRegisterOthers && canRegisterSelf && group.event && !isUnlistedSignup(group) ? (
                    <button
                      className="button-link button-reset secondary-action compact-action"
                      type="button"
                      onClick={() => {
                        handleSelectEvent(group.eventId);
                        setSuccessMessage('');
                        setRegisterMemberOpen(true);
                        setRegisterMemberFromShortcut(false);
                        setRegisterSelfMode(true);
                      }}
                    >
                      {isWaitlistOnlyEvent(group) ? 'Join Waitlist' : 'Register Myself'}
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })
        ) : null}
        {selectedEventGroup ? [selectedEventGroup].map((group) => {
          const eventTitle = getEventDisplayTitle(group.event, group.eventId, group.snapshot);

          return (
            <article className="registration-admin-card" key={group.eventId}>
              <div className="registration-admin-card-header">
                <div>
                  <div className="card-kicker">
                    <span>{group.event?.eventType || group.snapshot.eventType || 'Event / Activity'}</span>
                    <strong>
                      {group.displayRegistrationCount} registrant{group.displayRegistrationCount === 1 ? '' : 's'}
                      {group.rawRegistrationCount !== group.displayRegistrationCount
                        ? ` (${group.rawRegistrationCount} records)`
                        : ''}
                    </strong>
                  </div>
                  <h3>{eventTitle}</h3>
                  <EventInfoPills
                    event={group.event}
                    registrationSnapshot={group.snapshot}
                    registeredCount={group.seatsTaken}
                    sheetSignups={group.sheetSignups}
                  />
                </div>
              </div>
              <div className="user-table-wrap">
                {selectedDisplayRegistrations.length ? (
                  <table className="user-table registration-table">
                    <thead>
                      <tr>
                        <SortableHeader
                          label="Registrant"
                          sortKey="registrant"
                          sortConfig={registrationSortConfig}
                          onSort={handleRegistrationSort}
                        />
                        <SortableHeader
                          label="Registered"
                          sortKey="registeredDate"
                          sortConfig={registrationSortConfig}
                          onSort={handleRegistrationSort}
                        />
                        <SortableHeader
                          label="Membership"
                          sortKey="membership"
                          sortConfig={registrationSortConfig}
                          onSort={handleRegistrationSort}
                        />
                        <SortableHeader
                          label="Registration Status"
                          sortKey="status"
                          sortConfig={registrationSortConfig}
                          onSort={handleRegistrationSort}
                        />
                        <SortableHeader
                          label="Payment"
                          sortKey="payment"
                          sortConfig={registrationSortConfig}
                          onSort={handleRegistrationSort}
                        />
                        <SortableHeader
                          label="Profile"
                          sortKey="profile"
                          sortConfig={registrationSortConfig}
                          onSort={handleRegistrationSort}
                        />
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedDisplayRegistrations.map((registration) => {
                      const user =
                        userMap.byId.get(registration.userId)
                        || userMap.byEmail.get(normalizeEmail(registration.email));
                      const isExpanded = expandedRegistrationId === registration.id;

                      return (
                        <Fragment key={registration.id}>
                          <tr>
                            <td data-label="Registrant">
                              <strong>{registration.name || 'Registrant'}</strong>
                              <span>{registration.email || 'No email'}</span>
                              {/* A guest registration says so in the first
                                  column, not only in Profile.
                                  
                                  Profile is the last column before Actions,
                                  which is pinned sticky-right - so Profile is
                                  structurally the first thing to slide out of
                                  sight when the table outgrows its card, which
                                  it does at ordinary laptop widths. On
                                  2026-12-05 that cost a long detour: one email
                                  had two rows, a matched one still Registered
                                  and a guest one already refunded, and the
                                  only column distinguishing them was the one
                                  off the edge of the screen. The names differ
                                  too - a matched row shows the profile's name,
                                  a guest row its own - so they read as two
                                  different people until you scroll.
                                  
                                  Only the guest case is marked: matched is the
                                  norm and a badge on every row would say
                                  nothing. */}
                              {registration.userId ? null : (
                                <span className="registrant-guest-flag">Guest / no profile</span>
                              )}
                              {registration.combinedCount > 1 ? (
                                <span>{registration.combinedCount} registration records combined</span>
                              ) : null}
                            </td>
                            <td data-label="Registered">{formatDateTime(registration.registrationDate)}</td>
                            <td data-label="Membership">{user?.membershipStatus || 'Unknown'}</td>
                            <td data-label="Registration Status">
                              {registration.status === 'Waitlisted'
                                ? getWaitlistStatusText(registration, waitlistRankById.get(registration.id))
                                : (registration.status || 'Registered')}
                            </td>
                            <td data-label="Payment">{formatPaymentSummary(registration)}</td>
                            {/* Short forms so the column is as wide as its
                                header and no wider - the full wording is a
                                row away in the expanded detail below. */}
                            <td data-label="Profile">
                              {registration.userId ? 'Matched' : 'Guest'}
                            </td>
                            <td data-label="Actions">
                              <div className="card-actions">
                                <button
                                  className="button-link button-reset secondary-action compact-action"
                                  type="button"
                                  onClick={() => handleToggleDetails(registration.id)}
                                >
                                  {isExpanded ? 'Hide Details' : 'Details'}
                                </button>
                                <button
                                  className="button-link button-reset secondary-action compact-action"
                                  type="button"
                                  onClick={() => handleOpenEdit(registration)}
                                >
                                  Edit
                                </button>
                                {canManageWaitlist && registration.status === 'Waitlisted' ? (
                                  <button
                                    className="button-link button-reset secondary-action compact-action"
                                    disabled={promotingRegistrationId === registration.id}
                                    type="button"
                                    onClick={() => handlePromoteWaitlisted(registration)}
                                  >
                                    {promotingRegistrationId === registration.id ? 'Promoting...' : 'Promote'}
                                  </button>
                                ) : null}
                                {/* Only while an offer is actually outstanding:
                                    with none there is no seat to pass on, and
                                    the control would just drop someone off the
                                    waitlist for nothing. */}
                                {canManageWaitlist && hasOutstandingWaitlistOffer(registration) ? (
                                  <button
                                    className="button-link button-reset secondary-action compact-action"
                                    type="button"
                                    onClick={() => {
                                      setPassError('');
                                      setPassingRegistration(registration);
                                    }}
                                  >
                                    Pass To Next
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                          {isExpanded ? (
                            <tr className="registration-detail-row">
                              <td colSpan="7">
                                <div className="registration-inline-details">
                                  <strong className="registration-detail-name">
                                    {registration.name || 'Registrant'}
                                  </strong>
                                  <dl className="registration-detail-grid">
                                    <DetailItem label="Email" value={registration.email || 'No email'} />
                                    <DetailItem label="Phone" value={registration.phone || 'No phone'} />
                                    {registration.combinedCount > 1 ? (
                                      <DetailItem
                                        label="Combined Records"
                                        value={`${registration.combinedCount} registration records for this profile/email`}
                                      />
                                    ) : null}
                                    <DetailItem label="Registered Date" value={formatDateTime(registration.registrationDate)} />
                                    {registration.eventType === 'Membership' ? (
                                      <>
                                        {/* Which year these dues bought, read
                                            off the event - the guild sells one
                                            membership event per year, so the
                                            event is what says which one this
                                            registration is. First in the block
                                            because it is the fact the rest of
                                            the row is about. */}
                                        <DetailItem
                                          label="Membership Year"
                                          value={group.event?.membershipYear || 'Not set on the event'}
                                        />
                                        <DetailItem
                                          label="Phone Type"
                                          value={getMembershipPhoneTypeLabel(registration.membershipPhoneType)}
                                        />
                                        <DetailItem
                                          label="New Or Renewing"
                                          value={getMembershipRenewalTypeLabel(registration.membershipRenewalType)}
                                        />
                                        <DetailItem
                                          label="Veteran"
                                          value={getMembershipVeteranLabel(registration.membershipVeteran)}
                                        />
                                        <DetailItem
                                          label="Skills Willing To Share"
                                          value={registration.membershipSkills || 'None given'}
                                        />
                                      </>
                                    ) : null}
                                    <DetailItem label="Current Membership" value={user?.membershipStatus || 'Unknown'} />
                                    <DetailItem
                                      label="Membership When Registered"
                                      value={registration.membershipStatusAtRegistration || 'Unknown'}
                                    />
                                    <DetailItem
                                      label="Registration Status"
                                      value={registration.status === 'Waitlisted'
                                        ? getWaitlistStatusText(registration, waitlistRankById.get(registration.id))
                                        : (registration.status || 'Registered')}
                                    />
                                    <DetailItem label="Amount Due" value={formatCurrencyValue(getAmountDue(registration))} />
                                    <DetailItem label="Amount Paid" value={formatCurrencyValue(registration.amountPaid || 0)} />
                                    <DetailItem label="Payment Status" value={formatPaymentSummary(registration)} />
                                    <DetailItem label="Payment Updated" value={formatDateTime(registration.paymentUpdatedDate)} />
                                    <DetailItem
                                      label="Profile"
                                      value={registration.userId ? 'Matched Profile' : 'Guest / Email Only'}
                                    />
                                    <DetailItem label="Payment Note" value={registration.paymentNote || 'None'} />
                                  </dl>
                                  {registration.combinedRecords?.length > 1 ? (
                                    <div className="registration-history-list">
                                      <strong>Registration History</strong>
                                      {registration.combinedRecords.map((record) => (
                                        <div className="registration-history-item" key={record.id}>
                                          <span>{formatDateTime(record.registrationDate)}</span>
                                          <span>{record.status || 'Registered'}</span>
                                          <span>{formatPaymentSummary(record)}</span>
                                        </div>
                                      ))}
                                    </div>
                                  ) : null}
                                  <PaymentHistoryList
                                    payments={getPaymentHistoryForRegistration(registration, payments)}
                                  />
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <div className="empty-state compact-empty-state">
                    <h2>No registrations yet</h2>
                    <p>This event is listed, but no one has registered yet. Use Back To Events to choose another event.</p>
                  </div>
                )}
              </div>
              <div className="form-actions registration-detail-footer-actions">
                {/* As above: the signup gets Register A Member, not Register
                    Myself. */}
                {canRegisterOthers && group.event ? (
                  <button
                    className="button-link button-reset secondary-action"
                    type="button"
                    onClick={() => {
                      setSuccessMessage('');
                      setRegisterMemberOpen(true);
                      setRegisterMemberFromShortcut(false);
                      setRegisterSelfMode(false);
                    }}
                  >
                    {isWaitlistOnlyEvent(group) ? 'Waitlist A Member' : 'Register A Member'}
                  </button>
                ) : null}
                {canRegisterOthers && canRegisterSelf && group.event && !isUnlistedSignup(group) ? (
                  <button
                    className="button-link button-reset secondary-action"
                    type="button"
                    onClick={() => {
                      setSuccessMessage('');
                      setRegisterMemberOpen(true);
                      setRegisterMemberFromShortcut(false);
                      setRegisterSelfMode(true);
                    }}
                  >
                    {isWaitlistOnlyEvent(group) ? 'Join Waitlist' : 'Register Myself'}
                  </button>
                ) : null}
                <Link
                  className="button-link secondary-action"
                  to={`/admin/events/${group.eventId}/registrations/print`}
                  state={{ module: 'registrations' }}
                >
                  Print Registration List
                </Link>
                {/* Beside the print link, because that is where someone
                    looking for "what can I do with this event's list" already
                    is. These controls used to live in the print page's
                    toolbar, which nobody opens to reach a spreadsheet. */}
                <button
                  className="button-link button-reset secondary-action"
                  type="button"
                  onClick={() => setSheetCardEventId(
                    sheetCardEventId === group.eventId ? '' : group.eventId
                  )}
                >
                  {sheetCardEventId === group.eventId ? 'Hide Google Sheet' : 'Google Sheet'}
                </button>
                <button
                  className="button-link button-reset"
                  type="button"
                  onClick={handleBackToEvents}
                >
                  Return
                </button>
              </div>
              {sheetCardEventId === group.eventId ? (
                <EventGoogleSheetCard
                  eventId={group.eventId}
                  eventTitle={group.event?.title || group.eventTitle || ''}
                  registrations={group.registrations}
                  onClose={() => setSheetCardEventId('')}
                />
              ) : null}
            </article>
          );
        }) : null}
      </div>
      {canRegisterOthers ? (
        <AdminRegisterMemberPanel
          event={selectedEventGroup?.event}
          initialMember={registerSelfProfile}
          existingRegistrations={selectedEventGroup?.registrations || []}
          isFull={selectedEventFull}
          onClose={() => {
            setRegisterMemberOpen(false);

            if (registerMemberFromShortcut) {
              setRegisterMemberFromShortcut(false);
              // The same ladder the module's own Return uses, so a shortcut
              // arrival lands back on the Events/Activities list and anything
              // else falls back to this module's event picker.
              handleBackToEvents();
            }
          }}
          onRegistered={(result) => {
            setRegisterMemberOpen(false);
            setSuccessMessage(
              result?.status === 'Waitlisted'
                ? 'Member added to the waitlist for this event.'
                : 'Member registered successfully.'
            );
          }}
          // Belt and braces alongside the filter clearing above: the two
          // buttons that open this are already gated on group.event, and a
          // registration whose event document was deleted outright still has
          // no event to offer. Never hand this panel a group it cannot
          // register against.
          open={registerMemberOpen && Boolean(selectedEventGroup?.event?.id)}
          users={users}
        />
      ) : null}
      {selectedRegistration ? (
        <ModalDialog
          ariaLabelledBy="registration-details-title"
          backdropClassName="registration-modal-backdrop"
          dialogClassName="registration-modal-card"
          onClose={savingRegistrationId ? undefined : handleCloseDetails}
          open
        >
            <div className="form-section-header form-section-header-stacked">
              <div className="form-section-header-top">
                <div>
                  <h2 id="registration-details-title">Edit Registration</h2>
                  <p className="section-helper">
                    Update the registration status or payment information.
                  </p>
                </div>
                <button
                  className="button-link button-reset secondary-action compact-action"
                  disabled={Boolean(savingRegistrationId)}
                  type="button"
                  onClick={handleCloseDetails}
                >
                  Cancel
                </button>
              </div>
            </div>
            <div className="registration-edit-context">
              <strong>
                {selectedRegistration.name || 'Registrant'}
              </strong>
              <span>
                {getEventDisplayTitle(
                  selectedRegistrationEvent,
                  selectedRegistration.eventId,
                  selectedRegistration
                )}
              </span>
            </div>
            {error ? <p className="form-error">{error}</p> : null}
            <div className="registration-edit-section">
              <h3>Registration Status</h3>
              <div className="registration-status-summary">
                <span>Current status</span>
                <strong>{selectedRegistration.status || 'Registered'}</strong>
              </div>
              <div className="registration-status-summary">
                <span>After saving</span>
                <strong>{selectedDerivedRegistrationStatus}</strong>
              </div>
              <p className="form-help">
                Registration status is controlled by payment status. Paid, pending, waived, and no-charge
                registrations remain Registered. Refunded or failed payments cancel the registration.
                {canCancelFreeRegistration
                  ? ' Free and unpaid registrations can also be cancelled directly below.'
                  : ''}
              </p>
            </div>
            <div className="registration-edit-section">
              <h3>Payment</h3>
              <div className="registration-payment-grid">
                <label>
                  <span>Payment Status</span>
                  <select
                    disabled={paymentEditState.statusLocked}
                    value={selectedPaymentStatus}
                    onChange={(event) => handlePaymentStatusChange(event.target.value)}
                  >
                    {paymentStatusOptions.map((status) => (
                      <option key={status} value={status}>
                        {status}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>Payment Method</span>
                  <select
                    disabled={paymentEditState.methodLocked}
                    value={selectedPaymentMethod}
                    onChange={(event) => setSelectedPaymentMethod(event.target.value)}
                  >
                    {paymentMethodOptions.map((method) => (
                      <option key={method} value={method}>
                        {method || (selectedPaymentStatus === 'No Charge'
                          ? 'No payment method'
                          : 'Not recorded until paid')}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>Amount Paid</span>
                  <input
                    min="0"
                    step="0.01"
                    type="number"
                    disabled={paymentEditState.amountLocked}
                    value={selectedPaymentAmount}
                    onChange={(event) => setSelectedPaymentAmount(event.target.value)}
                  />
                </label>
                <label className="registration-payment-note">
                  <span>Payment Note</span>
                  <textarea
                    className={paymentEditError === REFUND_NOTE_ERROR ? 'field-invalid' : ''}
                    disabled={paymentEditState.noteLocked}
                    rows="3"
                    value={selectedPaymentNote}
                    onChange={(event) => {
                      setSelectedPaymentNote(event.target.value);
                      setPaymentEditError('');
                    }}
                    placeholder={selectedPaymentStatus === 'Refunded' ? 'Enter refund date, who approved it, and why.' : ''}
                  />
                </label>
                <p className="form-help registration-payment-help">
                  {getPaymentHelpText(selectedRegistration, selectedPaymentStatus, paymentSettings)}
                </p>
              </div>
            </div>
            <div className="registration-edit-section">
              <h3>Payment History</h3>
              {/* Which year these dues bought, said on the card where an admin
                  is editing the payment itself. The Details view says it too,
                  but that is a different panel - and when you are changing a
                  payment to Refunded, the year it covers is exactly the thing
                  you want in front of you. Same wording as the signup form, so
                  the admin and the member read the same sentence. */}
              {isMembershipEvent({ eventType: selectedRegistration?.eventType })
                && selectedEventGroup?.event?.membershipYear ? (
                  <p className="form-help">
                    These dues cover Guild membership for{' '}
                    {selectedEventGroup.event.membershipYear}.
                  </p>
                ) : null}
              <PaymentHistoryList payments={selectedPaymentHistory} />
            </div>
            {paymentEditError ? (
              <p className="form-error registration-payment-error">{paymentEditError}</p>
            ) : null}
            <div className="form-actions">
              <button
                className="button-link button-reset"
                disabled={
                  savingRegistrationId === selectedRegistration.id
                  || !hasRegistrationChanges(selectedRegistration, {
                    amountPaid: selectedPaymentAmount,
                    paymentMethod: selectedPaymentMethod,
                    paymentNote: selectedPaymentNote,
                    paymentStatus: selectedPaymentStatus
                  })
                }
                type="button"
                onClick={handleSaveChanges}
              >
                {savingRegistrationId === selectedRegistration.id
                  ? 'Saving...'
                  : appInitiatedSquareRefund
                    ? 'Process Square Refund'
                    : 'Save Changes'}
              </button>
              {canCancelFreeRegistration ? (
                <button
                  className="button-link button-reset archive-action"
                  disabled={Boolean(savingRegistrationId)}
                  type="button"
                  onClick={handleCancelFreeRegistration}
                >
                  {savingRegistrationId === selectedRegistration.id
                    ? 'Cancelling...'
                    : 'Cancel Registration'}
                </button>
              ) : null}
              <button
                className="button-link button-reset secondary-action"
                disabled={Boolean(savingRegistrationId)}
                type="button"
                onClick={handleCloseDetails}
              >
                Close
              </button>
            </div>
        </ModalDialog>
      ) : null}
      <ConfirmDialog
        busy={savingRegistrationId === refundConfirmation?.registrationId}
        cancelLabel="Keep Registration"
        confirmLabel="Process Square Refund"
        description="Process this refund through Square now? If Square completes the refund, this registration will be cancelled."
        open={Boolean(refundConfirmation)}
        title="Process Square Refund"
        tone="danger"
        onCancel={() => {
          if (!savingRegistrationId) {
            setRefundConfirmation(null);
          }
        }}
        onConfirm={async () => {
          if (!selectedRegistration || !refundConfirmation) {
            return;
          }

          await saveRegistrationChanges(selectedRegistration, refundConfirmation.payment, {
            appInitiatedSquareRefund: true
          });
          setRefundConfirmation(null);
        }}
      />
      <ConfirmDialog
        busy={Boolean(savingRegistrationId)}
        cancelLabel="Keep Registration"
        confirmLabel="Cancel Registration"
        description="Cancel this registration? The seat will be returned and the registrant will be notified if confirmation emails are enabled."
        open={cancelConfirmationOpen}
        title="Cancel Registration"
        tone="danger"
        onCancel={() => {
          if (!savingRegistrationId) {
            setCancelConfirmationOpen(false);
          }
        }}
        onConfirm={handleConfirmCancelFreeRegistration}
      />
      <ConfirmDialog
        busy={passingBusy}
        cancelLabel="Keep Their Offer"
        confirmLabel="Pass To Next Person"
        description={passingRegistration
          ? `${passingRegistration.name || 'This registrant'} turned down their spot for "${passingRegistration.eventTitle || 'this event'}"? The seat goes to the next person on the waitlist right away, and ${passingRegistration.name || 'they'} comes off the list for this event.`
          : ''}
        error={passError}
        open={Boolean(passingRegistration)}
        title="Pass This Offer On?"
        tone="danger"
        onCancel={() => {
          if (!passingBusy) {
            setPassingRegistration(null);
          }
        }}
        onConfirm={handleConfirmPassWaitlistOffer}
      />
    </section>
  );
}

function DetailItem({ label, value }) {
  return (
    <div className="registration-detail-item">
      <dt>{label}</dt>
      <dd>{value || 'Not Set'}</dd>
    </div>
  );
}

function EventInfoPills({
  event,
  registrationSnapshot = {},
  registeredCount = 0,
  sheetSignups = 0,
  showCapacity = true
}) {
  const infoItems = getEventInfoItems(
    event,
    registrationSnapshot,
    registeredCount,
    showCapacity,
    sheetSignups
  );

  return (
    <dl className="registration-event-info">
      {infoItems.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PaymentHistoryList({ payments }) {
  if (!payments.length) {
    return (
      <div className="payment-history-list">
        <strong>Payment History</strong>
        <p className="form-help">No payment history has been recorded yet.</p>
      </div>
    );
  }

  return (
    <div className="payment-history-list">
      <strong>Payment History</strong>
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

// Matches isWaitlistOnly in EventList.jsx, so the same event reads the same
// way on both admin screens. Registration being open is part of it: a full
// event whose window has closed is not offering a waitlist either, and
// inviting someone into a queue that is not forming would be worse than the
// ordinary wording.
// An unlisted signup is paid by card through its own link. Admin-initiated
// registration has no card-entry path at all, so these controls could only
// ever have produced a cash or cheque registration against dues that are not
// collected that way - an invitation to make a record that does not match the
// money. The link is the only route in, deliberately.
function isUnlistedSignup(group) {
  return UNLISTED_EVENT_TYPES.includes(group?.event?.eventType);
}

function isWaitlistOnlyEvent(group) {
  return Boolean(group?.event)
    && isEventFullForSeats(group.event, group.seatsTaken)
    && isRegistrationWindowOpen(group.event)
    && isWaitlistEnabled(group.event);
}

function createEmptyRegistrationCounts() {
  return { cancelled: 0, pendingPayment: 0, registered: 0, waitlisted: 0 };
}

function reduceRegistrationCounts(summary, registration) {
  // Not folded into the mutually-exclusive chain below: a Registered
  // registration can still be counted here too if it is cash/check awaiting
  // collection (isPaymentPending covers both that and the literal
  // 'Pending Payment' status - an incomplete online card checkout).
  if (isPaymentPending(registration)) {
    summary.pendingPayment += 1;
  }

  if (registration.status === 'Registered') {
    summary.registered += 1;
  } else if (registration.status === 'Waitlisted') {
    summary.waitlisted += 1;
  } else if (registration.status === 'Cancelled') {
    summary.cancelled += 1;
  }

  return summary;
}

function combineRegistrationsByRegistrant(registrations = []) {
  const groups = new Map();

  registrations.filter(Boolean).forEach((registration) => {
    const key = getRegistrantIdentityKey(registration);
    const existing = groups.get(key) || [];
    existing.push(registration);
    groups.set(key, existing);
  });

  return [...groups.values()].map((records) => {
    const preferred = [...records].sort(compareRegistrationPriority)[0] || records[0];

    return {
      ...preferred,
      combinedCount: records.length,
      combinedRecords: records
    };
  });
}

function getRegistrantIdentityKey(registration) {
  if (!registration) {
    return 'registration:unknown';
  }

  return registration.userId
    ? `user:${registration.userId}`
    : `email:${normalizeEmail(registration.email || registration.name || registration.id)}`;
}

function compareRegistrationPriority(first, second) {
  const firstRank = getRegistrationStatusRank(first?.status);
  const secondRank = getRegistrationStatusRank(second?.status);

  if (firstRank !== secondRank) {
    return firstRank - secondRank;
  }

  return getTimestampValue(second.registrationDate) - getTimestampValue(first.registrationDate);
}

function getRegistrationStatusRank(status) {
  if (status === 'Pending Payment') {
    return 0;
  }

  if (status === 'Registered') {
    return 1;
  }

  if (status === 'Waitlisted') {
    return 2;
  }

  if (status === 'Cancelled') {
    return 3;
  }

  return 4;
}

function sortRegistrationsForDisplay(registrations, sortConfig, userMap) {
  return [...registrations].sort((first, second) => {
    const firstValue = getRegistrationSortValue(first, sortConfig.key, userMap);
    const secondValue = getRegistrationSortValue(second, sortConfig.key, userMap);
    const comparison = typeof firstValue === 'number' || typeof secondValue === 'number'
      ? Number(firstValue || 0) - Number(secondValue || 0)
      : String(firstValue || '').localeCompare(String(secondValue || ''), undefined, {
        numeric: true,
        sensitivity: 'base'
      });

    return sortConfig.direction === 'asc' ? comparison : -comparison;
  });
}

function getRegistrationSortValue(registration, sortKey, userMap) {
  if (!registration) {
    return '';
  }

  const user =
    userMap.byId.get(registration.userId)
    || userMap.byEmail.get(normalizeEmail(registration.email));

  if (sortKey === 'registeredDate') {
    return getTimestampValue(registration.registrationDate);
  }

  if (sortKey === 'membership') {
    return user?.membershipStatus || registration.membershipStatusAtRegistration || 'Unknown';
  }

  if (sortKey === 'status') {
    return registration.status || 'Registered';
  }

  if (sortKey === 'payment') {
    return formatPaymentSummary(registration);
  }

  if (sortKey === 'profile') {
    return registration.userId ? 'Matched Profile' : 'Guest / Email Only';
  }

  return registration.name || registration.email || '';
}

function compareRegistrationDates(first, second) {
  return getTimestampValue(second?.registrationDate) - getTimestampValue(first?.registrationDate);
}

function getTimestampValue(value) {
  if (!value) {
    return 0;
  }

  if (typeof value.toDate === 'function') {
    return value.toDate().getTime();
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

function getWaitlistStatusText(registration, rank) {
  const rankText = rank ? `#${rank}` : '';
  const expiresAtMillis = getTimestampValue(registration.waitlistOfferExpiresAt);
  const hasActiveOffer = Boolean(expiresAtMillis) && expiresAtMillis > Date.now();

  if (!hasActiveOffer) {
    return `Waitlisted ${rankText}`.trim();
  }

  return `Waitlisted ${rankText} - Offer sent, expires ${formatDateTime(registration.waitlistOfferExpiresAt)}`.trim();
}

function formatDateTime(value) {
  if (!value) {
    return 'Not Set';
  }

  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? 'Not Set' : date.toLocaleString();
}

function formatCurrencyValue(value) {
  const amount = Number(value || 0);
  return amount.toLocaleString(undefined, {
    currency: 'USD',
    style: 'currency'
  });
}

function formatPaymentSummary(registration) {
  if (!registration) {
    return 'Pending';
  }

  const status = registration.paymentStatus || 'Pending';
  const method = normalizePaymentMethod(registration.paymentMethod);

  return method ? `${status} (${method})` : status;
}

function getAmountDue(registration) {
  if (!registration) {
    return 0;
  }

  if (registration.amountDue !== undefined) {
    return registration.amountDue;
  }

  return Number(registration.eventCost || 0) + Number(registration.eventServiceFee || 0);
}

export function getEventInfoItems(
  event,
  registrationSnapshot = {},
  registeredCount = 0,
  showCapacity = true,
  sheetSignups = 0
) {
  const eventType = event?.eventType || registrationSnapshot.eventType || 'Event';
  const eventDate = event?.date || registrationSnapshot.eventDate || '';
  const location = event?.location || registrationSnapshot.eventLocation || registrationSnapshot.location || '';
  const items = [];

  // A Membership signup genuinely has no date, time or location - the event
  // form does not ask for any of them. Printing the empty values anyway
  // produced "Date TBD", "12:00 a.m. - 12:00 a.m." and "Not Set", which read
  // as three facts about the event rather than as three fields nobody filled
  // in. The midnight range is the worst of them, because 00:00 is a real
  // time: it is the form's own default, so it formats rather than falling
  // back to "Time TBD", and it looks deliberate.
  //
  // The same omission is already made on the event details page, the
  // registration page and both confirmation emails. This card was the one
  // place still printing them.
  if (!isMembershipEvent({ eventType })) {
    items.push({ label: 'Date', value: formatEventDate(eventDate) });

    if (eventType !== 'Challenges') {
      items.push({
        label: 'Time',
        value: event?.startTime || event?.endTime
          ? formatTimeRange(event.startTime, event.endTime)
          : 'Time TBD'
      });
    }

    items.push({ label: 'Location', value: location || 'Not Set' });
  }

  items.push({ label: 'Cost', value: getEventCostSummary(event, registrationSnapshot) });

  // Shown as its own pill in the stats row instead - repeating it here (the
  // list card's only use of showCapacity={false}) was the literal duplicate.
  if (showCapacity) {
    items.push({
      label: 'Capacity',
      value: getCapacitySummary(event, registeredCount, sheetSignups)
    });
  }

  return items;
}

function getEventCostSummary(event, registrationSnapshot = {}) {
  const eventCost = Number(event?.cost ?? registrationSnapshot.eventCost ?? 0);
  const serviceFee = Number(event?.serviceFee ?? registrationSnapshot.eventServiceFee ?? 0);
  const total = eventCost + serviceFee;

  if (!total) {
    return 'No Charge';
  }

  if (!serviceFee) {
    return formatCurrencyValue(eventCost);
  }

  return `${formatCurrencyValue(total)} (${formatCurrencyValue(eventCost)} + ${formatCurrencyValue(serviceFee)} fee)`;
}

function isOnlinePayment(registration) {
  return ['Paid', 'Refund Pending'].includes(registration?.paymentStatus)
    && registration?.paymentMethod === 'Online';
}

function isPaidRegistration(registration) {
  return ['Paid', 'Refund Pending'].includes(registration?.paymentStatus);
}

function canCancelRegistrationWithoutRefund(registration) {
  if (!registration) {
    return false;
  }

  const status = registration.status || 'Registered';
  const paymentStatus = registration.paymentStatus || 'Pending';

  if (!['Registered', 'Waitlisted', 'Pending Payment'].includes(status)) {
    return false;
  }

  if (['Paid', 'Refund Pending'].includes(paymentStatus)) {
    return false;
  }

  return paymentStatus === 'No Charge'
    || Number(getAmountDue(registration) || 0) <= 0
    || ['Pending', 'Waived', 'Failed'].includes(paymentStatus);
}

function getRegistrationStatusForPayment(registration, paymentStatus) {
  if (paymentStatus === 'Refunded' || paymentStatus === 'Failed') {
    return 'Cancelled';
  }

  if (paymentStatus === 'Refund Pending') {
    return 'Cancelled';
  }

  if (registration?.status === 'Waitlisted' && paymentStatus === 'Pending') {
    return 'Waitlisted';
  }

  if (['Pending', 'Paid', 'Waived', 'No Charge'].includes(paymentStatus)) {
    return 'Registered';
  }

  return registration?.status || 'Registered';
}

function getPaymentStatusOptions(registration) {
  if (isPaidRegistration(registration)) {
    return registration.paymentStatus === 'Refund Pending'
      ? ['Refund Pending']
      : ['Paid', 'Refunded'];
  }

  if (registration?.paymentStatus === 'No Charge') {
    return ['No Charge'];
  }

  const options = ['Pending', 'Paid', 'Refunded', 'Waived'];
  const noChargeOptions = Number(getAmountDue(registration) || 0) <= 0
    ? [...options, 'No Charge']
    : options;

  if (registration?.paymentStatus === 'Failed') {
    return ['Failed', ...noChargeOptions];
  }

  return noChargeOptions;
}

function getPaymentMethodOptions(registration, paymentStatus) {
  if (isPaidRegistration(registration)) {
    if (paymentStatus === 'Refund Pending') {
      return [normalizePaymentMethod(registration?.paymentMethod)].filter(Boolean);
    }

    return [normalizePaymentMethod(registration?.paymentMethod)].filter(Boolean);
  }

  if (paymentStatus === 'Paid') {
    return MANUAL_PAYMENT_METHOD_OPTIONS;
  }

  if (paymentStatus === 'Waived') {
    return ['Comped'];
  }

  if (paymentStatus === 'No Charge') {
    return [''];
  }

  if (paymentStatus === 'Refunded') {
    return [normalizePaymentMethod(registration?.paymentMethod)].filter(Boolean);
  }

  return [''];
}

function getPaymentEditState(registration, paymentStatus) {
  const paidRegistration = isPaidRegistration(registration);

  return {
    amountLocked: paidRegistration || !['Paid'].includes(paymentStatus),
    methodLocked: paidRegistration || !['Paid'].includes(paymentStatus),
    noteLocked: paidRegistration && ['Paid', 'Refund Pending'].includes(paymentStatus),
    statusLocked: ['No Charge', 'Refund Pending'].includes(paymentStatus)
  };
}

const REFUND_NOTE_ERROR = 'Enter refund details: when, who approved it, and why.';

// Not merely non-empty: different from the note already on the registration.
// The edit form pre-fills this field from the registration, so "has something
// in it" was always true and the old check never fired once - a Square refund
// could be processed with the payment's own note, "Paid online through
// Square.", left standing as its explanation, and the server then appended the
// refund id to it. The record that resulted said nothing about who approved
// the refund or why, which is the whole reason the field is required.
function isRefundNoteMissing(paymentNote, registration) {
  return !paymentNote || paymentNote === String(registration?.paymentNote || '').trim();
}

// Exported for tests/client/refundNoteRequired.test.js: this is the guard that
// stands between an admin and a real Square refund, and it silently did not.
export function normalizePaymentEdit(registration, paymentEdit) {
  const paymentStatus = paymentEdit.paymentStatus || 'Pending';
  const paymentNote = paymentEdit.paymentNote.trim();

  if (paymentStatus === 'Refund Pending') {
    return {
      payment: {
        amountPaid: Number(registration.amountPaid || 0),
        paymentMethod: normalizePaymentMethod(registration.paymentMethod),
        paymentNote: registration.paymentNote || '',
        paymentStatus: 'Refund Pending'
      }
    };
  }

  if (isPaidRegistration(registration)) {
    if (paymentStatus === 'Paid') {
      return {
        payment: {
          amountPaid: Number(registration.amountPaid || 0),
          paymentMethod: normalizePaymentMethod(registration.paymentMethod),
          paymentNote: registration.paymentNote || '',
          paymentStatus: 'Paid'
        }
      };
    }

    if (paymentStatus !== 'Refunded') {
      return { error: 'Online Square payments can only be marked refunded.' };
    }

    if (isRefundNoteMissing(paymentNote, registration)) {
      return { error: REFUND_NOTE_ERROR };
    }

    return {
      payment: {
        amountPaid: Number(registration.amountPaid || 0),
        paymentMethod: normalizePaymentMethod(registration.paymentMethod),
        paymentNote,
        paymentStatus: 'Refunded'
      }
    };
  }

  if (paymentStatus === 'Pending') {
    return {
        payment: {
          amountPaid: 0,
          paymentMethod: '',
          paymentNote,
          paymentStatus: 'Pending'
        }
    };
  }

  if (paymentStatus === 'No Charge') {
    return {
      payment: {
        amountPaid: 0,
        paymentMethod: '',
        paymentNote,
        paymentStatus: 'No Charge'
      }
    };
  }

  if (paymentStatus === 'Waived') {
    return {
      payment: {
        amountPaid: 0,
        paymentMethod: 'Comped',
        paymentNote,
        paymentStatus: 'Waived'
      }
    };
  }

  if (paymentStatus === 'Refunded') {
    if (isRefundNoteMissing(paymentNote, registration)) {
      return { error: REFUND_NOTE_ERROR };
    }

    return {
      payment: {
        amountPaid: Number(registration.amountPaid || 0),
        paymentMethod: normalizePaymentMethod(registration.paymentMethod),
        paymentNote,
        paymentStatus: 'Refunded'
      }
    };
  }

  if (paymentStatus === 'Paid') {
    const paymentMethod = MANUAL_PAYMENT_METHOD_OPTIONS.includes(paymentEdit.paymentMethod)
      ? paymentEdit.paymentMethod
      : 'Cash';
    const amountPaid = Number(paymentEdit.amountPaid || 0);

    if (amountPaid <= 0) {
      return { error: 'Enter the amount received for a cash or check payment.' };
    }

    return {
      payment: {
        amountPaid,
        paymentMethod,
        paymentNote,
        paymentStatus: 'Paid'
      }
    };
  }

  return {
    payment: {
      amountPaid: Number(paymentEdit.amountPaid || 0),
      paymentMethod: normalizePaymentMethod(paymentEdit.paymentMethod),
      paymentNote,
      paymentStatus
    }
  };
}

function getPaymentHelpText(registration, paymentStatus, paymentSettings = DEFAULT_PAYMENT_SETTINGS) {
  if (registration?.paymentStatus === 'Refund Pending') {
    return 'Square refund has been submitted. The registration is cancelled and the seat has been returned.';
  }

  if (isPaidRegistration(registration)) {
    if (isOnlinePayment(registration)) {
      return paymentSettings.allowAppInitiatedRefunds
        ? 'Online Square payments are locked. Choosing Refunded will process the refund through Square immediately.'
        : 'Online Square payments are locked. Use Refunded only after the treasurer handles the refund in Square.';
    }

    return 'Paid registrations are locked. Use Refunded after the refund has been handled.';
  }

  if (paymentStatus === 'Pending') {
    return 'Method and amount stay locked until payment is marked paid.';
  }

  if (paymentStatus === 'No Charge') {
    return 'Free registrations are recorded as No Charge with $0.00 paid.';
  }

  if (paymentStatus === 'Paid') {
    return 'For cash or check payments, choose the method and enter the amount received.';
  }

  if (paymentStatus === 'Waived') {
    return 'Waived payments are recorded as Comped with $0.00 paid.';
  }

  if (paymentStatus === 'Refunded') {
    return 'Enter refund details: when, who approved it, and why.';
  }

  return 'Failed payments usually come from an online processor and should be reviewed before changing.';
}

function shouldInitiateSquareRefund(registration, paymentStatus, paymentSettings) {
  return Boolean(paymentSettings?.allowAppInitiatedRefunds)
    && isOnlinePayment(registration)
    && paymentStatus === 'Refunded';
}

function normalizePaymentMethod(method) {
  return method === 'None' ? '' : method || '';
}

// Builds the card's own view of one event's registrations. Split out of the
// grouping memo so the drilled-in view can build a group for an event with no
// registrations at all, which that memo deliberately no longer produces.
function buildRegistrationGroup(scope, sheetSignups = 0) {
  const eventRegistrations = scope.registrations || [];
  // Signups the coordinator typed straight into the event's Google Sheet.
  // Nothing in Firestore represents them, so they arrive separately - see
  // subscribeToRegistrationSheetSignupCounts.
  const manualSeats = Math.max(0, Math.trunc(Number(sheetSignups) || 0));
  // Per registration RECORD, not per registrant. The card's kicker already
  // reports both figures ("4 registrants (5 records)"), and combining first -
  // which is what these pills used to count - meant a member who cancelled and
  // then registered again collapsed into their Registered record alone, so the
  // card read 0 Cancelled with a cancelled record sitting right there in it.
  const counts = eventRegistrations.reduce(reduceRegistrationCounts, createEmptyRegistrationCounts());
  const displayRegistrations = combineRegistrationsByRegistrant(eventRegistrations);

  return {
    counts,
    displayRegistrationCount: displayRegistrations.length,
    event: scope.event || null,
    eventId: scope.eventId,
    sheetSignups: manualSeats,
    // Counted off the raw records with holdsSeat rather than derived from
    // `counts` above, which deliberately double-counts a Registered cash/check
    // row (see reduceRegistrationCounts) and would report events full that are
    // not. Raw rather than combined, matching the server: it counts
    // registration documents, so two records for one person hold two seats
    // there and must here too.
    //
    // The sheet's own signups are added in, for the same reason the server
    // adds them (hasAvailableSeat in api/_lib/registration-capacity.js): they
    // are people in chairs. So this is seats taken, not records held - which
    // is why the table below can show two rows under a card reading 10/20,
    // and why getCapacitySummary says how many came from the sheet.
    seatsTaken: eventRegistrations.filter(holdsSeat).length + manualSeats,
    rawRegistrationCount: eventRegistrations.length,
    snapshot: scope.snapshot || eventRegistrations[0] || {},
    // Copied before sorting: the scope's own array is memoized and shared with
    // every count pass, so sorting it in place would reorder their input too.
    registrations: [...eventRegistrations].sort(compareRegistrationDates),
    totalPaid: getTotalPaidAmount(eventRegistrations)
  };
}

function compareRegistrationGroups(first, second) {
  const firstDate = getEventSortValue(first.event, first.snapshot);
  const secondDate = getEventSortValue(second.event, second.snapshot);

  if (firstDate !== secondDate) {
    return secondDate - firstDate;
  }

  return getEventDisplayTitle(first.event, first.eventId).localeCompare(
    getEventDisplayTitle(second.event, second.eventId)
  );
}

function matchesScopeFilters(scope, filters) {
  return matchesScopeEventStatus(scope, filters.eventStatusFilter)
    && matchesScopeActivity(scope, filters.activityFilter)
    && matchesScopeYear(scope, filters.yearFilter);
}

// A registration whose event document was deleted outright has no status to
// check, so it stays visible under either filter rather than vanishing from
// both - matching the behavior this list has always had for those records.
function matchesScopeEventStatus(scope, statusFilter) {
  return scope.event ? matchesEventStatus(scope.event, statusFilter) : true;
}

function matchesScopeActivity(scope, activityFilter) {
  return !activityFilter || getActivityFilterValue(scope.eventType) === activityFilter;
}

export function matchesScopeYear(scope, yearFilter) {
  if (!yearFilter) {
    return true;
  }

  const scopeYear = getScopeYear(scope);

  // An event with no year at all still matches every filter, as it always
  // has: that is a dated event whose date is missing or unreadable, and
  // dropping it would lose it from every year rather than just one.
  return !scopeYear || scopeYear === yearFilter;
}

// The year a scope belongs to.
//
// A membership event is not on the calendar and carries no date, so the
// date-derived year was empty and it matched EVERY year - picking 2025 still
// showed the 2027 membership, which is the one answer that cannot be right.
// membershipYear is the year it actually sells.
function getScopeYear(scope) {
  const membershipYear = Number(scope?.event?.membershipYear);

  if (
    isMembershipEvent({ eventType: scope?.eventType })
    && Number.isInteger(membershipYear)
    && membershipYear > 0
  ) {
    return String(membershipYear);
  }

  return getYearFilterValue(scope?.eventDate);
}

function matchesEventStatus(event, statusFilter) {
  return statusFilter === 'Archived'
    ? event.status === 'Archived'
    : event.status !== 'Archived';
}

export function getActivityFilterValue(eventType = '') {
  if (['Class (Half Day)', 'Class (Full Day)', 'Class (Half-Day)', 'Class (Full-Day)', 'Lecture'].includes(eventType)) {
    return 'Programs';
  }

  if (eventType === 'Workshop') {
    return 'Workshops';
  }

  if (eventType === 'Retreat') {
    return 'Retreat';
  }

  if (eventType === 'Challenges' || eventType === 'Challenge') {
    return 'Challenges';
  }

  if (eventType === 'Membership') {
    return 'Membership';
  }

  // Business Listing, For Sale and the literal 'Other' land here, and so does
  // a type nobody has mapped yet (or a missing one). A catch-all rather than
  // '' so that every event with a registration is counted by exactly one
  // button and the row adds up to the list.
  return 'Other';
}

// An event with no date cannot be placed in a year, so the choice is between
// showing it under whichever year is selected and hiding it from every one.
// Hiding it leaves clearing the year as the only way to reach it, and nothing
// on screen says so: a Membership signup - which the event form deliberately
// never asks a date for - was invisible in the default view with a live
// registration sitting in it. Challenges used to be the one type carved out
// here, by name; every dateless event has the same problem, so the carve-out
// is about the missing date rather than the type that first hit it.
function getYearFilterValue(dateValue) {
  if (!dateValue) {
    return '';
  }

  const date = typeof dateValue.toDate === 'function'
    ? dateValue.toDate()
    : new Date(dateValue);

  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return String(date.getFullYear());
}

function hasPaymentChanged(registration, paymentEdit) {
  return Number(paymentEdit.amountPaid || 0) !== Number(registration.amountPaid || 0)
    || normalizePaymentMethod(paymentEdit.paymentMethod) !== normalizePaymentMethod(registration.paymentMethod)
    || paymentEdit.paymentNote.trim() !== (registration.paymentNote || '')
    || paymentEdit.paymentStatus !== (registration.paymentStatus || 'Pending');
}

function hasRegistrationChanges(registration, edit) {
  return hasPaymentChanged(registration, edit);
}

function getEventSortValue(event, registrationSnapshot = {}) {
  const dateValue = event?.date || registrationSnapshot.eventDate || registrationSnapshot.registrationDate;

  if (!dateValue) {
    return Number.MAX_SAFE_INTEGER;
  }

  const parsed = typeof dateValue.toDate === 'function'
    ? dateValue.toDate().getTime()
    : Date.parse(dateValue);
  return Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
}

function getEventDisplayTitle(event, eventId, registrationSnapshot = {}) {
  return event?.title || registrationSnapshot.eventTitle || event?.eventType || registrationSnapshot.eventType || eventId;
}

function getPaymentHistoryForRegistration(registration, payments) {
  if (!registration) {
    return [];
  }

  const registrationIds = new Set([
    registration.id,
    registration.registrationId,
    ...(registration.combinedRecords || []).flatMap((record) => [record.id, record.registrationId])
  ].filter(Boolean));

  return payments
    .filter((payment) =>
      registrationIds.has(payment.registrationId)
      || registrationIds.has(payment.entityId)
    )
    .sort((first, second) => getDateSortValue(second.createdDate) - getDateSortValue(first.createdDate));
}

function getDateSortValue(dateValue) {
  if (!dateValue) {
    return 0;
  }

  const date = typeof dateValue.toDate === 'function'
    ? dateValue.toDate()
    : new Date(dateValue);

  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

// Reuses the same registration-window reason the public register page shows,
// so an admin sees at a glance whether they can send someone to register (or
// register them on their behalf) without opening the event.
function getRegistrationStatusPill(event) {
  if (!event) {
    return { className: 'status-pill neutral', label: 'Registration Unavailable' };
  }

  const { state } = getRegistrationWindowState(event);

  if (state === 'open') {
    return { className: 'status-pill good', label: 'Registration Open' };
  }

  if (state === 'not-yet-open') {
    return { className: 'status-pill warning', label: `Opens ${formatDateOnly(event.registrationOpenAt)}` };
  }

  if (state === 'not-registrable') {
    return { className: 'status-pill neutral', label: 'Not Registrable' };
  }

  // Covers 'closed' (past its close date) and 'disabled' (no registration
  // window configured) alike - both mean the same thing to an admin deciding
  // whether to register someone right now: they cannot. A short, consistent
  // "Registration Closed" pill reads better than a full sentence, and better
  // than the generic "Registration is not currently open for this event."
  // disabled fallback - the close date is still visible in the drilled-in
  // event's own details.
  return { className: 'status-pill warning', label: 'Registration Closed' };
}

// sheetSignups is already part of registeredCount (see buildRegistrationGroup)
// and is named here only to account for itself: without it the card reads
// "10/20 filled" above a table of two rows, which looks like a fault rather
// than like eight people who signed up at the door.
function getCapacitySummary(event, registeredCount, sheetSignups = 0) {
  if (!event) {
    return 'Capacity unavailable';
  }

  if (event.capacityUnlimited) {
    return 'Unlimited capacity';
  }

  const capacity = Number(event.capacity || 0);

  if (!capacity) {
    return 'Capacity not set';
  }

  const fromSheet = Math.max(0, Math.trunc(Number(sheetSignups) || 0));
  const sheetNote = fromSheet ? `, ${fromSheet} from the sheet` : '';
  const remaining = capacity - registeredCount;

  if (remaining < 0) {
    return `${registeredCount}/${capacity} filled (over by ${Math.abs(remaining)}${sheetNote})`;
  }

  return `${registeredCount}/${capacity} filled (${remaining} open${sheetNote})`;
}

function getCapacitySummaryCount(event, registeredCount) {
  if (!event) {
    return 0;
  }

  return registeredCount;
}

function getStatPillClass(count) {
  return Number(count || 0) > 0 ? 'has-count' : 'no-count';
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

export default RegistrationPanel;
