import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRegistrationCounts, serializeEvent } from '../api/_lib/public-event-feed.js';

const BASE_EVENT = {
  capacity: 20,
  capacityUnlimited: false,
  date: '2026-08-01',
  eventType: 'Workshop',
  registrationMode: 'none',
  status: 'Published',
  title: 'Test Workshop'
};

test('the GoDaddy feed exposes the full image set and a count alongside the legacy single imageUrl', () => {
  const feedEvent = serializeEvent(
    { ...BASE_EVENT, imageUrls: ['a.jpg', '', 'b.jpg', 'c.jpg'] },
    'https://example.com'
  );

  assert.equal(feedEvent.imageUrl, 'a.jpg');
  assert.deepEqual(feedEvent.imageUrls, ['a.jpg', 'b.jpg', 'c.jpg']);
  assert.equal(feedEvent.imageCount, 3);
});

test('an event with no images reports an empty array and a zero count', () => {
  const feedEvent = serializeEvent({ ...BASE_EVENT }, 'https://example.com');

  assert.equal(feedEvent.imageUrl, '');
  assert.deepEqual(feedEvent.imageUrls, []);
  assert.equal(feedEvent.imageCount, 0);
});

test('the feed publishes an absolute default placeholder image for a type that has one', () => {
  const feedEvent = serializeEvent({ ...BASE_EVENT }, 'https://example.com');

  assert.equal(feedEvent.placeholderImageUrl, 'https://example.com/assets/event-placeholders/workshop.svg');
});

test('the placeholder URL is absolute even when the origin has a trailing slash', () => {
  const feedEvent = serializeEvent({ ...BASE_EVENT }, 'https://example.com/');

  assert.equal(feedEvent.placeholderImageUrl, 'https://example.com/assets/event-placeholders/workshop.svg');
});

test('a business listing takes the placeholder for its business type', () => {
  const longarmEvent = serializeEvent(
    { ...BASE_EVENT, eventType: 'Business Listing', businessType: 'longarm-quilters' },
    'https://example.com'
  );

  assert.equal(
    longarmEvent.placeholderImageUrl,
    'https://example.com/assets/event-placeholders/business-longarm-quilters.svg'
  );
});

test('a business listing with no type, or a type configured beyond the built-ins, falls back to the generic block', () => {
  const untypedEvent = serializeEvent({ ...BASE_EVENT, eventType: 'Business Listing' }, 'https://example.com');
  const customTypeEvent = serializeEvent(
    { ...BASE_EVENT, eventType: 'Business Listing', businessType: 'added-in-configuration' },
    'https://example.com'
  );

  assert.equal(
    untypedEvent.placeholderImageUrl,
    'https://example.com/assets/event-placeholders/business-listing.svg'
  );
  assert.equal(
    customTypeEvent.placeholderImageUrl,
    'https://example.com/assets/event-placeholders/business-listing.svg'
  );
});

// A for-sale item is nearly always photographed, and a decorative stand-in
// would misrepresent what is actually being sold.
test('For Sale still has no default placeholder image', () => {
  const forSaleEvent = serializeEvent({ ...BASE_EVENT, eventType: 'For Sale' }, 'https://example.com');

  assert.equal(forSaleEvent.placeholderImageUrl, '');
});

test('cashCheckOnly passes through the feed so the GoDaddy widget can suppress online payment messaging', () => {
  const cashCheckOnlyEvent = serializeEvent(
    { ...BASE_EVENT, cashCheckOnly: true, cost: 25, isPaid: true },
    'https://example.com'
  );
  const onlineEvent = serializeEvent(
    { ...BASE_EVENT, cashCheckOnly: false, cost: 25, isPaid: true },
    'https://example.com'
  );

  assert.equal(cashCheckOnlyEvent.cashCheckOnly, true);
  assert.equal(onlineEvent.cashCheckOnly, false);
});

// Lectures, and Workshops set to None, take no registrations at all. Seats, an
// availability pill, an open/closed pill and the registration dates are all
// answers to a question nobody asked of them - and "Registration Closed" reads
// as though it had once been open and been missed.
test('an event with no registration mode is published as taking no registrations', () => {
  const feedEvent = serializeEvent(
    { ...BASE_EVENT, eventType: 'Lecture', registrationMode: 'none' },
    'https://example.com'
  );

  assert.equal(feedEvent.takesRegistrations, false);
});

test('a Workshop set to None is published the same way', () => {
  // The rule is the stored mode, not the event type, so this follows for free.
  const feedEvent = serializeEvent(
    { ...BASE_EVENT, eventType: 'Workshop', registrationMode: 'none' },
    'https://example.com'
  );

  assert.equal(feedEvent.takesRegistrations, false);
});

