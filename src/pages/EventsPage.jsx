import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import EventImageCarousel from '../components/EventImageCarousel.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { UNLISTED_EVENT_TYPES, getEventPlaceholderImage } from '../data/eventOptions.js';
import { subscribeToPublishedEvents } from '../services/eventService.js';
import { loadPublicRegistrationCounts } from '../services/registrationService.js';
import {
  formatCurrency,
  formatEventDateRange,
  formatRegistrationDateRange,
  formatTimeRange,
  getRegistrationEndDate,
  getEventDateParts,
  getEventTypeToneClass,
  groupEventsByMonth,
  getRegistrationStartDate,
  isEventVisible
} from '../utils/eventFormat.js';
import {
  getExternalRegistrationUrl,
  getRegistrationWindowState,
  isRegistrationWindowOpen
} from '../../shared/registrationWindow.js';
import { getRegistrationAvailability } from '../utils/registrationAvailability.js';
import { subscribeToDirectorySettings } from '../services/configurationService.js';
import { subscribeToEventRegistrantNames } from '../services/eventRegistrantNames.js';
import { useAuth } from '../context/useAuth.js';
import { isServiceAccount } from '../../shared/profileTags.js';
import { openManagedPopup } from '../utils/popupWindow.js';
import { listEventDocuments } from '../../shared/eventDocuments.js';
import { getEventCostOn } from '../../shared/membershipDues.js';

const DESCRIPTION_PREVIEW_LENGTH = 180;
const EXCLUDED_EVENT_TYPES = new Set(['Business Listing', 'For Sale', ...UNLISTED_EVENT_TYPES]);
// 'All' carries no types on purpose: getEventFilter() asks each filter
// whether it owns an event's type, and an empty list answers no for every
// event - so the All button never becomes the answer to "which type is this",
// it is only ever a choice the reader makes. Both places that care (the count
// and the filtered list) special-case it by value.
const ALL_EVENT_TYPES = 'All';
const EVENT_TYPE_FILTERS = [
  {
    label: 'All',
    value: ALL_EVENT_TYPES,
    types: []
  },
  {
    label: 'Classes',
    value: 'Classes',
    types: ['Class (Half Day)', 'Class (Full Day)']
  },
  {
    label: 'Workshops',
    value: 'Workshops',
    types: ['Workshop']
  },
  {
    label: 'Retreats',
    value: 'Retreats',
    types: ['Retreat']
  },
  {
    label: 'Lectures',
    value: 'Lectures',
    types: ['Lecture']
  },
  {
    label: 'Other',
    value: 'Other',
    types: ['Other']
  },
  {
    label: 'Challenges',
    value: 'Challenges',
    types: ['Challenges']
  }
];
const DEFAULT_EVENT_TYPE_FILTER = ALL_EVENT_TYPES;

function getEventTypeLabel(event) {
  return event.eventType || 'Other';
}

function getEventFilter(type) {
  return EVENT_TYPE_FILTERS.find((filter) => filter.types.includes(type)) || null;
}


function getDescriptionPreview(description) {
  if (!description || description.length <= DESCRIPTION_PREVIEW_LENGTH) {
    return description;
  }

  return `${description.slice(0, DESCRIPTION_PREVIEW_LENGTH).trim()}...`;
}

function openDocumentPopup(event, eventDocument, triggerElement) {
  if (!event?.id || !eventDocument) {
    return;
  }

  openManagedPopup(
    `/events/${event.id}/${eventDocument.kind}`,
    `vq-${eventDocument.kind}`,
    'popup,width=1100,height=900',
    triggerElement
  );
}

function openEventPrintView(event) {
  if (!event?.id) {
    return;
  }

  const popup = window.open('', 'vq-event-print', 'popup,width=1100,height=900');

  if (!popup) {
    return;
  }

  const printWindow = popup;
  const html = buildEventPrintHtml(event);

  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
  printWindow.focus();
}

