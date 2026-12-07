import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Same constraint as godaddy-feed-summary.test.js: the embed is a standalone
// IIFE that touches `document` as soon as it runs, so the pure helpers are
// lifted out of the source and compiled on their own.
//
// The seat figures on these cards are the ones guild members plan around, and
// this file keeps its OWN copy of the seat arithmetic - the server's numbers
// are in the payload but the card recomputes them. That duplication is why
// hand-entered sheet signups were counted everywhere in the app and still not
// here, which is exactly what this test exists to catch.

const SOURCE = readFileSync(new URL('../public/godaddy-event-feed.js', import.meta.url), 'utf8');

function extractBlock(startPattern, closer = '\n  }') {
  const start = SOURCE.indexOf(startPattern);

  assert.notEqual(start, -1, `expected to find ${startPattern} in the embed`);

  const end = SOURCE.indexOf(closer, start);

  assert.notEqual(end, -1, `expected ${startPattern} to be closed`);

  return SOURCE.slice(start, end + closer.length);
}

const helpers = `
  ${extractBlock('function getRegisteredCount(')}
  ${extractBlock('function getRegistrationAvailability(')}
  ${extractBlock('function getRegistrationStats(')}
`;
const getRegisteredCount = new Function(`${helpers}\n  return getRegisteredCount;`)();
const getRegistrationAvailability = new Function(`${helpers}\n  return getRegistrationAvailability;`)();
const getRegistrationStats = new Function(`${helpers}\n  return getRegistrationStats;`)();

// The seat meter is the figure row members actually read on the card, so it
// is exercised through its own markup rather than trusted to share the stats
// row's arithmetic - it keeps a third copy of the sum.
const buildSeatMeterMarkup = new Function(`
  const SEAT_METER_MAX_SEGMENTS = 30;
  ${extractBlock('function escapeHtml(')}
  ${extractBlock('function getRegisteredCount(')}
  ${extractBlock('function buildSeatSegmentsMarkup(')}
  ${extractBlock('function buildSeatMeterMarkup(')}
  return buildSeatMeterMarkup;
`)();

function seatFigures(event) {
  return buildSeatMeterMarkup(event)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function statValue(event, label) {
  return getRegistrationStats(event).find((stat) => stat.label === label)?.value;
}

test('the feed card counts hand-entered sheet signups as registered', () => {
  // The event that found this: twenty seats, two online, eight at the door.
  // The card read Registered 2, Open Seats 18.
  const event = { capacity: 20, manualSignupCount: 8, registeredCount: 2 };

  assert.equal(getRegisteredCount(event), 10);
  assert.equal(statValue(event, 'Registered'), '10');
  assert.equal(statValue(event, 'Open Seats'), '10');
});

test('the feed card fills an event whose last seats went at the door', () => {
  const event = { capacity: 10, manualSignupCount: 8, registeredCount: 2 };

  assert.equal(getRegistrationAvailability(event).isFull, true);
  assert.equal(getRegistrationAvailability(event).label, 'Full - waitlist available');
  // The open-seats pill becomes the waitlist pill at zero.
  assert.equal(statValue(event, 'Waitlist Available'), '0');
});

test('an event with no sheet signups is counted exactly as before', () => {
  const event = {
    capacity: 20, heldCount: 1, pendingPaymentCount: 2, registeredCount: 5
  };

  assert.equal(getRegisteredCount(event), 5);
  assert.equal(statValue(event, 'Open Seats'), '12');
  assert.equal(getRegistrationAvailability(event).isFull, false);
});

test('a nonsense sheet count cannot take seats off a feed card', () => {
  assert.equal(getRegisteredCount({ manualSignupCount: -5, registeredCount: 2 }), 2);
  assert.equal(getRegisteredCount({ manualSignupCount: 'eight', registeredCount: 2 }), 2);
  assert.equal(getRegisteredCount({ manualSignupCount: 2.7, registeredCount: 2 }), 4);
});

test('an unlimited event still reports its registered total with the door signups in it', () => {
  const event = { capacityUnlimited: true, manualSignupCount: 6, registeredCount: 3 };

  assert.equal(getRegistrationAvailability(event).isFull, false);
  assert.equal(statValue(event, 'Registered'), '9');
  assert.equal(statValue(event, 'Capacity'), 'Unlimited');
});

test('the seat meter shows the door signups in its registered and open figures', () => {
  const figures = seatFigures({ capacity: 20, manualSignupCount: 8, registeredCount: 2 });

  assert.equal(figures, '20 capacity 10 registered 10 open');
});

test('the seat meter calls the event full when the sheet rows take the last seat', () => {
  const figures = seatFigures({ capacity: 10, manualSignupCount: 8, registeredCount: 2 });

  assert.equal(figures, '10 capacity 10 registered 0 open - waitlist available');
});
