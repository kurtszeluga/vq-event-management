// The Google Sheet projection of an event's registrations: which events get a
// sheet, what the columns are, and how a registration becomes a row. Shared by
// the browser and the Vercel functions so the two cannot disagree about it -
// keep this module free of Node-only dependencies.
//
// Only the projection lives here. Talking to Google is api/_lib/google-sheets.js
// (it needs node:crypto to sign the service-account assertion, so src/ cannot
// import it) and the orchestration is api/_lib/event-registration-sheet.js.

import {
  GUILD_TIME_ZONE,
  NON_REGISTRABLE_EVENT_TYPES,
  REGISTRATION_WINDOW_MODES
} from './registrationWindow.js';
import { isMembershipEvent, toGuildTimestampMillis } from './membershipDues.js';
import {
  getMembershipPhoneTypeLabel,
  getMembershipRenewalTypeLabel,
  getMembershipVeteranLabel
} from './membershipQuestions.js';

// The coordinator's working list, so it carries more than the member-visible
// name list does: this sheet lives in the guild's own Drive, shared with the
// people already trusted with the registration table.
//
// Registration ID is last and not first. It is the column that lets a
// coordinator match a row back to the app when a name is ambiguous, but nobody
// reads it first, so it sits out of the way at the end.
export const REGISTRATION_SHEET_HEADERS = [
  'Name',
  'Email',
  'Phone',
  'Registered',
  'Status',
  'Payment Status',
  'Payment Method',
  'Amount Due',
  'Amount Paid',
  'Notes',
  'Registration ID'
];

// Which column tells an app-written row from a hand-typed one. A row the sync
// wrote always carries the registration's id here; a coordinator adding a
// walk-in at the door has no id to type, so a blank in this column is the
// signal that the row is theirs and must survive the rewrite.
export const REGISTRATION_ID_COLUMN_INDEX = REGISTRATION_SHEET_HEADERS.indexOf('Registration ID');

// The four answers a Membership signup collects, as columns. They sit beside
// Phone because that is where the reader already is - Phone Type qualifies the
// number in the cell to its left.
//
// Membership sheets ONLY. Adding these to REGISTRATION_SHEET_HEADERS would
// widen the app's region on every event's sheet, and everything from that
// region rightwards belongs to the coordinator: every hand-added column on
// every existing sheet would shift four places on the next sync, and the first
// four would be overwritten. A second header set leaves those sheets untouched.
export const MEMBERSHIP_ANSWER_HEADERS = [
  'Phone Type',
  'New Or Renewing',
  'Veteran',
  'Skills To Share'
];

// The member's mailing address, which the membership coordinator needs in
// order to post to the people who have joined. Membership sheets only, for the
// same reason as the answers above.
//
// Four columns rather than one made-up line, because the coordinator sorts and
// mail-merges from this - a single 'Address' cell cannot be sorted by ZIP or
// fed to a label template without being taken apart again. Country is left
// out: the guild is a local one, every address collected so far is a US one,
// and the column would be the same word in every row.
//
// Unlike the four answers, this is NOT stored on the registration. It is read
// from the member's profile at sync time - see attachMembershipAddresses in
// api/_lib/event-registration-sheet.js - so the sheet carries where the member
// lives now rather than where they lived when they joined, which is the whole
// point of having it. That also means it fills in for the memberships already
// taken, with no backfill.
export const MEMBERSHIP_ADDRESS_HEADERS = [
  'Street',
  'City',
  'State',
  'ZIP'
];

export const MEMBERSHIP_REGISTRATION_SHEET_HEADERS = (() => {
  const phoneIndex = REGISTRATION_SHEET_HEADERS.indexOf('Phone');

  return [
    ...REGISTRATION_SHEET_HEADERS.slice(0, phoneIndex + 1),
    ...MEMBERSHIP_ANSWER_HEADERS,
    ...MEMBERSHIP_ADDRESS_HEADERS,
    ...REGISTRATION_SHEET_HEADERS.slice(phoneIndex + 1)
  ];
})();

