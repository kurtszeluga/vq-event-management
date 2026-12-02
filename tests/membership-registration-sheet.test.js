import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MEMBERSHIP_ADDRESS_HEADERS,
  MEMBERSHIP_ANSWER_HEADERS,
  MEMBERSHIP_REGISTRATION_SHEET_HEADERS,
  REGISTRATION_SHEET_HEADERS,
  buildRegistrationSheetRow,
  buildRegistrationSheetUpdate,
  getRegistrationIdColumnIndex,
  getRegistrationSheetHeaders,
  realignExistingGrid
} from '../shared/eventRegistrationSheet.js';

const MEMBERSHIP_EVENT = { eventType: 'Membership' };
const CLASS_EVENT = { eventType: 'Class (Half Day)' };

const MEMBERSHIP_REGISTRATION = {
  amountDue: 25,
  membershipAddress: {
    city: 'Knoxville',
    country: 'United States',
    postalCode: '37902',
    state: 'TN',
    street: '12  Market   Square'
  },
  amountPaid: 25,
  email: 'ada@example.com',
  membershipPhoneType: 'cell',
  membershipRenewalType: 'renewing',
  membershipSkills: 'Longarm   quilting\nand binding',
  membershipVeteran: 'yes',
  name: 'Ada Lovelace',
  paymentStatus: 'Paid',
  phone: '(865) 555-0100',
  registrationDate: '2026-08-02T15:00:00.000Z',
  registrationId: 'reg-1',
  status: 'Registered'
};

test('every other event type keeps the exact eleven-column header it already had', () => {
  // The guarantee this file exists for. Widening the shared header would shift
  // every coordinator's hand-added columns four places on the next sync and
  // overwrite the first four of them, on every existing sheet at once.
  assert.deepEqual(getRegistrationSheetHeaders(CLASS_EVENT), REGISTRATION_SHEET_HEADERS);
  assert.deepEqual(getRegistrationSheetHeaders(null), REGISTRATION_SHEET_HEADERS);
  assert.equal(REGISTRATION_SHEET_HEADERS.length, 11);
});

test('a membership sheet carries the four answers beside Phone, then the address', () => {
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);

  assert.deepEqual(headers, MEMBERSHIP_REGISTRATION_SHEET_HEADERS);
  assert.equal(
    headers.length,
    REGISTRATION_SHEET_HEADERS.length
      + MEMBERSHIP_ANSWER_HEADERS.length
      + MEMBERSHIP_ADDRESS_HEADERS.length
  );
  assert.deepEqual(
    headers.slice(headers.indexOf('Phone') + 1, headers.indexOf('Phone') + 5),
    MEMBERSHIP_ANSWER_HEADERS
  );
  assert.deepEqual(
    headers.slice(headers.indexOf('Phone') + 5, headers.indexOf('Phone') + 9),
    MEMBERSHIP_ADDRESS_HEADERS
  );
  // The address columns stay inside the app's own region, ahead of
  // Registered - everything from the last app column rightwards belongs to the
  // coordinator.
  assert.ok(headers.indexOf('ZIP') < headers.indexOf('Registered'));
  // Registration ID stays last, so the rule that identifies an app-written row
  // still reads "the final app column".
  assert.equal(headers[headers.length - 1], 'Registration ID');
});

test('the registration id column index is derived, not assumed', () => {
  assert.equal(getRegistrationIdColumnIndex(REGISTRATION_SHEET_HEADERS), 10);
  assert.equal(getRegistrationIdColumnIndex(MEMBERSHIP_REGISTRATION_SHEET_HEADERS), 18);
});

test('a membership row writes the answers as their labels, not their stored values', () => {
  const row = buildRegistrationSheetRow(MEMBERSHIP_REGISTRATION, { event: MEMBERSHIP_EVENT });
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);

  assert.equal(row.length, headers.length);
  assert.equal(row[headers.indexOf('Phone Type')], 'Cell Phone (Mobile)');
  assert.equal(row[headers.indexOf('New Or Renewing')], 'Renewing Membership');
  assert.equal(row[headers.indexOf('Veteran')], 'Yes');
  // Collapsed, because a newline inside a cell makes the row unreadable in the
  // sheet's default row height.
  assert.equal(row[headers.indexOf('Skills To Share')], 'Longarm quilting and binding');
});

