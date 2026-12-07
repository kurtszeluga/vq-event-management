import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatPhotoCount } from '../EventImageCarousel.jsx';
import { getEventPlaceholderImage } from '../../data/eventOptions.js';
import {
  buildListingDetails,
  formatCurrency,
  formatEventDateRange,
  formatRegistrationDateRange,
  formatTimeRange,
  getAdminListingStatusLabel,
  getListingTitle,
  getRegistrationEndDate,
  getRegistrationStartDate,
  isListingEventType
} from '../../utils/eventFormat.js';
import { isRegistrationWindowOpen, isWaitlistEnabled } from '../../../shared/registrationWindow.js';
import { getRegistrationUnavailableReason } from '../../utils/registrationEligibility.js';
import { getRegistrationAvailability } from '../../utils/registrationAvailability.js';
import { getEventCostOn, isMembershipEvent } from '../../../shared/membershipDues.js';
import { UNLISTED_EVENT_TYPES } from '../../data/eventOptions.js';

const ALL_TYPES = 'All';
const EVENT_STATUS_FILTERS = ['Active', 'Archived'];
const DESCRIPTION_PREVIEW_LENGTH = 180;
const CLASS_TYPES = ['Class (Half Day)', 'Class (Full Day)'];
const DEFAULT_TYPE_FILTERS = [
  { label: ALL_TYPES, value: ALL_TYPES, types: [] },
  { label: 'Classes', value: 'Classes', types: CLASS_TYPES },
  { label: 'Workshop', value: 'Workshop', types: ['Workshop'] },
  { label: 'Lecture', value: 'Lecture', types: ['Lecture'] },
  { label: 'Retreat', value: 'Retreat', types: ['Retreat'] },
  { label: 'Other', value: 'Other', types: ['Other'] }
];

