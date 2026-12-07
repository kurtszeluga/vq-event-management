import { Fragment, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import ConfirmDialog from '../components/ConfirmDialog.jsx';
import PageHeader from '../components/PageHeader.jsx';
import ArchivePanel from '../components/admin/ArchivePanel.jsx';
import ConfigurationPanel from '../components/admin/ConfigurationPanel.jsx';
import EventForm from '../components/admin/EventForm.jsx';
import EventList from '../components/admin/EventList.jsx';
import PaymentReconciliationPanel from '../components/admin/PaymentReconciliationPanel.jsx';
import RegistrationPanel from '../components/admin/RegistrationPanel.jsx';
import UserControlPanel from '../components/admin/UserControlPanel.jsx';
import { useAuth } from '../context/useAuth.js';
import { EVENT_TYPES, PROGRAM_EVENT_TYPES } from '../data/eventOptions.js';
import { getManageableEventTypes } from '../../shared/eventTypes.js';
import { isServiceAccount } from '../../shared/profileTags.js';
import { archiveEvent, reactivateEvent, subscribeToAdminEvents } from '../services/eventService.js';
import {
  loadPublicRegistrationCounts,
  subscribeToRegistrations,
  subscribeToSquareWebhookEvents
} from '../services/registrationService.js';
import { subscribeToUsers } from '../services/userService.js';
import { isCashCheckAwaitingCollection } from '../utils/registrationEligibility.js';
import { getTotalPaidAmount } from '../utils/registrationFinancials.js';

function formatManageList(labels) {
  if (labels.length <= 1) {
    return labels[0] || '';
  }

  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

function AdminDashboardPage() {
  const location = useLocation();
  const { hasPermission, isSuperUser, userProfile } = useAuth();
  const [activeModule, setActiveModule] = useState(location.state?.module || '');
  const [userControlsQuickFilter, setUserControlsQuickFilter] = useState(location.state?.userControlsQuickFilter || 'all');
  const [userControlsMembershipFilter, setUserControlsMembershipFilter] = useState(location.state?.userControlsMembershipFilter || 'All');
  const [editingEvent, setEditingEvent] = useState(null);
  const [draftEventType, setDraftEventType] = useState('');
  const [events, setEvents] = useState([]);
  const [eventsError, setEventsError] = useState('');
  const [eventRegistrationCounts, setEventRegistrationCounts] = useState({});
  const [lastSavedEventId, setLastSavedEventId] = useState('');
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [pendingMembershipCount, setPendingMembershipCount] = useState(0);
  const [squareNeedsReviewCount, setSquareNeedsReviewCount] = useState(0);
  const [registrations, setRegistrations] = useState([]);
  const [pendingArchiveEvent, setPendingArchiveEvent] = useState(null);
  const [pendingArchiveEventId, setPendingArchiveEventId] = useState('');
  const [archiveError, setArchiveError] = useState('');
  const [moduleNavOpen, setModuleNavOpen] = useState(false);
  // Set by an Events/Activities card's "Review/Edit Registrations" or
  // "Register A Member" shortcut so the Registrations module opens straight
  // to that event instead of making the admin find it again in its own list.
  const [registrationsJump, setRegistrationsJump] = useState(null);
  const canManageEvents = hasPermission('manageEvents');
  const canManagePrograms = hasPermission('managePrograms');
  const canManageChallenges = hasPermission('manageChallenges');
  // Workshops split out of Manage Events And Activities on 2026-12-07, the
  // same way Programs and Challenges did: the guild hands one calendar to one
  // coordinator rather than every control at once.
  const canManageWorkshops = hasPermission('manageWorkshops');
  // Anything that is about EVENTS rather than about a particular tab has to
  // ask this, not canManageEvents. Reading the events collection, editing an
  // event, loading registration counts: a Programs-only admin does all three,
  // just for fewer types. Gating the subscription on canManageEvents alone is
  // what made the Programs tab show "No events yet" - the list was never
  // fetched at all, which looks identical to there being none.
  const canManageAnyEvents = canManageEvents
    || canManagePrograms
    || canManageChallenges
    || canManageWorkshops;
  // Which types the event form may offer. Built from the same per-type
  // permission map the server enforces, so a Challenges-only admin is offered
  // Challenges and a workshops admin is not - rather than the old all-or-
  // Programs choice, which offered a Challenges admin nothing at all.
  const allowedEventTypes = useMemo(() => {
    if (isSuperUser) {
      return EVENT_TYPES;
    }

    return getManageableEventTypes(EVENT_TYPES, {
      manageChallenges: canManageChallenges,
      manageEvents: canManageEvents,
      managePrograms: canManagePrograms,
      manageWorkshops: canManageWorkshops
    });
  }, [
    canManageChallenges,
    canManageEvents,
    canManagePrograms,
    canManageWorkshops,
    isSuperUser
  ]);
  // null means unrestricted, which is what an events admin gets: Business
  // Listing, For Sale and Other have no filter button of their own, so naming
  // the buttons explicitly would drop them. An admin holding only the narrower
  // permissions is scoped to the filters those permissions cover.
  const registrationActivityFilters = useMemo(() => {
    if (isSuperUser || canManageEvents) {
      return null;
    }

    const filters = [];

    if (canManagePrograms) {
      filters.push('Programs');
    }

    if (canManageChallenges) {
      filters.push('Challenges');
    }

    if (canManageWorkshops) {
      filters.push('Workshops');
    }

    // Somebody who may see registrations but manages no events at all is a
    // registrar, and their job is every event's registrations. The old
    // fallback handed them Programs only - the narrowest answer to "which
    // events are yours?" for the one person the answer should be "all" for.
    return filters.length ? filters : null;
  }, [
    canManageChallenges,
    canManageEvents,
    canManagePrograms,
    canManageWorkshops,
    isSuperUser
  ]);
  const canAddUsers = hasPermission('addUsers');
  const canViewRegistrations = hasPermission('viewRegistrations');
  // registerOthers depends on viewRegistrations, and the dependency is real
  // rather than a policy choice: Register A Member opens the Registrations
  // module, whose panel reads the registrations collection for the duplicate
  // check and the seat count - and firestore.rules refuses that read to
  // anybody without viewRegistrations.
  //
  // Offering the button without it was a dead end, not a degraded view: the
  // click switched activeModule to 'registrations', which renders nothing
  // without the permission, so the admin's event list vanished and no panel
  // replaced it. Hiding the control is the honest answer - User Controls now
  // says so when the box is ticked on its own.
  // A service account - programs@, workshops@ - is a role mailbox rather than a
  // person. It records other people's walk-in signups so the seat count and
  // the payment total stay right, and never attends one itself, so it gets
  // Register A Member and no Register Myself. The server refuses the
  // registration either way (validateRegistrationEligibility).
  const canRegisterSelf = !isServiceAccount(userProfile);
  const canRegisterOthers =
    canViewRegistrations && (isSuperUser || hasPermission('registerOthers'));
  const canManageWaitlist = isSuperUser || hasPermission('manageWaitlist');
  const canReviewMemberships = isSuperUser || hasPermission('manageMembershipStatus');
  // Single source of truth for the Manage/Edit row: the desktop buttons, the
  // collapsed mobile toggle's label, and the mobile list all read from this.
  const manageModules = [
    { id: 'programs', label: 'Programs', visible: canManagePrograms },
    // Workshops sits beside Programs rather than inside Retreats/Other
    // Events: it is the guild's second-busiest calendar and was previously
    // one type among three on a tab whose own name hid it.
    { id: 'workshops', label: 'Workshops', visible: canManageWorkshops },
    { id: 'events-activities', label: 'Retreats/Other Events', visible: canManageEvents },
    { id: 'challenges', label: 'Challenges', visible: canManageChallenges },
    { id: 'business-listings', label: 'Business Listings', visible: canManageEvents },
    { id: 'for-sale', label: 'For Sale', visible: canManageEvents },
    { id: 'membership', label: 'Membership', visible: canManageEvents },
    // After the event tabs, because it is about all of them: this is where an
    // admin looks for "who signed up", whichever calendar it was.
    //
    // It used to be hidden from anybody who could manage events, on the
    // reasoning that registrations live inside each event's card - they still
    // do, and that action row stays - but it meant an admin whose job is the
    // registrations had to pick a tab first and then find the button, which is
    // a tour of somebody else's filing system. Payment Review still has no
    // tab: the "Needs Attention" alert chip is its sole entry point.
    { id: 'registrations', label: 'Registrations', visible: canViewRegistrations },
    { id: 'archive', label: 'Archive', visible: canManageEvents },
    { id: 'user-controls', label: 'User Controls', visible: isSuperUser || canAddUsers },
    { id: 'configuration', label: 'Setup / System Config', visible: isSuperUser }
  ].filter((module) => module.visible);
  const activeManageLabel =
    manageModules.find((module) => module.id === activeModule)?.label || 'Choose a section';
  // Built from the modules this account actually has, not from a fixed
  // sentence. The fixed one listed workshops, challenges, business listings
  // and items for sale to an admin who could reach none of them, which is a
  // worse first impression than saying nothing.
  const manageDescription = manageModules.length
    ? `Manage ${formatManageList(manageModules.map((module) => module.label.toLowerCase()))}.`
    : 'No admin modules are enabled for this account.';
  // With one module there is nothing to choose, so the chooser is pure
  // friction between the admin and the only page they came for.
  const onlyModuleId = manageModules.length === 1 ? manageModules[0].id : '';
  // The two modules that hold registerable events. Challenges, listings and
  // For Sale have no registration list to open.
  const showsRegistrationsAction = ['events-activities', 'programs', 'workshops'].includes(activeModule);

  useEffect(() => {
    if (!activeModule && onlyModuleId) {
      setActiveModule(onlyModuleId);
    }
  }, [activeModule, onlyModuleId]);

  useEffect(() => {
    if (location.state?.module) {
      setActiveModule(location.state.module);
    }

    if (location.state?.userControlsQuickFilter) {
      setUserControlsQuickFilter(location.state.userControlsQuickFilter);
    }

    if (location.state?.userControlsMembershipFilter) {
      setUserControlsMembershipFilter(location.state.userControlsMembershipFilter);
    }
  }, [location.state]);
  // The two event tabs are defined by exclusion from the same type list, so a
  // type added later lands in exactly one of them rather than both or neither.
  // Programs is the shared list; Events/Activities is everything that is left
  // once Programs and the listing types are taken out.
  const canManageActiveEventModule = activeModule === 'programs'
    ? canManagePrograms
    : activeModule === 'challenges'
      ? canManageChallenges
      : activeModule === 'workshops'
        ? canManageWorkshops
        : canManageEvents;
  const eventModuleConfig = {
    programs: {
      title: 'Programs',
      filter: 'All',
      showTypeFilters: true,
      createLabel: 'Create New Program',
      createType: '',
      excludedEventTypes: EVENT_TYPES.filter((type) => !PROGRAM_EVENT_TYPES.includes(type))
    },
    workshops: {
      title: 'Workshops',
      filter: 'Workshop',
      showTypeFilters: false,
      createLabel: 'Create New Workshop',
      createType: 'Workshop',
      excludedEventTypes: []
    },
    'events-activities': {
      title: 'Retreats/Other Events',
      filter: 'All',
      showTypeFilters: true,
      createLabel: 'Create New Event/Activity',
      createType: '',
      excludedEventTypes: [
        ...PROGRAM_EVENT_TYPES,
        'Business Listing',
        'For Sale',
        'Challenges',
        'Membership',
        'Workshop'
      ]
    },
    challenges: {
      title: 'Challenges',
      filter: 'Challenges',
      showTypeFilters: false,
      createLabel: 'Create New Challenge',
      createType: 'Challenges',
      excludedEventTypes: []
    },
    'business-listings': {
      title: 'Business Listings',
      filter: 'Business Listing',
      showTypeFilters: false,
      createLabel: 'Create New Business Listing',
      createType: 'Business Listing',
      excludedEventTypes: []
    },
    'for-sale': {
      title: 'For Sale',
      filter: 'For Sale',
      showTypeFilters: false,
      createLabel: 'Create New For Sale Listing',
      createType: 'For Sale',
      excludedEventTypes: []
    },
    // Membership has a module of its own for the same reason it has no public
    // list: this is the only place it can be reached from. The signup is
    // created, edited and link-copied here or nowhere.
    membership: {
      title: 'Membership',
      filter: 'Membership',
      showTypeFilters: false,
      createLabel: 'Create New Membership Signup',
      createType: 'Membership',
      excludedEventTypes: []
    }
  };

  useEffect(() => {
    if (!canManageAnyEvents) {
      setLoadingEvents(false);
      return undefined;
    }

    const unsubscribe = subscribeToAdminEvents(
      (snapshot) => {
        setEvents(snapshot.docs.map((eventDoc) => ({ id: eventDoc.id, ...eventDoc.data() })));
        setEventsError('');
        setLoadingEvents(false);
      },
      (error) => {
        setEventsError(error.message);
        setLoadingEvents(false);
      }
    );

    return unsubscribe;
  }, [canManageAnyEvents]);

  useEffect(() => {
    if (!canManageAnyEvents || !events.length) {
      setEventRegistrationCounts({});
      return undefined;
    }

    const eventIds = events.map((event) => event.id).filter(Boolean);
    let active = true;

    function refreshCounts() {
      loadPublicRegistrationCounts(eventIds)
        .then((counts) => {
          if (active) {
            setEventRegistrationCounts(counts);
          }
        })
        .catch(() => {
          if (active) {
            setEventRegistrationCounts({});
          }
        });
    }

    refreshCounts();
    const intervalId = window.setInterval(refreshCounts, 15000);

    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [canManageAnyEvents, events]);

  useEffect(() => {
    if (!canReviewMemberships) {
      setPendingMembershipCount(0);
      return undefined;
    }

    const unsubscribe = subscribeToUsers(
      (snapshot) => {
        const pendingCount = snapshot.docs
          .map((userDoc) => userDoc.data())
          .filter((user) => user.role !== 'Super User' && user.membershipStatus === 'Pending').length;
        setPendingMembershipCount(pendingCount);
      },
      () => {
        setPendingMembershipCount(0);
      },
      { includeAdminProfiles: false }
    );

    return unsubscribe;
  }, [canReviewMemberships]);

  useEffect(() => {
    if (!canViewRegistrations) {
      setSquareNeedsReviewCount(0);
      return undefined;
    }

    const unsubscribe = subscribeToSquareWebhookEvents(
      (snapshot) => {
        setSquareNeedsReviewCount(snapshot.docs
          .map((eventDoc) => eventDoc.data())
          .filter((event) => String(event.reconciliationStatus || '').includes('Needs Review')).length);
      },
      () => {
        setSquareNeedsReviewCount(0);
      }
    );

    return unsubscribe;
  }, [canViewRegistrations]);

  // Single source for every registration-derived figure on this page: the
  // Payment Review badge's cash/check half, the Archive tab's registrant
  // lists, and each event card's Total Paid stat. One subscription instead of
  // one per consumer, since they all read the same collection.
  useEffect(() => {
    if (!canViewRegistrations) {
      setRegistrations([]);
      return undefined;
    }

    const unsubscribe = subscribeToRegistrations(
      (snapshot) => {
        setRegistrations(snapshot.docs.map((registrationDoc) => ({
          id: registrationDoc.id,
          ...registrationDoc.data()
        })));
      },
      () => {
        setRegistrations([]);
      }
    );

    return unsubscribe;
  }, [canViewRegistrations]);

  const cashCheckAwaitingCount = useMemo(
    () => registrations.filter(isCashCheckAwaitingCollection).length,
    [registrations]
  );
  const paymentReviewCount = squareNeedsReviewCount + cashCheckAwaitingCount;
  // A refusal (e.g. pending payments) can only fail again on retry, so the
  // dialog offers no confirm action once one has occurred - only a way out.
  const isArchiveBlocked = Boolean(archiveError);
  const registrationsByEventId = useMemo(() => {
    const grouped = {};

    registrations.forEach((registration) => {
      if (!registration.eventId) {
        return;
      }

      (grouped[registration.eventId] ||= []).push(registration);
    });

    return grouped;
  }, [registrations]);
  const totalPaidByEventId = useMemo(() => {
    const totals = {};

    Object.entries(registrationsByEventId).forEach(([eventId, eventRegistrations]) => {
      totals[eventId] = getTotalPaidAmount(eventRegistrations);
    });

    return totals;
  }, [registrationsByEventId]);

  async function handleDelete(event) {
    setArchiveError('');
    setPendingArchiveEvent(event);
  }

  async function handleConfirmArchiveEvent() {
    if (!pendingArchiveEvent) {
      return;
    }

    const isArchived = pendingArchiveEvent.status === 'Archived';
    setArchiveError('');
    setPendingArchiveEventId(pendingArchiveEvent.id);

    try {
      if (isArchived) {
        await reactivateEvent(pendingArchiveEvent.id, userProfile);
      } else {
        await archiveEvent(pendingArchiveEvent.id, userProfile);
      }
      setPendingArchiveEvent(null);
    } catch (error) {
      setArchiveError(error.message || 'This event could not be archived.');
    } finally {
      setPendingArchiveEventId('');
    }
  }

  function handleEditEvent(event) {
    setDraftEventType('');
    setEditingEvent(event);
    setActiveModule('event-details');
  }

  function handleViewEventRegistrations(eventId) {
    setRegistrationsJump({ eventId, openRegisterMember: false, sourceModule: activeModule });
    setActiveModule('registrations');
  }

  function handleRegisterMemberForEvent(eventId) {
    setRegistrationsJump({ eventId, openRegisterMember: true, sourceModule: activeModule });
    setActiveModule('registrations');
  }

  // Register Myself from an admin card is an admin registering themselves, so
  // it runs the admin flow with their own profile already chosen rather than
  // the member-facing page. That is what makes the cash/check "payment
  // already received" prompt available to them: the server honours it only
  // for an admin-authorized request, and a self-registrant's own claim is
  // discarded by design (resolveAdminCollectedPayment).
  //
  // It also reaches an admin whose own profile the member search cannot see -
  // that list only includes admin profiles for a Super User.
  function handleRegisterSelfForEvent(eventId) {
    if (!canRegisterSelf) {
      return;
    }

    setRegistrationsJump({
      eventId,
      openRegisterMember: true,
      registerSelf: true,
      sourceModule: activeModule
    });
    setActiveModule('registrations');
  }

  // "Return" inside the Registrations module should go back to wherever the
  // admin actually came from (Events/Activities, Challenges, Business
  // Listings, or For Sale all launch this same shortcut) rather than always
  // landing on one hardcoded module.
  function handleReturnFromRegistrationsJump() {
    setActiveModule(registrationsJump?.sourceModule || 'events-activities');
    setRegistrationsJump(null);
  }

  function handleStartCreate(initialEventType = '') {
    setEditingEvent(null);
    setDraftEventType(initialEventType);
    setActiveModule('event-details');
  }

  function getEventModuleForType(eventType) {
    if (eventType === 'Challenges') {
      return 'challenges';
    }

    if (eventType === 'Business Listing') {
      return 'business-listings';
    }

    if (eventType === 'For Sale') {
      return 'for-sale';
    }

    if (eventType === 'Membership') {
      return 'membership';
    }

    if (PROGRAM_EVENT_TYPES.includes(eventType)) {
      return 'programs';
    }

    if (eventType === 'Workshop') {
      return 'workshops';
    }

    return 'events-activities';
  }

  function openPendingMembershipReview() {
    setUserControlsQuickFilter('pending-review');
    setUserControlsMembershipFilter('Pending');
    setActiveModule('user-controls');
  }

  return (
    <section className="admin-dashboard-page">
      <PageHeader
        eyebrow="Admin"
        title="Admin Dashboard"
        description={manageDescription}
      />
      <nav className="admin-module-nav admin-manage-nav admin-tab-nav" aria-label="Admin dashboard modules">
        <button
          className="admin-nav-toggle button-link button-reset"
          type="button"
          aria-controls="admin-module-list"
          aria-expanded={moduleNavOpen}
          onClick={() => setModuleNavOpen((open) => !open)}
        >
          <span>Manage/Edit: {activeManageLabel}</span>
          <span aria-hidden="true">{moduleNavOpen ? '▲' : '▼'}</span>
        </button>
        <div className={`admin-module-list${moduleNavOpen ? ' is-open' : ''}`} id="admin-module-list">
          {manageModules.map((module) => (
            <Fragment key={module.id}>
              {module.id === 'user-controls' ? (
                <span className="admin-tab-divider" aria-hidden="true" />
              ) : null}
              <button
                aria-current={activeModule === module.id ? 'page' : undefined}
                className={`admin-tab-button${activeModule === module.id ? ' active' : ''}`}
                type="button"
                onClick={() => {
                  setActiveModule(module.id);
                  setModuleNavOpen(false);
                  setRegistrationsJump(null);
                }}
              >
                {module.label}
              </button>
            </Fragment>
          ))}
        </div>
      </nav>
      {/* Below the tab row, not above it. Sitting between the page title and
          the tabs, a lone Payment Review chip read as a tab in a different
          style; here it sits with the workspace it opens. */}
      {canReviewMemberships || canViewRegistrations ? (
        <nav className="admin-alert-strip" aria-label="Needs attention">
          {canReviewMemberships ? (
            <button
              className={`admin-alert-chip${pendingMembershipCount ? ' pending' : ''}`}
              type="button"
              onClick={openPendingMembershipReview}
            >
              <span className="admin-alert-dot" aria-hidden="true" />
              {pendingMembershipCount
                ? `${pendingMembershipCount} membership review${pendingMembershipCount === 1 ? '' : 's'} pending`
                : 'No membership reviews pending'}
            </button>
          ) : null}
          {canViewRegistrations ? (
            <button
              className={`admin-alert-chip${paymentReviewCount ? ' pending' : ''}`}
              type="button"
              onClick={() => setActiveModule('payment-review')}
            >
              {paymentReviewCount ? <span className="admin-alert-dot" aria-hidden="true" /> : null}
              {paymentReviewCount
                ? `${paymentReviewCount} payment${paymentReviewCount === 1 ? ' needs' : 's need'} review`
                : 'Payment Review'}
            </button>
          ) : null}
        </nav>
      ) : null}
      {eventsError && canManageAnyEvents ? <p className="form-error">{eventsError}</p> : null}
      <div className="admin-workspace">
        {!activeModule && (canManageAnyEvents || isSuperUser || canAddUsers) ? (
          <div className="empty-state">
            <h2>Choose what you want to manage</h2>
            <p>Use Manage/Edit above to open events, listings, registrations, user profiles, or setup tools - Payment Review is in the alert strip above.</p>
          </div>
        ) : null}
        {canManageAnyEvents && activeModule === 'event-details' ? (
          <div id="event-details-card">
            <EventForm
              allowedEventTypes={allowedEventTypes}
              editingEvent={editingEvent}
              initialEventType={draftEventType}
              onCancelEdit={() => {
                setActiveModule(getEventModuleForType(editingEvent?.eventType || draftEventType));
                setEditingEvent(null);
                setDraftEventType('');
              }}
              onSaved={(savedEvent) => {
                const savedEventId = editingEvent?.id || savedEvent?.eventId || savedEvent?.id || '';
                setEditingEvent(null);
                setDraftEventType('');
                setLastSavedEventId(savedEventId);
                setActiveModule(
                  getEventModuleForType(savedEvent?.eventType || editingEvent?.eventType || draftEventType)
                );
              }}
              userProfile={userProfile}
            />
          </div>
        ) : null}
        {canManageActiveEventModule && activeModule in eventModuleConfig ? (
          <section className="admin-list-panel" id="existing-events-card">
            <div className="form-section-header form-section-header-stacked">
              <div className="form-section-header-top">
                <h2>{eventModuleConfig[activeModule].title}</h2>
              </div>
              {eventModuleConfig[activeModule].createLabel || (showsRegistrationsAction && canViewRegistrations) ? (
                <div className="admin-list-panel-actions">
                  {showsRegistrationsAction && canViewRegistrations ? (
                    <button
                      className="button-link button-reset secondary-action"
                      type="button"
                      onClick={() => setActiveModule('registrations')}
                    >
                      Registrations
                    </button>
                  ) : null}
                  {eventModuleConfig[activeModule].createLabel ? (
                    <button
                      className="button-link button-reset secondary-action"
                      type="button"
                      onClick={() => handleStartCreate(eventModuleConfig[activeModule].createType)}
                    >
                      {eventModuleConfig[activeModule].createLabel}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <EventList
              canRegisterOthers={canRegisterOthers}
              canRegisterSelf={canRegisterSelf}
              canViewRegistrations={canViewRegistrations}
              events={events}
              registrationCounts={eventRegistrationCounts}
              totalPaidByEventId={canViewRegistrations ? totalPaidByEventId : {}}
              loading={loadingEvents}
              onDelete={handleDelete}
              onEdit={handleEditEvent}
              onRegisterMember={handleRegisterMemberForEvent}
              onRegisterSelf={handleRegisterSelfForEvent}
              onViewRegistrations={handleViewEventRegistrations}
              isSuperUser={isSuperUser}
              lastSavedEventId={lastSavedEventId}
              defaultEventTypeFilter={eventModuleConfig[activeModule].filter}
              showTypeFilters={eventModuleConfig[activeModule].showTypeFilters}
              excludedEventTypes={eventModuleConfig[activeModule].excludedEventTypes}
              sourceModule={activeModule}
            />
          </section>
        ) : null}
        {canManageEvents && activeModule === 'archive' ? (
          <ArchivePanel
            canViewRegistrations={canViewRegistrations}
            events={events}
            loading={loadingEvents}
            onReactivate={handleDelete}
            registrationsByEventId={registrationsByEventId}
          />
        ) : null}
        {(isSuperUser || canAddUsers) && activeModule === 'user-controls' ? (
          <UserControlPanel
            canManageAdminUsers={isSuperUser}
            currentUserProfile={userProfile}
            initialMembershipFilter={userControlsMembershipFilter}
            initialQuickFilter={userControlsQuickFilter}
          />
        ) : null}
        {canViewRegistrations && activeModule === 'registrations' ? (
          <RegistrationPanel
            allowedActivityFilters={registrationActivityFilters}
            canManageEvents={canManageEvents}
            canManageWaitlist={canManageWaitlist}
            canRegisterOthers={canRegisterOthers}
            currentUserProfile={userProfile}
            initialEventId={registrationsJump?.eventId || ''}
            initialRegisterMemberOpen={Boolean(registrationsJump?.openRegisterMember)}
            initialRegisterSelf={Boolean(registrationsJump?.registerSelf)}
            isSuperUser={isSuperUser}
            onReturnToSource={registrationsJump ? handleReturnFromRegistrationsJump : undefined}
          />
        ) : null}
        {canViewRegistrations && activeModule === 'payment-review' ? (
          <PaymentReconciliationPanel />
        ) : null}
        {isSuperUser && activeModule === 'configuration' ? (
          <ConfigurationPanel currentUserProfile={userProfile} />
        ) : null}
        {!canManageAnyEvents && !isSuperUser && !canAddUsers && !canViewRegistrations ? (
          <div className="empty-state">
            <h2>No Admin Modules Enabled</h2>
            <p>Ask the Super User to update this profile's permissions.</p>
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        busy={pendingArchiveEventId === pendingArchiveEvent?.id}
        cancelLabel="Cancel"
        confirmLabel={pendingArchiveEvent?.status === 'Archived' ? 'Reactivate Event' : 'Archive Event'}
        description={
          pendingArchiveEvent
            ? pendingArchiveEvent.status === 'Archived'
              ? `Reactivate "${pendingArchiveEvent.title}"?`
              : `Archive "${pendingArchiveEvent.title}"?`
            : ''
        }
        error={archiveError}
        open={Boolean(pendingArchiveEvent)}
        showConfirm={!isArchiveBlocked}
        title={pendingArchiveEvent?.status === 'Archived' ? 'Reactivate Event' : 'Archive Event'}
        tone="danger"
        onCancel={() => {
          if (!pendingArchiveEventId) {
            setArchiveError('');
            setPendingArchiveEvent(null);
          }
        }}
        onConfirm={handleConfirmArchiveEvent}
      />
    </section>
  );
}

export default AdminDashboardPage;