test('an event with a registration window still takes registrations', () => {
  ['now', 'future'].forEach((registrationMode) => {
    const feedEvent = serializeEvent(
      {
        ...BASE_EVENT,
        registrationCloseAt: '2026-07-31T17:00',
        registrationMode,
        registrationOpenAt: '2026-07-01T09:00'
      },
      'https://example.com'
    );

    assert.equal(feedEvent.takesRegistrations, true, registrationMode);
  });
});

test('an event handed to the previous registration system still takes registrations', () => {
  // Go-live transition: it registers people, just not here, so the card keeps
  // its Register action rather than being stripped like a Lecture.
  const feedEvent = serializeEvent(
    {
      ...BASE_EVENT,
      externalRegistrationUrl: 'https://old.example.com/signup',
      registrationMode: 'none'
    },
    'https://example.com'
  );

  assert.equal(feedEvent.takesRegistrations, true);
});

test('hand-entered sheet signups fill an event on the public feed', () => {
  // Two online registrations, eighteen people the coordinator wrote into the
  // sheet at the door. The guild site has to read this as full, or it keeps
  // selling the same twenty seats.
  const feedEvent = serializeEvent(
    { ...BASE_EVENT, registrationMode: 'now', waitlistEnabled: true },
    'https://example.com',
    { manualSignups: 18, registered: 2 }
  );

  assert.equal(feedEvent.registrationIsFull, true);
  assert.equal(feedEvent.registrationAvailability, 'Full - waitlist available');
  // Published separately from registeredCount so a card can explain itself.
  assert.equal(feedEvent.manualSignupCount, 18);
  assert.equal(feedEvent.registeredCount, 2);
});

test('an event with seats left after its sheet signups still reads as open', () => {
  const feedEvent = serializeEvent(
    { ...BASE_EVENT, registrationMode: 'now' },
    'https://example.com',
    { manualSignups: 8, registered: 2 }
  );

  assert.equal(feedEvent.registrationIsFull, false);
  assert.equal(feedEvent.registrationAvailability, 'Seats available');
  assert.equal(feedEvent.manualSignupCount, 8);
});

test('an event with no sheet signups reports a zero rather than nothing', () => {
  const feedEvent = serializeEvent({ ...BASE_EVENT }, 'https://example.com');

  assert.equal(feedEvent.manualSignupCount, 0);
});

// Enough of Firestore to exercise loadRegistrationCounts: two collection
// reads and a getAll of the sheet link documents by id.
function countsDb({ registrations = [], reservations = [], sheetLinks = {} } = {}) {
  const snapshot = (rows) => ({ docs: rows.map((row) => ({ data: () => row })) });

  return {
    collection: (name) => ({
      doc: (id) => ({ id, path: `${name}/${id}` }),
      get: async () => snapshot(name === 'registrations' ? registrations : reservations)
    }),
    getAll: async (...refs) => refs.map((ref) => ({
      data: () => sheetLinks[ref.id],
      exists: Object.prototype.hasOwnProperty.call(sheetLinks, ref.id),
      id: ref.id
    }))
  };
}

test('loadRegistrationCounts reports the hand-entered signups recorded for each event', async () => {
  const counts = await loadRegistrationCounts(
    countsDb({
      registrations: [
        { eventId: 'evt-1', status: 'Registered' },
        { eventId: 'evt-1', status: 'Registered' },
        { eventId: 'evt-2', status: 'Waitlisted' }
      ],
      sheetLinks: {
        'evt-1': { manualRowCount: 8 },
        // A sheet that has only ever held synced rows.
        'evt-2': { manualRowCount: 0 }
      }
    }),
    ['evt-1', 'evt-2', 'evt-3']
  );

  assert.equal(counts['evt-1'].manualSignups, 8);
  assert.equal(counts['evt-1'].registered, 2);
  assert.equal(counts['evt-2'].manualSignups, 0);
  // No sheet document at all - an event whose sheet was never created.
  assert.equal(counts['evt-3'].manualSignups, 0);
});

test('a nonsense manualRowCount cannot take seats away on the listing', async () => {
  const counts = await loadRegistrationCounts(
    countsDb({ sheetLinks: { 'evt-1': { manualRowCount: -4 }, 'evt-2': { manualRowCount: 'eight' } } }),
    ['evt-1', 'evt-2']
  );

  assert.equal(counts['evt-1'].manualSignups, 0);
  assert.equal(counts['evt-2'].manualSignups, 0);
});