// Which header set an event's sheet uses. Everything downstream - the column
// count, where the coordinator's own columns begin, which cell holds the
// registration id - is derived from the answer, so this is the only place that
// decides it.
export function getRegistrationSheetHeaders(event) {
  return isMembershipEvent(event)
    ? MEMBERSHIP_REGISTRATION_SHEET_HEADERS
    : REGISTRATION_SHEET_HEADERS;
}

// Derived per header set rather than read from the module constant: the id
// column sits further right on a membership sheet, and a row read at the wrong
// index is a row the sync mistakes for a coordinator's walk-in.
export function getRegistrationIdColumnIndex(headers = REGISTRATION_SHEET_HEADERS) {
  return headers.indexOf('Registration ID');
}

function hasContent(cell) {
  return String(cell ?? '').trim() !== '';
}

// Sheets truncates trailing empty cells, so a row typed into the first two
// columns comes back with a length of 2. Padding first means the Registration
// ID cell can be read by index without every caller checking the length.
function padRow(row, columnCount) {
  const padded = Array.isArray(row) ? row.slice(0, columnCount) : [];

  while (padded.length < columnCount) {
    padded.push('');
  }

  return padded;
}

// How wide the app's own part of the grid is. Everything from here rightwards
// belongs to the coordinator.
export const REGISTRATION_SHEET_COLUMN_COUNT = REGISTRATION_SHEET_HEADERS.length;

// Trailing blanks trimmed, so a coordinator's one-column note does not make
// every row 15 cells wide just because Sheets padded the row it came in on.
function extraPartOf(row, columnCount = REGISTRATION_SHEET_COLUMN_COUNT) {
  const extras = Array.isArray(row) ? row.slice(columnCount) : [];

  while (extras.length && !hasContent(extras[extras.length - 1])) {
    extras.pop();
  }

  return extras;
}

// Reads the sheet as it stands and sorts it into the three things a rewrite has
// to put back.
//
// `existingValues` is the whole grid INCLUDING the header row at index 0 - the
// header's own extra cells are a coordinator's column headings ("Brought
// food?", "Called?") and have to survive too.
//
//   extrasById  - the coordinator's columns for a row the app wrote, keyed by
//                 the registration id in that row. Keyed rather than kept by
//                 position because rows reorder on every sync: newest-first
//                 means a new registration pushes everything down one, and a
//                 note held by position would end up describing a stranger.
//   manualRows  - rows the coordinator typed in full, for someone who
//                 registered at the door. Recognised by a blank Registration
//                 ID; these travel as a unit, grid cells and extras together.
//   headerExtras - the header row's own extra cells.
//
// A row with nothing anywhere is a spacer and is dropped; carrying it would
// grow a tail of blank rows that never stops. A row with nothing in the app's
// columns but something in a coordinator's column is kept as a manual row, so
// a stray note is not thrown away just because its row has no name on it.
export function partitionExistingGrid(existingValues = [], options = {}) {
  const { headers = REGISTRATION_SHEET_HEADERS } = options;
  const columnCount = headers.length;
  const idColumnIndex = getRegistrationIdColumnIndex(headers);
  const rows = realignExistingGrid(existingValues, headers);
  const extrasById = new Map();
  const manualRows = [];

  rows.slice(1).forEach((row) => {
    const grid = padRow(row, columnCount);
    const extras = extraPartOf(row, columnCount);
    const registrationId = String(grid[idColumnIndex] ?? '').trim();

    if (registrationId) {
      if (extras.length) {
        extrasById.set(registrationId, extras);
      }

      return;
    }

    if (grid.some(hasContent) || extras.length) {
      manualRows.push({ extras, grid });
    }
  });

  return { extrasById, headerExtras: extraPartOf(rows[0], columnCount), manualRows };
}