function buildEventPrintHtml(event) {
  const title = escapeHtml(event.title || 'Event');
  const eventType = escapeHtml(getEventTypeLabel(event));
  const description = event.description ? `<p class="description">${escapeHtml(event.description)}</p>` : '';
  const hasDateRange = Boolean(event.endDate) && event.endDate !== event.date;
  const dateRow = event.eventType === 'Challenges'
    ? ''
    : `<div class="meta-row"><div class="meta-label">${hasDateRange ? 'Dates' : 'Date'}</div><div>${escapeHtml(formatEventDateRange(event))}</div></div>`;
  const timeRow = event.eventType === 'Challenges'
    ? ''
    : `<div class="meta-row"><div class="meta-label">Time</div><div>${escapeHtml(formatTimeRange(event.startTime, event.endTime))}</div></div>`;
  const location = escapeHtml(event.location || 'To be announced');
  const presenter = escapeHtml(event.presenter || 'To be announced');
  const cost = escapeHtml(
    event.isPaid
      ? `${formatCurrency(getEventCostOn(event))}${event.cashCheckOnly ? ' (cash/check only)' : ''}`
      : 'No Charge'
  );
  const registration = isRegistrationWindowOpen(event) ? 'Registration open' : 'Registration closed';
  const registrationStartDate = getRegistrationStartDate(event);
  const registrationEndDate = getRegistrationEndDate(event);
  const registrationWindow = registrationStartDate || registrationEndDate
    ? `<div class="meta-row"><div class="meta-label">Registration Open/Closes</div><div>${escapeHtml(formatRegistrationDateRange(event))}</div></div>`
    : '';
  const imageUrl = event.imageUrls?.find(Boolean) || '';
  const placeholderImage = getEventPlaceholderImage(event.eventType);
  const imageBlock = imageUrl
    ? `<div class="image-wrap"><img alt="${title} thumbnail" src="${escapeHtml(imageUrl)}" /></div>`
    : placeholderImage
      ? `<div class="image-wrap"><img alt="No image uploaded" src="${escapeHtml(placeholderImage)}" /></div>`
      : '<div class="image-wrap image-placeholder" aria-label="No image uploaded"></div>';

  return `<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Print ${title}</title>
      <style>
        :root {
          color: #1d2927;
          background: #ffffff;
          font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
        html, body {
          margin: 0;
          padding: 0;
        }
        body {
          padding: 32px 28px 40px;
        }
        .page {
          margin: 0 auto;
          max-width: 760px;
        }
        .topbar {
          align-items: flex-start;
          display: flex;
          justify-content: space-between;
          gap: 16px;
          margin-bottom: 22px;
        }
        .eyebrow {
          color: #9a4d2f;
          font-size: 12px;
          font-weight: 800;
          letter-spacing: 0.08em;
          margin: 0 0 8px;
          text-transform: uppercase;
        }
        h1 {
          font-size: 28px;
          line-height: 1.15;
          margin: 0;
        }
        .meta {
          display: grid;
          gap: 12px;
          margin: 20px 0 0;
        }
        .meta-row {
          display: grid;
          grid-template-columns: 120px 1fr;
          gap: 12px;
        }
        .meta-label {
          font-weight: 800;
        }
        .pill {
          display: inline-flex;
          align-items: center;
          background: #e9f2ef;
          border: 1px solid #c6dad5;
          border-radius: 999px;
          font-size: 12px;
          font-weight: 800;
          padding: 6px 10px;
        }
        .image-wrap {
          border: 1px solid #ded5ca;
          border-radius: 8px;
          margin-top: 18px;
          overflow: hidden;
          width: 180px;
        }
        .image-wrap img {
          display: block;
          height: 180px;
          object-fit: cover;
          width: 100%;
        }
        .image-placeholder {
          background: linear-gradient(135deg, #f6efe9, #ebe3da);
          height: 180px;
        }
        .actions {
          display: inline-flex;
          gap: 8px;
          margin-top: 4px;
        }
        button {
          appearance: none;
          border: 1px solid #225c56;
          border-radius: 8px;
          background: #225c56;
          color: #fff;
          cursor: pointer;
          font: inherit;
          font-weight: 700;
          padding: 10px 14px;
        }
        button.secondary {
          background: #fff;
          color: #225c56;
        }
        .description {
          white-space: pre-wrap;
          line-height: 1.55;
          margin: 16px 0 0;
        }
        @media print {
          body {
            padding: 0;
          }
          .actions {
            display: none;
          }
        }
      </style>
    </head>
    <body onload="window.setTimeout(function () { window.print(); }, 150)">
      <main class="page">
        <div class="topbar">
          <div>
            <p class="eyebrow">Event listing</p>
            <h1>${title}</h1>
          </div>
          <div class="actions">
            <button type="button" onclick="window.print()">Print</button>
            <button type="button" class="secondary" onclick="window.close()">Close</button>
          </div>
        </div>
        <div class="pill">${eventType}</div>
        <div class="meta">
          <div class="meta-row"><div class="meta-label">Status</div><div>${registration}</div></div>
        ${dateRow}
        ${timeRow}
        ${registrationWindow}
        <div class="meta-row"><div class="meta-label">Location</div><div>${location}</div></div>
          <div class="meta-row"><div class="meta-label">Presenter</div><div>${presenter}</div></div>
          <div class="meta-row"><div class="meta-label">Cost</div><div>${cost}</div></div>
        </div>
        ${imageBlock}
        ${description}
      </main>
    </body>
  </html>`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function EventsPage() {
  const [coordinatorContacts, setCoordinatorContacts] = useState({});
  const [events, setEvents] = useState([]);
  const [error, setError] = useState('');
  const [eventTypeFilter, setEventTypeFilter] = useState(DEFAULT_EVENT_TYPE_FILTER);
  const [expandedDescriptions, setExpandedDescriptions] = useState({});
  const [loading, setLoading] = useState(true);
  const [registrationCounts, setRegistrationCounts] = useState({});
  const { userProfile } = useAuth();
  // Which cards have been opened, and the names for those - nothing is
  // fetched until a card is opened, so browsing the list costs no reads and a
  // page of twenty events opens no listeners.
  const [expandedRegistrants, setExpandedRegistrants] = useState({});
  const [expandedEvents, setExpandedEvents] = useState({});
  const [registrantNames, setRegistrantNames] = useState({});
  const [showRegistrantNames, setShowRegistrantNames] = useState(false);
  // The same bar isActiveMember() enforces in the rules, so the toggle is
  // only offered to someone whose read would actually be allowed.
  const canSeeRegistrants = userProfile?.status === 'Active'
    && userProfile?.membershipStatus === 'Active';
  // A role mailbox browses this list to check an event, never to sign itself
  // up - the coordinators record walk-ins through Register A Member on the
  // admin card, which is what keeps the seat count and the payment total
  // right. The server refuses the registration either way; this is here so
  // there is no button that opens a form ending in a refusal.
  const isRoleMailbox = isServiceAccount(userProfile);

  useEffect(() => {
    const unsubscribe = subscribeToPublishedEvents(
      (snapshot) => {
        setEvents(snapshot.docs.map((eventDoc) => ({ id: eventDoc.id, ...eventDoc.data() })));
        setError('');
        setLoading(false);
      },
      (snapshotError) => {
        setError(snapshotError.message);
        setLoading(false);
      }
    );

    return unsubscribe;
  }, []);

  useEffect(() => {
    let active = true;

    Promise.all(
      ['events', 'challenges'].map((category) =>
        fetch(`/api/public-events?category=${category}`)
          .then((response) => (response.ok ? response.json() : { events: [] }))
      )
    )
      .then((payloads) => {
        if (!active) {
          return;
        }

        const contacts = payloads
          .flatMap((payload) => payload.events || [])
          .reduce((nextContacts, event) => {
            if (event.id && (event.coordinatorName || event.coordinatorEmail)) {
              return {
                ...nextContacts,
                [event.id]: {
                  email: event.coordinatorEmail || '',
                  name: event.coordinatorName || ''
                }
              };
            }

            return nextContacts;
          }, {});

        setCoordinatorContacts(contacts);
      })
      .catch(() => {
        if (active) {
          setCoordinatorContacts({});
        }
      });

    return () => {
      active = false;
    };
  }, []);

  const visibleEvents = useMemo(() => events.filter(isEventVisible), [events]);
  const registerableEvents = useMemo(
    () =>
      visibleEvents.filter((event) => {
        const type = getEventTypeLabel(event);
        return !EXCLUDED_EVENT_TYPES.has(type) && Boolean(getEventFilter(type));
      }),
    [visibleEvents]
  );
  const eventTypeCounts = useMemo(
    () => {
      const counts = registerableEvents.reduce((totals, event) => {
        const filter = getEventFilter(getEventTypeLabel(event));
        return filter
          ? { ...totals, [filter.value]: totals[filter.value] + 1 }
          : totals;
      }, Object.fromEntries(EVENT_TYPE_FILTERS.map((filter) => [filter.value, 0])));

      return { ...counts, [ALL_EVENT_TYPES]: registerableEvents.length };
    },
    [registerableEvents]
  );
  const eventTypeFilters = useMemo(
    () => EVENT_TYPE_FILTERS,
    []
  );
  const filteredEvents = useMemo(
    () =>
      eventTypeFilter === ALL_EVENT_TYPES
        ? registerableEvents
        : registerableEvents.filter((event) =>
            getEventFilter(getEventTypeLabel(event))?.value === eventTypeFilter
          ),
    [eventTypeFilter, registerableEvents]
  );

  const eventGroups = useMemo(() => groupEventsByMonth(filteredEvents), [filteredEvents]);

  useEffect(() => {
    if (!eventTypeFilters.some((filter) => filter.value === eventTypeFilter)) {
      setEventTypeFilter(DEFAULT_EVENT_TYPE_FILTER);
    }
  }, [eventTypeFilter, eventTypeFilters]);

  useEffect(() => {
    const eventIds = registerableEvents.map((event) => event.id).filter(Boolean);
    let active = true;

    if (!eventIds.length) {
      setRegistrationCounts({});
      return undefined;
    }

    function refreshCounts() {
      loadPublicRegistrationCounts(eventIds)
        .then((counts) => {
          if (active) {
            setRegistrationCounts(counts);
          }
        })
        .catch(() => {
          if (active) {
            setRegistrationCounts({});
          }
        });
    }

    refreshCounts();
    const intervalId = window.setInterval(refreshCounts, 15000);

    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [registerableEvents]);

  useEffect(() => {
    if (!canSeeRegistrants) {
      setShowRegistrantNames(false);
      return undefined;
    }

    return subscribeToDirectorySettings(
      (settings) => setShowRegistrantNames(Boolean(settings.showEventRegistrantNames)),
      () => setShowRegistrantNames(false)
    );
  }, [canSeeRegistrants]);

  // One listener per opened card, torn down when it closes. Keyed on the sorted
  // id list rather than the object so re-rendering the page does not churn the
  // subscriptions.
  const openRegistrantIds = Object.keys(expandedRegistrants)
    .filter((eventId) => expandedRegistrants[eventId])
    .sort()
    .join(',');

  useEffect(() => {
    if (!openRegistrantIds || !canSeeRegistrants || !showRegistrantNames) {
      return undefined;
    }

    const unsubscribes = openRegistrantIds.split(',').map((eventId) =>
      subscribeToEventRegistrantNames(
        eventId,
        (names) => setRegistrantNames((current) => ({ ...current, [eventId]: names })),
        () => setRegistrantNames((current) => ({ ...current, [eventId]: [] }))
      ));

    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  }, [openRegistrantIds, canSeeRegistrants, showRegistrantNames]);

  function toggleRegistrants(eventId) {
    setExpandedRegistrants((current) => ({
      ...current,
      [eventId]: !current[eventId]
    }));
  }

  function toggleDescription(eventId) {
    setExpandedDescriptions((current) => ({
      ...current,
      [eventId]: !current[eventId]
    }));
  }

  // Collapsed, a row states when it is, what it is, whether a seat is going
  // and how to take one - which is the whole of what a list is for. Everything
  // else about an event is a second question, so it waits behind Details.
  // Register is never behind it: that would put a click in front of the one
  // thing people come here to do.
  function toggleEventDetails(eventId) {
    setExpandedEvents((current) => ({
      ...current,
      [eventId]: !current[eventId]
    }));
  }

  return (
    <section>
      <PageHeader
        eyebrow="Events"
        title="Programs & Activities"
        description="Browse upcoming classes, workshops, retreats, lectures, challenges, and other registerable activities."
      />
      {error ? <p className="form-error">{error}</p> : null}
      {loading ? (
        <div className="empty-state">
          <h2>Loading events</h2>
          <p>Retrieving published events.</p>
        </div>
      ) : null}
      {!loading && !registerableEvents.length ? (
        <div className="empty-state">
          <h2>No published registerable events yet</h2>
          <p>Registerable events will be listed here when they are ready.</p>
        </div>
      ) : null}
      {!loading && registerableEvents.length ? (
        <div className="status-filter-group event-type-filter" aria-label="Event type filters">
          {eventTypeFilters.map((filter) => (
            <button
              className={`status-filter-button${eventTypeFilter === filter.value ? ' active' : ''}`}
              key={filter.value}
              onClick={() => setEventTypeFilter(filter.value)}
              type="button"
            >
              {filter.label} ({eventTypeCounts[filter.value] || 0})
            </button>
          ))}
        </div>
      ) : null}
      {/* Retreats, Lectures, Other and Challenges can each legitimately be
          empty for a season, and a filter button reading (0) used to leave
          nothing but blank page under it. Same wording as the admin list. */}
      {!loading && registerableEvents.length && !filteredEvents.length ? (
        <div className="empty-state compact-empty-state">
          <h2>No matching events</h2>
          <p>Nothing is listed under this type right now. Choose All or another type above.</p>
        </div>
      ) : null}
      <div className="public-event-list">
        {eventGroups.map((group) => (
          <Fragment key={group.key}>
            <h2 className="event-month-heading">
              <span>{group.label}</span>
              <span className="event-month-count">
                {group.events.length} {group.events.length === 1 ? 'activity' : 'activities'}
              </span>
            </h2>
            {group.events.map((event) => {
          const description = event.description || '';
          const descriptionIsLong = description.length > DESCRIPTION_PREVIEW_LENGTH;
          const descriptionExpanded = Boolean(expandedDescriptions[event.id]);
          const registrantsExpanded = Boolean(expandedRegistrants[event.id]);
          const namesForEvent = registrantNames[event.id];
          const counts = registrationCounts[event.id] || {};
          const availability = getRegistrationAvailability(event, counts);
          const registrationStats = getEventRegistrationStats(event, counts);
          const heldCount = Number(counts.held || 0);
          // Derived from the configured dates, not the stored registrationOpen
          // flag, so a passed close date actually reads as closed here.
          const registrationOpen = isRegistrationWindowOpen(event);
          // Go-live transition: the previous system still owns this event.
          const externalRegistrationUrl = getExternalRegistrationUrl(event);
          // A Lecture takes no registrations at all, and neither does a
          // Workshop set to None. Keyed on the stored mode rather than the
          // event type so both are covered by one rule. Seats, availability and
          // an open/closed pill are all answers to a question nobody asked of
          // these events - "Registration closed" in particular reads as though
          // it were once open.
          // A Challenge carries no date and its card already omits the Date
          // row, so it gets no box rather than a TBD one. Retreats show their
          // start date; the full range stays in the card body.
          const dateParts = event.eventType === 'Challenges'
            ? null
            : getEventDateParts(event.date);
          const registrationState = getRegistrationWindowState(event).state;
          const takesRegistrations = Boolean(externalRegistrationUrl)
            || !['disabled', 'not-registrable'].includes(registrationState);
          const availabilityTone = availability.label === 'Unlimited'
            ? availability.tone
            : registrationOpen
              ? availability.tone
              : 'closed';
          const coordinatorContact = coordinatorContacts[event.id];
          const registrationStartDate = getRegistrationStartDate(event);
          const registrationEndDate = getRegistrationEndDate(event);
          const detailsExpanded = Boolean(expandedEvents[event.id]);
          const timeRange = event.eventType === 'Challenges'
            ? ''
            : formatTimeRange(event.startTime, event.endTime);
          const costLabel = event.isPaid
            ? `${formatCurrency(getEventCostOn(event))}${event.cashCheckOnly ? ' (cash/check only)' : ''}`
            : 'No Charge';

          // The tone class goes on the card as well as on the pill: it paints
          // the card's left spine, so a season can be scanned by colour.
          return (
            <article
              className={`public-event-card ${getEventTypeToneClass(getEventTypeLabel(event))}${detailsExpanded ? '' : ' is-collapsed'}`}
              key={event.id}
            >
              <div className="card-kicker">
                {dateParts ? (
                  <span className="event-date-stack" aria-hidden="true">
                    <span className="event-date-stack-month">{dateParts.month}</span>
                    <span className="event-date-stack-day">{dateParts.day}</span>
                    <span className="event-date-stack-year">{dateParts.year}</span>
                  </span>
                ) : null}
                <span className={`event-type-pill ${getEventTypeToneClass(getEventTypeLabel(event))}`}>
                  {getEventTypeLabel(event)}
                </span>
                {takesRegistrations ? (
                  <>
                    {/* Only while registration is actually open. "Seats
                        available" beside "Registration closed" reads as a
                        contradiction, and on a full event "Full - waitlist
                        available" beside it offers a waitlist that is not
                        forming either. Once the window shuts, the only thing
                        worth saying is that it has. */}
                    {externalRegistrationUrl || registrationOpen ? (
                      <strong className={`event-availability-pill ${availabilityTone}`}>
                        {availability.label}
                      </strong>
                    ) : null}
                    <strong
                      className={`event-availability-pill ${externalRegistrationUrl || registrationOpen ? 'open' : 'closed'}`}
                    >
                      {externalRegistrationUrl || registrationOpen
                        ? 'Registration open'
                        : 'Registration closed'}
                    </strong>
                  </>
                ) : null}
              </div>
              <div className="public-event-card-main">
                <h3>{event.title}</h3>
                {detailsExpanded ? null : (
                  <p className="event-row-meta">
                    {event.eventType === 'Challenges' ? null : (
                      <span>{formatEventDateRange(event)}</span>
                    )}
                    {timeRange ? <span>{timeRange}</span> : null}
                    <span>{costLabel}</span>
                  </p>
                )}
                {detailsExpanded && description ? (
                  <div className="event-card-description">
                    <p>{descriptionExpanded ? description : getDescriptionPreview(description)}</p>
                    {descriptionIsLong ? (
                      <button
                        className="text-button event-description-toggle"
                        onClick={() => toggleDescription(event.id)}
                        type="button"
                      >
                        {descriptionExpanded ? 'Hide Description' : 'Show Full Description'}
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {detailsExpanded && takesRegistrations ? (
                <div className="event-registration-pill-row" aria-label="Registration statistics">
                  <span
                    className={`event-registration-pill${registrationStats.primary.tone ? ` ${registrationStats.primary.tone}` : ''}`}
                  >
                    <strong>{registrationStats.primary.value}</strong>
                    {registrationStats.primary.label}
                  </span>
                  {heldCount ? (
                    <span className="event-registration-pill hold">
                      <strong>{heldCount}</strong>
                      Held
                    </span>
                  ) : null}
                  {registrationStats.secondary.map((stat) => (
                    <span
                      className={`event-registration-pill${stat.tone ? ` ${stat.tone}` : ''}`}
                      key={stat.label}
                    >
                      <strong>{stat.value}</strong>
                      {stat.label}
                    </span>
                  ))}
                </div>
                ) : null}
                {detailsExpanded ? (
                <dl>
                  {event.eventType !== 'Challenges' ? (
                    <>
                      <div className="event-card-date">
                        <dt>{event.endDate && event.endDate !== event.date ? 'Dates' : 'Date'}</dt>
                        <dd>{formatEventDateRange(event)}</dd>
                      </div>
                      <div>
                        <dt>Time</dt>
                        <dd>{formatTimeRange(event.startTime, event.endTime)}</dd>
                      </div>
                    </>
                  ) : null}
                  {registrationStartDate || registrationEndDate ? (
                    <div>
                      <dt>Registration Open/Closes</dt>
                      <dd>{formatRegistrationDateRange(event)}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Presenter</dt>
                    <dd>{event.presenter || 'To be announced'}</dd>
                  </div>
                  <div>
                    <dt>Cost</dt>
                    <dd>
                      {event.isPaid
                        ? `${formatCurrency(getEventCostOn(event))}${event.cashCheckOnly ? ' (cash/check only)' : ''}`
                        : 'No Charge'}
                    </dd>
                  </div>
                </dl>
                ) : null}
                {detailsExpanded && canSeeRegistrants && showRegistrantNames && takesRegistrations ? (
                  <div className="event-registrant-panel">
                    <button
                      aria-expanded={registrantsExpanded}
                      className="text-button event-description-toggle"
                      onClick={() => toggleRegistrants(event.id)}
                      type="button"
                    >
                      {registrantsExpanded ? 'Hide Who Is Registered' : 'Show Who Is Registered'}
                    </button>
                    {registrantsExpanded ? (
                      // undefined means the listener has not answered yet; an
                      // empty array means it has, and nobody is registered.
                      namesForEvent === undefined ? (
                        <p className="form-help">Loading...</p>
                      ) : namesForEvent.length ? (
                        <ul className="event-registrant-names">
                          {namesForEvent.map((name) => (
                            <li key={name}>{name}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="form-help">Nobody is registered yet.</p>
                      )
                    ) : null}
                  </div>
                ) : null}
                {detailsExpanded && coordinatorContact ? (
                  <p className="event-coordinator-contact">
                    <strong>For Questions Contact:</strong> {coordinatorContact.name || 'To be announced'}
                    {coordinatorContact.email ? (
                      <>
                        {' '}
                        <a href={`mailto:${coordinatorContact.email}`}>{coordinatorContact.email}</a>
                      </>
                    ) : null}
                  </p>
                ) : null}
              </div>
              {detailsExpanded ? (
                <div className="public-event-card-thumbnail">
                  <EventImageCarousel
                    altText={`${event.title} thumbnail`}
                    eventType={event.eventType}
                    imageUrls={event.imageUrls}
                  />
                </div>
              ) : null}
              <div className="public-event-card-actions">
                <button
                  aria-expanded={detailsExpanded}
                  className="button-link secondary-action"
                  type="button"
                  onClick={() => toggleEventDetails(event.id)}
                >
                  {detailsExpanded ? 'Hide Details' : 'Details'}
                </button>
                {detailsExpanded ? listEventDocuments(event).map((eventDocument) => (
                  <button
                    className="button-link secondary-action"
                    key={eventDocument.kind}
                    type="button"
                    onClick={(clickEvent) =>
                      openDocumentPopup(event, eventDocument, clickEvent.currentTarget)
                    }
                  >
                    View, print, or save {eventDocument.title}
                  </button>
                )) : null}
                {detailsExpanded ? (
                  <button
                    className="button-link secondary-action"
                    type="button"
                    onClick={() => openEventPrintView(event)}
                  >
                    Print the {getEventTypeLabel(event)}
                  </button>
                ) : null}
                {isRoleMailbox ? null : externalRegistrationUrl ? (
                  <a
                    className="button-link public-event-register-action"
                    href={externalRegistrationUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    Register
                  </a>
                ) : registrationOpen ? (
                  <Link
                    className="button-link public-event-register-action"
                    to={`/register?eventId=${event.id}`}
                  >
                    {availability.isFull ? 'Join Waitlist' : 'Register'}
                  </Link>
                ) : null}
              </div>
            </article>
          );
            })}
          </Fragment>
        ))}
      </div>
    </section>
  );
}

// primary is the one-glance "is there a seat?" number; secondary is the
// Capacity/Registered/Pending Payment/Waitlisted breakdown - both are shown
// together now, but kept as separate groups since primary alone still drives
// the availability pill in the card header above.
function getEventRegistrationStats(event, counts = {}) {
  // Signups the coordinator typed into the event's sheet are shown as part of
  // Registered rather than as a line of their own. A member has no use for the
  // distinction between signing up here and signing up at the door, and a card
  // reading "Registered 2" beside "Open Seats 10" of 20 reads as a fault in
  // the page. The admin list keeps the two apart, where the difference is
  // somebody's job - see EventList.jsx.
  const manualSignups = Number(counts.manualSignups || 0);
  const registered = Number(counts.registered || 0) + manualSignups;
  const pendingPayment = Number(counts.pendingPayment || 0);
  const waitlisted = Number(counts.waitlisted || 0);

  if (event.capacityUnlimited) {
    return {
      primary: { label: 'Open Seats', value: 'Unlimited', tone: 'open' },
      secondary: [
        { label: 'Capacity', value: 'Unlimited' },
        { label: 'Registered', value: String(registered), tone: registered ? 'active' : '' },
        { label: 'Pending Payment', value: String(pendingPayment), tone: pendingPayment ? 'waitlist' : '' },
        { label: 'Waitlisted', value: String(waitlisted), tone: waitlisted ? 'waitlist' : '' }
      ]
    };
  }

  const capacity = Number(event.capacity || 0);
  const held = Number(counts.held || 0);
  const openSeats = capacity ? Math.max(capacity - registered - pendingPayment - held, 0) : null;

  return {
    primary: {
      label: 'Open Seats',
      value: openSeats === null ? 'N/A' : String(openSeats),
      tone: openSeats === 0 && capacity ? 'full' : 'open'
    },
    secondary: [
      { label: 'Capacity', value: capacity ? String(capacity) : 'Not Set' },
      { label: 'Registered', value: String(registered), tone: registered ? 'active' : '' },
      { label: 'Pending Payment', value: String(pendingPayment), tone: pendingPayment ? 'waitlist' : '' },
      { label: 'Waitlisted', value: String(waitlisted), tone: waitlisted ? 'waitlist' : '' }
    ]
  };
}

export default EventsPage;