function EventList({
  canRegisterOthers = false,
  // A service account is a role mailbox, not a person: it records other
  // people's signups and never attends, so it gets Register A Member without
  // Register Myself. Defaults true so every other caller is unchanged.
  canRegisterSelf = true,
  canViewRegistrations = false,
  events,
  loading,
  onDelete,
  onEdit,
  onRegisterMember,
  onRegisterSelf,
  onViewRegistrations,
  registrationCounts = {},
  totalPaidByEventId = {},
  lastSavedEventId = '',
  defaultEventTypeFilter = ALL_TYPES,
  showTypeFilters = true,
  excludedEventTypes = [],
  sourceModule = ''
}) {
  const excludedTypes = useMemo(() => new Set(excludedEventTypes), [excludedEventTypes]);
  const unlistedTypes = useMemo(() => new Set(UNLISTED_EVENT_TYPES), []);

  async function copyRegistrationLink(eventId) {
    const url = buildRegistrationUrl(eventId);

    try {
      await navigator.clipboard.writeText(url);
      setCopiedLinkEventId(eventId);
    } catch {
      // A denied or unavailable clipboard is not a failure worth an error
      // panel - the address is printed on the card below, ready to select by
      // hand, which is what this falls back to.
      setCopiedLinkEventId('');
    }
  }
  const [eventTypeFilter, setEventTypeFilter] = useState(defaultEventTypeFilter);
  const [eventStatusFilter, setEventStatusFilter] = useState('Active');
  const [expandedDescriptions, setExpandedDescriptions] = useState({});
  const [now, setNow] = useState(Date.now());
  // Which card last had its link copied, so the confirmation appears on that
  // card rather than on all of them.
  const [copiedLinkEventId, setCopiedLinkEventId] = useState('');
  const eventTypeFilters = useMemo(
    () =>
      DEFAULT_TYPE_FILTERS.filter((filter) =>
        filter.value === ALL_TYPES || filter.types.some((type) => !excludedTypes.has(type))
      ),
    [excludedTypes]
  );
  const eventTypeFilterMap = useMemo(
    () => new Map(eventTypeFilters.map((filter) => [filter.value, filter])),
    [eventTypeFilters]
  );

  const moduleEvents = useMemo(
    () =>
      events.filter((event) => {
        const type = event.eventType || 'Other';

        if (excludedTypes.has(type)) {
          return false;
        }

        return showTypeFilters || defaultEventTypeFilter === ALL_TYPES
          ? true
          : type === defaultEventTypeFilter;
      }),
    [defaultEventTypeFilter, events, excludedTypes, showTypeFilters]
  );
  const eventTypeCounts = useMemo(
    () =>
      moduleEvents.reduce((counts, event) => {
        const type = event.eventType || 'Other';
        const matchingFilter = eventTypeFilters.find(
          (filter) => filter.value !== ALL_TYPES && filter.types.includes(type)
        );

        if (!matchesEventStatus(event, eventStatusFilter)) {
          return counts;
        }

        return matchingFilter
          ? { ...counts, [matchingFilter.value]: counts[matchingFilter.value] + 1 }
          : counts;
      }, Object.fromEntries(eventTypeFilters.map((filter) => [filter.value, 0]))),
    [eventStatusFilter, eventTypeFilters, moduleEvents]
  );
  const eventStatusCounts = useMemo(
    () =>
      moduleEvents.reduce(
        (counts, event) => {
          const type = event.eventType || 'Other';

          if (showTypeFilters && !matchesEventTypeFilter(type, eventTypeFilter, eventTypeFilterMap)) {
            return counts;
          }

          if (event.status === 'Archived') {
            counts.archived += 1;
          } else {
            counts.active += 1;
          }

          return counts;
        },
        { active: 0, archived: 0 }
      ),
    [eventTypeFilter, eventTypeFilterMap, moduleEvents, showTypeFilters]
  );
  const allTypeCount = useMemo(
    () => moduleEvents.filter((event) => matchesEventStatus(event, eventStatusFilter)).length,
    [eventStatusFilter, moduleEvents]
  );
  const filteredEvents = useMemo(
    () =>
      moduleEvents
        .filter((event) => matchesEventStatus(event, eventStatusFilter))
        .filter((event) =>
          !showTypeFilters
            ? true
            : matchesEventTypeFilter(event.eventType || 'Other', eventTypeFilter, eventTypeFilterMap)
        ),
    [eventStatusFilter, eventTypeFilter, eventTypeFilterMap, moduleEvents, showTypeFilters]
  );

  useEffect(() => {
    setEventTypeFilter(defaultEventTypeFilter);
  }, [defaultEventTypeFilter]);

  useEffect(() => {
    setEventStatusFilter('Active');
  }, [defaultEventTypeFilter]);

  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 1000);

    return () => window.clearInterval(intervalId);
  }, []);

  function toggleDescription(eventId) {
    setExpandedDescriptions((current) => ({
      ...current,
      [eventId]: !current[eventId]
    }));
  }

  if (loading) {
    return (
      <div className="empty-state">
        <h2>Loading events</h2>
        <p>Retrieving event records from Firestore.</p>
      </div>
    );
  }

  if (!events.length) {
    return (
      <div className="empty-state">
        <h2>No events yet</h2>
        <p>Use the Create button above to add the first record for this card.</p>
      </div>
    );
  }

  return (
      <div className="event-admin-list">
      <div className="status-filter-group separated-filter-row" aria-label="Event status filters">
          {EVENT_STATUS_FILTERS.map((status) => (
            <button
              className={`status-filter-button${eventStatusFilter === status ? ' active' : ''}${status === 'Archived' && eventStatusFilter === status ? ' archive-active' : ''}`}
              key={status}
              type="button"
              onClick={() => setEventStatusFilter(status)}
            >
              {status} ({eventStatusCounts[status.toLowerCase()] || 0})
            </button>
          ))}
        </div>
      {showTypeFilters ? (
        <div className="status-filter-group separated-filter-row" aria-label="Event type filters">
          {eventTypeFilters.map((filter) => (
            <button
              className={`status-filter-button${eventTypeFilter === filter.value ? ' active' : ''}`}
              key={filter.value}
              type="button"
              onClick={() => setEventTypeFilter(filter.value)}
            >
              {filter.value === ALL_TYPES
                ? `All (${allTypeCount})`
                : `${filter.label} (${eventTypeCounts[filter.value] || 0})`}
            </button>
          ))}
        </div>
      ) : null}
      {!filteredEvents.length ? (
        <div className="empty-state compact-empty-state">
          <h2>No matching events</h2>
          <p>Try Active or Archived, or choose a different type filter.</p>
        </div>
      ) : null}
      {filteredEvents.map((event) => {
        const wasLastSaved = lastSavedEventId && event.id === lastSavedEventId;
        const counts = registrationCounts[event.id] || {};
        const availability = getRegistrationAvailability(event, counts);
        const registrationStats = getEventRegistrationStats(event, counts, totalPaidByEventId[event.id]);
        const holdTimeLeft = formatHoldTimeLeft(counts.heldExpiresAt, now);
        const waitlistOnly = isWaitlistOnly(event, availability);
        // The same helper the register page and the admin register panel use,
        // so the card cannot disagree with the page it would have opened.
        const registrationUnavailableReason = getRegistrationUnavailableReason(event);
        const isListing = isListingEventType(event.eventType);

        return (
          <article className={`event-admin-card${wasLastSaved ? ' recently-saved-card' : ''}`} key={event.id}>
          <div className="event-admin-card-main">
            <div className="card-kicker">
              <span>{event.eventType || 'Type TBD'}</span>
              {event.businessTypeLabel ? (
                <span className="business-type-pill">{event.businessTypeLabel}</span>
              ) : null}
              <strong>{getAdminListingStatusLabel(event)}</strong>
            </div>
            <h3>{isListing ? getListingTitle(event) : event.title || 'Untitled Draft'}</h3>
            {event.description ? (
              <div className="event-card-description">
                <p>
                  {expandedDescriptions[event.id] || event.description.length <= DESCRIPTION_PREVIEW_LENGTH
                    ? event.description
                    : `${event.description.slice(0, DESCRIPTION_PREVIEW_LENGTH).trim()}...`}
                </p>
                {event.description.length > DESCRIPTION_PREVIEW_LENGTH ? (
                  <button
                    className="text-button event-description-toggle"
                    type="button"
                    onClick={() => toggleDescription(event.id)}
                  >
                    {expandedDescriptions[event.id] ? 'Hide Description' : 'Show Full Description'}
                  </button>
                ) : null}
              </div>
            ) : (
              <p>Description TBD</p>
            )}
            {isListing ? null : (
              <div className="event-registration-pill-row" aria-label="Registration statistics">
                {registrationStats.map((stat) => (
                  <span
                    className={`event-registration-pill${stat.tone ? ` ${stat.tone}` : ''}`}
                    key={stat.label}
                  >
                    <strong>{stat.value}</strong>
                    {stat.label}
                  </span>
                ))}
                {Number(counts.held || 0) ? (
                  <span className="event-registration-pill hold">
                    <strong>{Number(counts.held || 0)}</strong>
                    {holdTimeLeft ? `Held (${holdTimeLeft})` : 'Held'}
                  </span>
                ) : null}
              </div>
            )}
            {isListing ? (
              <dl>
                {buildListingDetails(event).map((detail) => (
                  <div key={detail.label}>
                    <dt>{detail.label}</dt>
                    <dd>
                      {detail.link === 'website' ? (
                        <a href={detail.href} rel="noopener noreferrer" target="_blank">
                          {detail.value}
                        </a>
                      ) : (
                        detail.value
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <dl>
                {event.eventType !== 'Challenges' && !isMembershipEvent(event) ? (
                  <>
                    <div>
                      <dt>{event.endDate && event.endDate !== event.date ? 'Dates' : 'Date'}</dt>
                      <dd>{formatEventDateRange(event)}</dd>
                    </div>
                    <div>
                      <dt>Time</dt>
                      <dd>{formatTimeRange(event.startTime, event.endTime)}</dd>
                    </div>
                  </>
                ) : null}
                {/* Location and Presenter go with them for a Membership
                    signup. A Challenge has both and keeps them; dues are held
                    nowhere and nobody presents them, so these would read
                    "Location TBD" and "To be announced" forever. Both
                    confirmation emails already leave all four out. */}
                {isMembershipEvent(event) ? null : (
                  <>
                    <div>
                      <dt>Location</dt>
                      <dd>{event.location || 'Location TBD'}</dd>
                    </div>
                    <div>
                      <dt>Presenter</dt>
                      <dd>{event.presenter || 'To be announced'}</dd>
                    </div>
                  </>
                )}
                <div>
                  <dt>Payment Details</dt>
                  <dd>
                    {event.isPaid ? (
                      <>
                        <span>{formatCurrency(getEventCostOn(event))} cost</span>
                        {Number(event.serviceFee || 0) > 0 ? (
                          <>
                            <span> + {formatCurrency(event.serviceFee || 0)} service fee</span>
                            <span> = {formatCurrency(getEventPaymentTotal(event))} total</span>
                          </>
                        ) : null}
                        <br />
                        <span>
                          Payment Method: {event.cashCheckOnly
                            ? 'Cash/Check Only'
                            : event.allowCashCheckPayment
                              ? 'Online + Cash/Check'
                              : 'Online Only'}
                        </span>
                      </>
                    ) : (
                      'No Charge'
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Listing</dt>
                  <dd>
                    {event.listingMode === 'future'
                      ? 'Scheduled for later'
                      : event.listingMode === 'now'
                        ? 'Listed now'
                        : 'Listing TBD'}
                  </dd>
                </div>
                {event.visibleFrom ? (
                  <div>
                    <dt>Listing Starts</dt>
                    <dd>{new Date(event.visibleFrom).toLocaleString()}</dd>
                  </div>
                ) : null}
                {event.visibleUntil ? (
                  <div>
                    <dt>Listing Ends</dt>
                    <dd>{formatListingEnd(event)}</dd>
                  </div>
                ) : null}
                {getRegistrationStartDate(event) || getRegistrationEndDate(event) ? (
                  <div>
                    <dt>Registration Open/Closes</dt>
                    <dd>{formatRegistrationDateRange(event)}</dd>
                  </div>
                ) : null}
                {event.supplyListTitle || event.documentTitle ? (
                  <div>
                    <dt>Documents</dt>
                    <dd>{event.supplyListTitle || event.documentTitle}</dd>
                  </div>
                ) : null}
              </dl>
            )}
          </div>
          <div className="public-event-card-thumbnail event-admin-card-thumbnail">
            {event.imageUrls?.[0] ? (
              <>
                <img alt={`${event.title || 'Event'} thumbnail`} src={event.imageUrls[0]} />
                <p className="carousel-photo-count">
                  {formatPhotoCount(event.imageUrls.filter(Boolean).length)}
                </p>
              </>
            ) : getEventPlaceholderImage(event.eventType, event.businessType) ? (
              <img alt="No image uploaded" src={getEventPlaceholderImage(event.eventType, event.businessType)} />
            ) : (
              <div className="image-placeholder" aria-label="No image uploaded" />
            )}
          </div>
          {/* Two rows by request. The first carries the record-level
              controls, with the destructive Archive set apart on the left;
              the second carries the two "put someone on this event" controls,
              which are a different kind of act and were getting lost among
              the others when all seven sat on one wrapped row. */}
          {unlistedTypes.has(event.eventType) ? (
            <p className="event-registration-link">
              <span>Registration link: </span>
              <code>{buildRegistrationUrl(event.id)}</code>
            </p>
          ) : null}
          <div className="card-actions event-admin-card-actions">
            <div className="card-actions-row">
              <button
                className={event.status === 'Archived'
                  ? 'button-link button-reset secondary-action archive-action'
                  : 'danger-button archive-action'}
                title={event.status === 'Archived' ? 'Reactivate this listing' : 'Archive this listing'}
                type="button"
                onClick={() => onDelete(event)}
              >
                {event.status === 'Archived' ? 'Reactivate' : 'Archive'}
              </button>
              <button className="button-link button-reset" type="button" onClick={() => onEdit(event)}>
                Edit
              </button>
              {/* An unlisted type appears in no public list, so this link is
                  the only way anyone reaches it. The address is shown as well
                  as copied: a blocked clipboard would otherwise leave the one
                  route to the signup with no way to get at it. */}
              {unlistedTypes.has(event.eventType) ? (
                <button
                  className="button-link button-reset secondary-action"
                  type="button"
                  onClick={() => copyRegistrationLink(event.id)}
                >
                  {copiedLinkEventId === event.id ? 'Link Copied' : 'Copy Registration Link'}
                </button>
              ) : null}
              {wasLastSaved ? <span className="recently-saved-flag">Saved</span> : null}
              {/* A Business Listing and a For Sale listing accept no
                  registrations at all - NON_REGISTRABLE_EVENT_TYPES, enforced
                  on the server - so a registration list, a printable version
                  of it and a way to sign somebody up are three controls that
                  can only ever open something empty. They were gated on the
                  permission alone, which is true of the admin and says
                  nothing about the card. */}
              {canViewRegistrations && !isListing ? (
                <button
                  className="button-link button-reset secondary-action"
                  type="button"
                  onClick={() => onViewRegistrations(event.id)}
                >
                  Review/Edit Registrations
                </button>
              ) : null}
              {canViewRegistrations && !isListing ? (
                <Link
                  className="button-link secondary-action"
                  to={`/admin/events/${event.id}/registrations/print`}
                  state={{ module: sourceModule }}
                >
                  Print Registration List
                </Link>
              ) : null}
            </div>
            {/* The second row is nothing but registration controls, so a
                listing type gets no row rather than an empty one - an empty
                flex row still takes its gap and left a visible step under the
                card. */}
            {isListing ? null : (
            <div className="card-actions-row">
              {/* An unlisted signup gets one control, not two: Register A
                  Member, and no Register Myself. "Register Myself" and
                  "Register A Member" are the same panel with a different
                  profile preselected, which reads as a real choice on a class
                  and as noise on a membership signup - the admin is signing
                  somebody up either way, themselves included.

                  That was the intent; the code gave an unlisted type NEITHER
                  control, so the Membership card had no way to sign anyone up
                  at all and a member paying their dues by cheque could not be
                  recorded without using the public link. Reported 2026-12-05.

                  Worth knowing before using it: admin-initiated registration
                  has no card-entry path, so the server only accepts it for a
                  paid event when cash or cheque is taken (the override in the
                  panel). Anyone paying by card has to use the signup link. */}
              {registrationUnavailableReason ? (
                // The reason in place of the controls, rather than controls
                // that open a page saying the same thing.
                //
                // 1e6182f (14 Nov) deliberately kept both buttons on an
                // unavailable event, on the grounds that the register page
                // names why and hiding them left an admin unable to tell an
                // unavailable event from a missing permission. The first half
                // of that did not survive contact: clicking through to be told
                // "Registration is not currently open for this event" is a
                // wasted trip to read a sentence the card can show. The second
                // half still matters, which is why this says something rather
                // than rendering nothing - an admin can still tell this apart
                // from a card with no registration controls at all.
                <span className="form-help event-registration-unavailable">
                  {registrationUnavailableReason}
                </span>
              ) : (
              <>
              {/* An admin registering themselves is still an admin registration,
                  so this opens the same panel as Register A Member with their own
                  profile chosen - which is what makes the cash/check "payment
                  already received" prompt available to them. The server honours
                  that only for an admin-authorized request. Without the handler
                  (or the permission behind it) it stays the member-facing page,
                  which is the right fallback rather than a dead control. */}
              {unlistedTypes.has(event.eventType) || !canRegisterSelf ? null : (
              canRegisterOthers && onRegisterSelf ? (
                <button
                  className="button-link button-reset secondary-action"
                  type="button"
                  onClick={() => onRegisterSelf(event.id)}
                >
                  {waitlistOnly ? 'Join Waitlist' : 'Register Myself'}
                </button>
              ) : (
                <Link
                  className="button-link secondary-action"
                  state={{ module: sourceModule }}
                  to={`/register?eventId=${event.id}`}
                >
                  {waitlistOnly ? 'Join Waitlist' : 'Register Myself'}
                </Link>
              ))}
              {/* Its twin above has always said "Join Waitlist" on a full
                  event; this one kept saying "Register A Member", so a full
                  card read as though one of the two could still take an
                  ordinary registration. Both controls behave the same either
                  way - the panel they open seats the member or waitlists them
                  on the server's reading of capacity, not on this label - so
                  this is the wording catching up with what already happens. */}
              {canRegisterOthers ? (
                <button
                  className="button-link button-reset secondary-action"
                  type="button"
                  onClick={() => onRegisterMember(event.id)}
                >
                  {waitlistOnly ? 'Waitlist A Member' : 'Register A Member'}
                </button>
              ) : null}
              </>
              )}
            </div>
            )}
          </div>
          </article>
        );
      })}
    </div>
  );
}

function matchesEventStatus(event, statusFilter) {
  return statusFilter === 'Archived'
    ? event.status === 'Archived'
    : event.status !== 'Archived';
}

function matchesEventTypeFilter(type, filterValue, filterMap) {
  if (filterValue === ALL_TYPES) {
    return true;
  }

  const filter = filterMap.get(filterValue);

  return filter ? filter.types.includes(type) : type === filterValue;
}

// Absolute, because this is copied out of the app and pasted somewhere else -
// into GoDaddy, into an email, onto a printed sheet. A relative path would
// only work on a page that is already inside the app.
function buildRegistrationUrl(eventId) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;

  return `${origin}/register/${eventId}`;
}

function getEventPaymentTotal(event) {
  return getEventCostOn(event) + Number(event.serviceFee || 0);
}

// Whether the label should read Join Waitlist rather than Register Myself.
// Still derived rather than read from the stored flag, so it matches the state
// a member would actually get - and only while the window is open, since a
// closed event is not offering a waitlist either.
//
// There is deliberately no gate on offering the button itself. Register A
// Member is gated on the admin's permission and nothing else, and the register
// page now names why registration is unavailable and when it opens - so
// hiding its twin threw away that explanation and left an admin unable to tell
// an unavailable event from a missing permission or a bug. Both controls are
// always offered; both refuse with a reason.
function isWaitlistOnly(event, availability) {
  return Boolean(availability?.isFull)
    && isRegistrationWindowOpen(event)
    && isWaitlistEnabled(event);
}

function getEventRegistrationStats(event, counts = {}, totalPaid) {
  const registered = Number(counts.registered || 0);
  const pendingPayment = Number(counts.pendingPayment || 0);
  const waitlisted = Number(counts.waitlisted || 0);
  // Rows a coordinator typed into the event's Google Sheet. Shown as their own
  // stat, and only when there are any: an admin looking at two online
  // registrations and no open seats needs to see where the other eight went.
  // The member-facing list folds them into Registered instead - see
  // EventsPage.jsx.
  const sheetSignups = Number(counts.manualSignups || 0);
  const sheetSignupStat = sheetSignups
    ? [{ label: 'Sheet Signups', value: String(sheetSignups), tone: 'active' }]
    : [];
  // Admin-only figure (the caller only ever passes it when the signed-in
  // admin has viewRegistrations - see AdminDashboardPage.jsx) so it never
  // appears on any public-facing event list.
  const totalPaidStat = event.isPaid && totalPaid !== undefined
    ? [{ label: 'Total Paid', value: formatCurrency(totalPaid), tone: totalPaid ? 'active' : '' }]
    : [];

  if (event.capacityUnlimited) {
    return [
      { label: 'Capacity', value: 'Unlimited' },
      { label: 'Registered', value: String(registered), tone: registered ? 'active' : '' },
      ...sheetSignupStat,
      { label: 'Pending Payment', value: String(pendingPayment), tone: pendingPayment ? 'waitlist' : '' },
      { label: 'Waitlisted', value: String(waitlisted), tone: waitlisted ? 'waitlist' : '' },
      { label: 'Open Seats', value: 'Unlimited', tone: 'open' },
      ...totalPaidStat
    ];
  }

  const capacity = Number(event.capacity || 0);
  const held = Number(counts.held || 0);
  const openSeats = capacity
    ? Math.max(capacity - registered - pendingPayment - held - sheetSignups, 0)
    : null;

  return [
    { label: 'Capacity', value: capacity ? String(capacity) : 'Not Set' },
    { label: 'Registered', value: String(registered), tone: registered ? 'active' : '' },
    ...sheetSignupStat,
    { label: 'Pending Payment', value: String(pendingPayment), tone: pendingPayment ? 'waitlist' : '' },
    { label: 'Waitlisted', value: String(waitlisted), tone: waitlisted ? 'waitlist' : '' },
    {
      label: 'Open Seats',
      value: openSeats === null ? 'N/A' : String(openSeats),
      tone: openSeats === 0 && capacity ? 'full' : 'open'
    },
    ...totalPaidStat
  ];
}

function formatListingEnd(event) {
  const date = new Date(event.visibleUntil);

  if (Number.isNaN(date.getTime())) {
    return event.visibleUntil;
  }

  return event.eventType === 'Challenges'
    ? date.toLocaleDateString()
    : date.toLocaleString();
}

function formatHoldTimeLeft(expiresAt, now) {
  if (!expiresAt) {
    return '';
  }

  const millisLeft = Date.parse(expiresAt) - now;

  if (millisLeft <= 0) {
    return '';
  }

  const minutes = Math.floor(millisLeft / 60000);
  const seconds = Math.floor((millisLeft % 60000) / 1000);

  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export default EventList;