// Reads a sheet that was written with an EARLIER set of columns through its
// own header row, and hands back the same grid laid out in today's columns.
//
// This is what makes it safe to add a column. A sheet already in Drive has the
// old header in row 1 and the old positions in every row below it, so without
// this the first sync after a column is added reads every cell one place to
// the left of where it thinks it is: the Registration ID lands in some other
// column, so every row the app itself wrote looks like a blank id - a
// coordinator's hand-typed walk-in - and comes back appended below the rewrite
// as a garbled duplicate of itself, with the coordinator's own columns read as
// part of the app's region and overwritten.
//
// Matching is by header NAME, which is the only thing stable across the
// change. Where the sheet's own app region ends is taken from its 'Registration
// ID' heading, because that column is last by construction - everything to its
// right is the coordinator's and is carried across untouched.
//
// Returns the grid unchanged, cheaply, in every ordinary case: a sheet whose
// header already matches, an empty sheet, or one whose header row has been
// renamed past recognition (which falls back to the old behaviour rather than
// guessing).
export function realignExistingGrid(existingValues = [], headers = REGISTRATION_SHEET_HEADERS) {
  const rows = Array.isArray(existingValues) ? existingValues : [];
  const sheetHeaders = Array.isArray(rows[0])
    ? rows[0].map((cell) => String(cell ?? '').trim())
    : [];
  const sheetIdIndex = sheetHeaders.indexOf('Registration ID');

  // Unrecognisable, or already the width we are about to write.
  if (sheetIdIndex === -1 || sheetIdIndex === headers.length - 1) {
    return rows;
  }

  const sheetColumnCount = sheetIdIndex + 1;
  // Where each of the sheet's own app columns belongs now. A heading this
  // version no longer has maps nowhere and its cells are dropped, which is
  // what should happen to a column that has been retired.
  const movedTo = sheetHeaders
    .slice(0, sheetColumnCount)
    .map((heading) => headers.indexOf(heading));

  return [
    [...headers, ...extraPartOf(rows[0], sheetColumnCount)],
    ...rows.slice(1).map((row) => {
      const source = padRow(row, sheetColumnCount);
      const realigned = new Array(headers.length).fill('');

      movedTo.forEach((target, index) => {
        if (target !== -1) {
          realigned[target] = source[index];
        }
      });

      return [...realigned, ...extraPartOf(row, sheetColumnCount)];
    })
  ];
}

// How many signups a coordinator has typed into the sheet themselves, counted
// off the sheet as it currently stands.
//
// ANY row of theirs counts, by decision rather than by accident: a row with a
// name and nothing else, a row whose member later cancelled, a line of notes
// they left under the table. The coordinator is the one keeping that part of
// the grid, and a rule that counted only the rows this code judged complete
// would open seats they believe are gone - which is the failure that costs a
// member a chair at the event. Over-counting shows up as a seat that has to be
// opened by hand; under-counting shows up on the day.
//
// Takes the WHOLE grid including the sheet's own header row, not just the data
// rows, because partitionExistingGrid realigns against that header - a sheet
// written before a column was added has Registration ID somewhere else, and
// without the realignment every app row there reads as a hand-typed one.
export function countManualSignupRows(existingValues = [], options = {}) {
  const headers = options.headers || getRegistrationSheetHeaders(options.event);

  return partitionExistingGrid(existingValues, { headers }).manualRows.length;
}

// Kept as its own export because the rule it encodes - "a blank Registration
// ID means the row is the coordinator's" - is the one a coordinator is told
// about, and is worth being able to read and test on its own.
export function extractManualRows(dataRows = [], options = {}) {
  const headers = options.headers || getRegistrationSheetHeaders(options.event);

  return partitionExistingGrid([headers, ...dataRows], { headers })
    .manualRows
    .map((row) => row.grid);
}

