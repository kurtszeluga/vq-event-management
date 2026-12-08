import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GUILD_TIME_ZONE,
  getGuildDateTimeLocalValue
} from '../shared/registrationWindow.js';

// Every case below is one the old browser-clock version got wrong, which is
// the point: a test run on a machine already in Eastern cannot tell the two
// implementations apart, so it has to pin instants where the guild's date
// and UTC's date differ.

test('an evening in Eastern is still today, not tomorrow in UTC', () => {
  // 2026-12-07 20:30 Eastern is 2026-12-08 01:30 UTC. This is the exact
  // failure CI reported: the stamp read 2026-12-08.
  const instant = new Date('2026-12-08T01:30:00Z');
  assert.equal(getGuildDateTimeLocalValue(instant), '2026-12-07T20:30');
});

test('an early morning in Eastern shares its date with UTC', () => {
  const instant = new Date('2026-12-07T14:00:00Z');
  assert.equal(getGuildDateTimeLocalValue(instant), '2026-12-07T09:00');
});

test('midnight Eastern is 00, never 24', () => {
  // Some engines spell midnight "24" under hour12: false, which would write
  // an hour no date input accepts.
  const instant = new Date('2026-12-07T05:00:00Z');
  assert.equal(getGuildDateTimeLocalValue(instant), '2026-12-07T00:00');
});

test('daylight saving is followed, not a fixed offset', () => {
  // July is EDT (-4). A hard-coded -5 would read 10:00 here.
  const instant = new Date('2026-07-15T15:00:00Z');
  assert.equal(getGuildDateTimeLocalValue(instant), '2026-07-15T11:00');
});

test('the hour before the autumn clock change is still handled', () => {
  // 2026-11-01 05:30 UTC is 01:30 EDT, before the fall back.
  const instant = new Date('2026-11-01T05:30:00Z');
  assert.equal(getGuildDateTimeLocalValue(instant), '2026-11-01T01:30');
});

test('the result is shaped for a datetime-local input', () => {
  assert.match(getGuildDateTimeLocalValue(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
});

test('an unusable date gives an empty string rather than NaN', () => {
  assert.equal(getGuildDateTimeLocalValue(new Date('nonsense')), '');
});

test('the guild zone is the default and Eastern', () => {
  assert.equal(GUILD_TIME_ZONE, 'America/New_York');
  const instant = new Date('2026-12-08T01:30:00Z');
  assert.equal(
    getGuildDateTimeLocalValue(instant),
    getGuildDateTimeLocalValue(instant, 'America/New_York')
  );
});