test('a membership row carries the address the coordinator posts to', () => {
  const row = buildRegistrationSheetRow(MEMBERSHIP_REGISTRATION, { event: MEMBERSHIP_EVENT });
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);

  assert.equal(row[headers.indexOf('Street')], '12 Market Square');
  assert.equal(row[headers.indexOf('City')], 'Knoxville');
  assert.equal(row[headers.indexOf('State')], 'TN');
  assert.equal(row[headers.indexOf('ZIP')], '37902');
});

test('a membership row with no address on it is still the full width', () => {
  // What a registration looks like when the member has no profile, or their
  // profile has never carried an address. A short row would put Registered,
  // Status and the amounts in the wrong columns.
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);
  const row = buildRegistrationSheetRow(
    { ...MEMBERSHIP_REGISTRATION, membershipAddress: null },
    { event: MEMBERSHIP_EVENT }
  );

  assert.equal(row.length, headers.length);
  assert.equal(row[headers.indexOf('Street')], '');
  assert.equal(row[headers.indexOf('ZIP')], '');
  assert.equal(row[headers.indexOf('Status')], 'Registered');
  assert.equal(row[getRegistrationIdColumnIndex(headers)], 'reg-1');
});

test('a non-membership row is byte-for-byte what it was before', () => {
  const classRegistration = { ...MEMBERSHIP_REGISTRATION };
  const withEvent = buildRegistrationSheetRow(classRegistration, { event: CLASS_EVENT });
  const withoutEvent = buildRegistrationSheetRow(classRegistration);

  assert.deepEqual(withEvent, withoutEvent);
  assert.equal(withEvent.length, REGISTRATION_SHEET_HEADERS.length);
  // The membership answers are on the registration record but must not appear.
  assert.ok(!withEvent.includes('Cell Phone (Mobile)'));
  // Nor the address: a class sheet is eleven columns wide and the coordinator's
  // own columns start immediately after them.
  assert.ok(!withEvent.includes('Knoxville'));
});

test("a coordinator's own columns survive a membership sync at the wider offset", () => {
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);
  const existingRow = [...headers.map(() => '')];

  existingRow[getRegistrationIdColumnIndex(headers)] = 'reg-1';

  const existingValues = [
    [...headers, 'Called?'],
    [...existingRow, 'yes']
  ];
  const update = buildRegistrationSheetUpdate({
    event: MEMBERSHIP_EVENT,
    existingValues,
    registrations: [MEMBERSHIP_REGISTRATION]
  });

  assert.equal(update.columnCount, headers.length);
  assert.equal(update.extraColumnCount, 1);
  assert.deepEqual(update.extraValues, [['Called?'], ['yes']]);
  assert.equal(update.manualRowCount, 0);
  assert.equal(update.registrationRowCount, 1);
});

test('a walk-in typed into a membership sheet is still recognised as the coordinator\'s', () => {
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);
  const typedRow = headers.map(() => '');

  typedRow[0] = 'Grace Hopper';
  typedRow[headers.indexOf('Phone Type')] = 'Home Phone';

  const update = buildRegistrationSheetUpdate({
    event: MEMBERSHIP_EVENT,
    existingValues: [headers, typedRow],
    registrations: []
  });

  assert.equal(update.manualRowCount, 1);
  assert.equal(update.gridValues[1][0], 'Grace Hopper');
});

test('the update reports the width it wrote, so the clear cannot overreach', () => {
  // The clear range is built from columnCount. Reporting the narrow width on a
  // membership sheet would leave four columns of a shrunken list behind; the
  // wide width on a class sheet would clear into a coordinator's columns.
  assert.equal(
    buildRegistrationSheetUpdate({ event: MEMBERSHIP_EVENT, registrations: [] }).columnCount,
    19
  );
  assert.equal(
    buildRegistrationSheetUpdate({ event: CLASS_EVENT, registrations: [] }).columnCount,
    11
  );
  assert.equal(buildRegistrationSheetUpdate({ registrations: [] }).columnCount, 11);
});