// Everything a rewrite needs, worked out from the registrations plus the sheet
// as it currently stands. Pure, so the alignment can be tested without Google.
//
// Returns the app's columns and the coordinator's columns as two separate
// rectangles covering the same rows. They are written separately because they
// need different treatment: the app's columns go in as RAW so a registrant
// called "=Bob" is stored and not executed, while the coordinator's columns go
// in as typed so a formula they wrote stays a formula.
export function buildRegistrationSheetUpdate({
  event = null,
  existingValues = [],
  registrations = [],
  timeZone = GUILD_TIME_ZONE
} = {}) {
  const headers = getRegistrationSheetHeaders(event);
  const idColumnIndex = getRegistrationIdColumnIndex(headers);
  const { extrasById, headerExtras, manualRows } = partitionExistingGrid(existingValues, { headers });
  // The id is read back off the row the projection just built rather than
  // threaded alongside it, so there is only one place that decides which cell
  // holds it.
  const syncedRows = buildRegistrationSheetRows(registrations, { event, timeZone }).map((grid) => ({
    extras: extrasById.get(String(grid[idColumnIndex] ?? '').trim()) || [],
    grid
  }));
  const allRows = [
    { extras: headerExtras, grid: headers },
    ...syncedRows,
    ...manualRows
  ];
  const extraColumnCount = allRows.reduce((widest, row) => Math.max(widest, row.extras.length), 0);

  return {
    extraColumnCount,
    // Left empty rather than a rectangle of blanks when the coordinator has
    // added no columns of their own, so the sync can skip that write entirely
    // and never touch cells nobody is using.
    extraValues: extraColumnCount
      ? allRows.map((row) => padRow(row.extras, extraColumnCount))
      : [],
    columnCount: headers.length,
    gridValues: allRows.map((row) => row.grid),
    manualRowCount: manualRows.length,
    registrationRowCount: syncedRows.length,
    rowCount: allRows.length
  };
}

// Every status, cancellations included. The CSV export and the printed list are
// snapshots an admin takes deliberately; this sheet is the standing record, and
// a row that silently disappears when someone cancels is how a coordinator ends
// up phoning a member who already withdrew. A cancelled registrant stays
// visible with 'Cancelled' in the Status column instead.
export function isSheetVisibleRegistration(registration) {
  return Boolean(registration) && Boolean(registration.registrationId || registration.id);
}

// Which events get a sheet at all. Mirrors getRegistrationWindowState's own
// gating minus the dates: a registration-enabled event earns a sheet the moment
// it is set up, well before its window opens, because that is when the
// coordinator wants the link. An event whose window has since closed keeps its
// sheet and keeps syncing.
export function eventTakesRegistrations(event) {
  if (!event) {
    return false;
  }

  if (NON_REGISTRABLE_EVENT_TYPES.includes(event.eventType)) {
    return false;
  }

  return REGISTRATION_WINDOW_MODES.includes(event.registrationMode);
}

// Newlines and runs of spaces are collapsed, because a title typed across two
// lines in the admin form makes the file awkward to find and awkward to link
// to. A slash is deliberately left alone: Drive is not a filesystem and treats
// it as an ordinary character, and real event titles contain them ("Pumpkin
// Time/Turned Edge Machine Applique"), so stripping it would make the sheet
// harder to match to its event rather than easier. It only matters if the file
// is downloaded, where the OS substitutes a character of its own.
//
// The date is appended because a guild runs "Monthly Meeting" twelve times a
// year and a Drive folder full of identically named sheets is useless.
export function buildRegistrationSheetName(event) {
  const title = collapseWhitespace(event?.title || event?.eventType || 'Event').slice(0, 90);
  const date = /^\d{4}-\d{2}-\d{2}/.test(String(event?.date || ''))
    ? String(event.date).slice(0, 10)
    : '';

  return `Registrations - ${title}${date ? ` (${date})` : ''}`;
}

// Newest registration first, so an event that is filling up shows today's
// sign-ups at the top of the sheet without anyone scrolling. Rows with no
// usable date sort last rather than first - an in-flight timestamp is not
// news, it is a record that has not settled yet.
//
// Reverse order means a new registration inserts at row 2 and pushes every
// existing row down one, so nothing in this sheet may depend on a row staying
// where it was. That is exactly why a coordinator's own columns are carried by
// Registration ID and not by position - see partitionExistingGrid. Reordering
// here is therefore safe to change; moving those notes back onto positions
// would not be.
export function buildRegistrationSheetRows(registrations = [], options = {}) {
  const { event = null, timeZone = GUILD_TIME_ZONE } = options;

  return registrations
    .filter(isSheetVisibleRegistration)
    .slice()
    .sort(compareByRegistrationDate)
    .map((registration) => buildRegistrationSheetRow(registration, { event, timeZone }));
}