// The layout change itself: the guild's membership sheet was written with
// fifteen columns, and is still sitting in Drive that way.
const OLD_MEMBERSHIP_HEADERS = [
  'Name',
  'Email',
  'Phone',
  'Phone Type',
  'New Or Renewing',
  'Veteran',
  'Skills To Share',
  'Registered',
  'Status',
  'Payment Status',
  'Payment Method',
  'Amount Due',
  'Amount Paid',
  'Notes',
  'Registration ID'
];

test('a membership sheet written before the address columns is not read one place to the left', () => {
  // Without realignment the id lands in a column that is no longer the id
  // column, so every row the app wrote looks hand-typed and comes back
  // appended below the rewrite as a duplicate.
  const oldRow = OLD_MEMBERSHIP_HEADERS.map(() => '');

  oldRow[OLD_MEMBERSHIP_HEADERS.indexOf('Name')] = 'Ada Lovelace';
  oldRow[OLD_MEMBERSHIP_HEADERS.indexOf('Registration ID')] = 'reg-1';

  const update = buildRegistrationSheetUpdate({
    event: MEMBERSHIP_EVENT,
    existingValues: [
      [...OLD_MEMBERSHIP_HEADERS, 'Called?'],
      [...oldRow, 'yes']
    ],
    registrations: [MEMBERSHIP_REGISTRATION]
  });

  assert.equal(update.manualRowCount, 0);
  assert.equal(update.registrationRowCount, 1);
  assert.equal(update.rowCount, 2);
  // And the coordinator's own column still follows its registrant across the
  // change, at the new offset.
  assert.deepEqual(update.extraValues, [['Called?'], ['yes']]);
});

test('a walk-in typed into the old layout keeps its cells under the right headings', () => {
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);
  const oldRow = OLD_MEMBERSHIP_HEADERS.map(() => '');

  oldRow[OLD_MEMBERSHIP_HEADERS.indexOf('Name')] = 'Grace Hopper';
  oldRow[OLD_MEMBERSHIP_HEADERS.indexOf('Notes')] = 'Paid at the door';
  oldRow[OLD_MEMBERSHIP_HEADERS.indexOf('Status')] = 'Registered';

  const update = buildRegistrationSheetUpdate({
    event: MEMBERSHIP_EVENT,
    existingValues: [OLD_MEMBERSHIP_HEADERS, oldRow],
    registrations: []
  });
  const [, written] = update.gridValues;

  assert.equal(update.manualRowCount, 1);
  assert.equal(written.length, headers.length);
  assert.equal(written[headers.indexOf('Name')], 'Grace Hopper');
  assert.equal(written[headers.indexOf('Notes')], 'Paid at the door');
  assert.equal(written[headers.indexOf('Status')], 'Registered');
  assert.equal(written[headers.indexOf('Street')], '');
});

test('the header row is rewritten to the current columns', () => {
  const update = buildRegistrationSheetUpdate({
    event: MEMBERSHIP_EVENT,
    existingValues: [OLD_MEMBERSHIP_HEADERS],
    registrations: []
  });

  assert.deepEqual(update.gridValues[0], MEMBERSHIP_REGISTRATION_SHEET_HEADERS);
});

test('a sheet already in the current layout is read exactly as before', () => {
  // The realignment must be invisible in the ordinary case: a matching header
  // means the rows are taken at face value, blank cells included.
  const headers = getRegistrationSheetHeaders(MEMBERSHIP_EVENT);
  const row = headers.map(() => '');

  row[getRegistrationIdColumnIndex(headers)] = 'reg-1';

  assert.deepEqual(
    realignExistingGrid([headers, row], headers),
    [headers, row]
  );
  assert.deepEqual(
    realignExistingGrid([REGISTRATION_SHEET_HEADERS], REGISTRATION_SHEET_HEADERS),
    [REGISTRATION_SHEET_HEADERS]
  );
  assert.deepEqual(realignExistingGrid([], headers), []);
});

test('a header row nobody can recognise is left alone rather than guessed at', () => {
  const scrambled = [['Who', 'What'], ['Ada', 'Member']];

  assert.deepEqual(
    realignExistingGrid(scrambled, getRegistrationSheetHeaders(MEMBERSHIP_EVENT)),
    scrambled
  );
});