export function buildRegistrationSheetRow(registration = {}, options = {}) {
  const { event = null, timeZone = GUILD_TIME_ZONE } = options;
  // Labels, not stored values: the coordinator reads this sheet, and 'cell'
  // and 'renewing' are what the app calls those answers, not what the member
  // was asked.
  const membershipCells = isMembershipEvent(event)
    ? [
        getMembershipPhoneTypeLabel(registration.membershipPhoneType),
        getMembershipRenewalTypeLabel(registration.membershipRenewalType),
        getMembershipVeteranLabel(registration.membershipVeteran),
        collapseWhitespace(registration.membershipSkills || ''),
        ...buildMembershipAddressCells(registration.membershipAddress)
      ]
    : [];

  return [
    registration.name || '',
    registration.email || '',
    registration.phone || '',
    ...membershipCells,
    formatSheetDateTime(registration.registrationDate, timeZone),
    registration.status || 'Registered',
    registration.paymentStatus || '',
    registration.paymentMethod || '',
    toSheetNumber(registration.amountDue),
    toSheetNumber(registration.amountPaid),
    collapseWhitespace(registration.paymentNote || ''),
    registration.registrationId || registration.id || ''
  ];
}

// The address cells, in MEMBERSHIP_ADDRESS_HEADERS order.
//
// A registration with nothing attached - a member with no profile, or one
// whose profile has never carried an address - gets four blanks rather than a
// short row, because a row that does not line up with the header puts
// everything after it in the wrong column.
function buildMembershipAddressCells(membershipAddress) {
  const address = membershipAddress || {};

  return [
    collapseWhitespace(address.street || ''),
    collapseWhitespace(address.city || ''),
    collapseWhitespace(address.state || ''),
    collapseWhitespace(address.postalCode || '')
  ];
}

// Numbers go into the sheet as numbers so the Amount columns sum, and a blank
// stays blank rather than becoming 0 - an empty cell reads as "nothing
// recorded", a zero reads as "paid nothing", and for an unpaid registration
// those are different statements.
//
// Note there is no formula-neutralising apostrophe anywhere in this module, as
// there is in registrationCsv.js. A CSV is parsed by whatever opens it, so a
// name beginning with '=' becomes a formula; the Sheets API is told
// valueInputOption RAW by api/_lib/google-sheets.js, which stores the string
// as typed. Change that option and this comment becomes wrong.
function toSheetNumber(value) {
  const amount = Number(value);

  if (!Number.isFinite(amount) || amount === 0) {
    return '';
  }

  return amount;
}

// Firestore hands back a Timestamp server-side, a Timestamp with a different
// prototype in the browser, and an ISO string once a record has been through a
// JSON round trip. All three arrive here.
//
// The reader itself moved to shared/membershipDues.js, which sits below this
// module and needs the same one for the membership year. Kept under this name
// because it is what the sheet's callers and tests ask for.
export function toRegistrationDateMillis(value) {
  return toGuildTimestampMillis(value);
}

// Written as a plain string in guild wall-clock time rather than as a sheet
// date value. A coordinator reads this column; they do not pivot on it, and a
// real date value would arrive in whatever timezone the sheet's own locale
// says, which is not necessarily the guild's.
function formatSheetDateTime(value, timeZone) {
  const millis = toRegistrationDateMillis(value);

  if (millis === null) {
    return '';
  }

  return new Intl.DateTimeFormat('en-US', {
    day: '2-digit',
    hour: '2-digit',
    hour12: true,
    minute: '2-digit',
    month: '2-digit',
    timeZone,
    year: 'numeric'
  }).format(new Date(millis)).replace(',', '');
}

function compareByRegistrationDate(first, second) {
  const firstMillis = toRegistrationDateMillis(first?.registrationDate);
  const secondMillis = toRegistrationDateMillis(second?.registrationDate);

  if (firstMillis === secondMillis) {
    return String(first?.registrationId || '').localeCompare(String(second?.registrationId || ''));
  }

  // Undated rows stay LAST in both orderings, so this pair of checks is not
  // reversed along with the subtraction below. Negating the whole comparator
  // instead would float a record whose timestamp has not settled to the very
  // top of the sheet, which is the opposite of useful.
  if (firstMillis === null) {
    return 1;
  }

  if (secondMillis === null) {
    return -1;
  }

  // Reversed: the most recent registration comes first.
  return secondMillis - firstMillis;
}

function collapseWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}
