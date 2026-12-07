import { FieldValue } from 'firebase-admin/firestore';
import {
  REGISTRATION_SHEET_COLUMN_COUNT,
  REGISTRATION_SHEET_HEADERS,
  countManualSignupRows,
  getRegistrationSheetHeaders,
  buildRegistrationSheetName,
  buildRegistrationSheetUpdate,
  eventTakesRegistrations
} from '../../shared/eventRegistrationSheet.js';
import { isMembershipEvent } from '../../shared/membershipDues.js';
import {
  GOOGLE_SHEETS_SCOPE,
  addSheet,
  buildA1Range,
  clearValues,
  createSpreadsheetInFolder,
  formatNewSheet,
  getFirstSheetProperties,
  getSpreadsheetFile,
  listSheetProperties,
  readValues,
  renameSpreadsheet,
  toColumnLetter,
  writeValues
} from './google-sheets.js';
import { getGoogleAccessToken } from './google-access-token.js';

// Mirrors each registration-enabled event's registrations into a Google Sheet
// in the guild's Shared Drive, and creates that sheet the first time it is
// needed.
//
// The whole grid is rewritten from the registrations on every sync rather than
// a row being appended. Six places change a registration (four API endpoints,
// the Square webhook, and the waitlist cron), and an append that one of them
// forgot would leave a cancelled member sitting in the sheet as attending with
// nothing to notice it. Rewriting is self-healing: the next change to the event
// corrects whatever the last one got wrong, and a sheet that failed to update
// catches up on its own rather than needing a backfill. This is the same
// reasoning as api/_lib/event-registrant-names.js, which is worth reading
// alongside this.
//
// The one thing a rewrite must not destroy is a row a coordinator typed in
// themselves, for someone who registered at the door rather than online. Those
// are recognised by having no Registration ID and are read back out of the
// sheet and re-appended on every sync - see extractManualRows. Anything the
// coordinator puts in a column to the RIGHT of the grid is never touched,
// because the write and clear ranges stop at the last known column.
//
// Like that module, this one deliberately swallows its own failures. A member
// must never fail to register, and an admin must never fail to cancel someone,
// because Google was unreachable or a folder id was mistyped. Failures are
// recorded on the link document (`lastError`) so the admin UI can say so, and
// the next change to the event retries.
//
// Called AFTER the batch that changed the registration has committed, since it
// reads the state it is mirroring.

const SHEET_TAB_TITLE = 'Registrations';
const SETTINGS_DOCUMENT_ID = 'registrationSheets';
// Derived per sheet rather than fixed at module load: a Membership event's
// sheet carries four more app columns than every other type, so where the
// app's region ends - and where the coordinator's own columns begin - depends
// on the event being written.
function lastGridColumn(columnCount) {
  return toColumnLetter(columnCount - 1);
}

function firstExtraColumn(columnCount) {
  return toColumnLetter(columnCount);
}

// The rightmost column this rewrite touches: the app's own columns, plus
// however many the coordinator has added beside them.
function lastExtraColumn(columnCount, extraColumnCount) {
  return toColumnLetter(columnCount + extraColumnCount - 1);
}

export const DEFAULT_REGISTRATION_SHEET_SETTINGS = {
  driveFolderId: '',
  enableRegistrationSheets: false
};

// Fail closed, the opposite of membership-settings.js. This feature did not
// exist before, so a missing document, a missing field or a malformed value all
// mean "off" - nothing starts writing to Drive until somebody switches it on
// and says which folder to write into.
export function resolveRegistrationSheetSettings(settingsData) {
  const enabled = settingsData?.enableRegistrationSheets;
  const folderId = settingsData?.driveFolderId;

  return {
    driveFolderId: typeof folderId === 'string' ? folderId.trim() : '',
    enableRegistrationSheets: enabled === true
  };
}

export async function getRegistrationSheetSettings(db) {
  const snapshot = await db.collection('appSettings').doc(SETTINGS_DOCUMENT_ID).get();

  return resolveRegistrationSheetSettings(snapshot.exists ? snapshot.data() : null);
}

// A dedicated service account is preferred so the key that can reach the
// guild's Drive is not the same key that can mint Firebase tokens, but falling
// back to the Firebase one means the feature can be switched on by sharing the
// Drive folder with an account that already exists - no second key to create,
// store and rotate.
function getServiceAccountJson() {
  return process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON
    || process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    || '';
}

// Whether the feature is switched on AND has everything it needs to run. Split
// out so admin-manage-event.js can tell an admin why nothing happened instead
// of leaving them looking at an event with no sheet link.
export async function getRegistrationSheetReadiness(db) {
  const settings = await getRegistrationSheetSettings(db);

  if (!settings.enableRegistrationSheets) {
    return { ...settings, ready: false, reason: 'Registration sheets are switched off in Configuration.' };
  }

  if (!settings.driveFolderId) {
    return { ...settings, ready: false, reason: 'No Shared Drive folder ID is set in Configuration.' };
  }

  if (!getServiceAccountJson()) {
    return { ...settings, ready: false, reason: 'No Google service account credentials are configured.' };
  }

  return { ...settings, ready: true, reason: '' };
}

export function registrationSheetRef(db, eventId) {
  return db.collection('eventRegistrationSheets').doc(eventId);
}

// How many seats the coordinator has taken by typing into the sheet, for the
// capacity count. Read live rather than taken from the link document, because
// the recorded figure is only as fresh as the last sync and the question being
// asked here is "may this person have a seat right now".
//
// Never throws, and the fallbacks are chosen so a failure cannot hand out a
// seat that is gone:
//
//   - the feature switched off, or no sheet for this event, is 0. Switching
//     Google Sheets off is therefore the one switch that turns this off too,
//     which is why there is no second one;
//   - a read that fails falls back to the count the last sync recorded. Stale
//     by however long, but it is the best evidence there is, and it is never
//     an invented 0.
//
// Read through the app's own column width so the Registration ID column is
// always in range. A coordinator's own columns to the right are not read: they
// cannot make a row theirs or not, and the narrower range is one less thing to
// get wrong.
//
// Called BEFORE the capacity transaction, never inside one - it is an HTTP
// round trip to Google, and a transaction that retries would make it again.
//
// The read is injectable for the same reason writeRegistrationGrid's client
// is: the fallbacks above are the whole point of this function, and they are
// only worth anything if they can be tested without Google.
export async function getManualSignupCount(db, eventId, {
  readGrid = readSheetGrid
} = {}) {
  if (!eventId) {
    return 0;
  }

  try {
    const readiness = await getRegistrationSheetReadiness(db);

    if (!readiness.ready) {
      return 0;
    }

    const linkSnap = await registrationSheetRef(db, eventId).get();
    const link = linkSnap.exists ? linkSnap.data() : null;

    if (!link?.spreadsheetId) {
      return 0;
    }

    const recorded = toRowCount(link.manualRowCount);

    try {
      const eventSnap = await db.collection('events').doc(eventId).get();
      const headers = getRegistrationSheetHeaders(
        eventSnap.exists ? { eventId, ...eventSnap.data() } : null
      );

      return countManualSignupRows(await readGrid({ headers, link }), { headers });
    } catch (error) {
      console.error('Could not count hand-entered signups; using the last synced count', eventId, error);

      return recorded;
    }
  } catch (error) {
    console.error('Could not count hand-entered signups', eventId, error);

    return 0;
  }
}

async function readSheetGrid({ headers, link }) {
  const accessToken = await getGoogleAccessToken(getServiceAccountJson(), GOOGLE_SHEETS_SCOPE);

  return readValues({
    accessToken,
    range: buildA1Range(
      link.sheetTitle || SHEET_TAB_TITLE,
      'A1',
      toColumnLetter(headers.length - 1)
    ),
    spreadsheetId: link.spreadsheetId
  });
}

function toRowCount(value) {
  const count = Math.trunc(Number(value || 0));

  return Number.isFinite(count) && count > 0 ? count : 0;
}

// Has anybody been in the sheet since the sync last wrote it?
//
// This is the one thing the registration list cannot work out from Firestore:
// the recorded rowCount is what the last sync WROTE, so a row deleted by hand
// leaves the app's own records agreeing with each other and the page claiming
// the sheet is fine. Drive's modifiedTime is the cheap answer - one call, not
// one per row - and the page was previously asserting "up to date" about a
// sheet nothing had read.
//
// Our own write moves modifiedTime too, and it lands a moment BEFORE
// lastSyncedDate (the sheet is written, then the link document). So only a
// modifiedTime comfortably AFTER the recorded sync is somebody else's doing;
// the tolerance absorbs the gap between Google's clock and Firestore's.
//
// Never throws: a failure here must not stop the registration list loading.
const HAND_EDIT_TOLERANCE_MS = 60 * 1000;

export async function getRegistrationSheetState(db, eventId) {
  if (!eventId) {
    return { ok: false };
  }

  try {
    const readiness = await getRegistrationSheetReadiness(db);

    if (!readiness.ready) {
      return { ok: false, reason: readiness.reason };
    }

    const linkSnap = await registrationSheetRef(db, eventId).get();
    const link = linkSnap.exists ? linkSnap.data() : null;
    const syncedAtMillis = link?.lastSyncedDate?.toMillis?.() ?? null;

    if (!link?.spreadsheetId || syncedAtMillis === null) {
      return { ok: true, editedSinceSync: false };
    }

    const accessToken = await getGoogleAccessToken(getServiceAccountJson(), GOOGLE_SHEETS_SCOPE);
    const file = await getSpreadsheetFile({ accessToken, spreadsheetId: link.spreadsheetId });
    const modifiedMillis = Date.parse(file.modifiedTime || '');

    if (Number.isNaN(modifiedMillis)) {
      return { ok: true, editedSinceSync: false };
    }

    return {
      editedBy: file.lastModifyingUser?.displayName || '',
      editedSinceSync: modifiedMillis > syncedAtMillis + HAND_EDIT_TOLERANCE_MS,
      ok: true
    };
  } catch (error) {
    console.error('Could not read the registration sheet state', eventId, error);

    return { ok: false, reason: error.message };
  }
}

// Never throws. Returns a small result so a caller that wants to report back to
// an admin (the manual resync in admin-manage-event.js) can, while the
// registration paths that call it for its side effect can ignore it entirely.
export async function syncEventRegistrationSheet(db, eventId) {
  if (!eventId) {
    return { ok: false, reason: 'No event was given.', skipped: true };
  }

  try {
    const readiness = await getRegistrationSheetReadiness(db);

    if (!readiness.ready) {
      return { ok: false, reason: readiness.reason, skipped: true };
    }

    const eventSnap = await db.collection('events').doc(eventId).get();

    if (!eventSnap.exists) {
      return { ok: false, reason: 'The event was not found.', skipped: true };
    }

    const event = { eventId, ...eventSnap.data() };

    // An event that does not take registrations never gets a sheet. If
    // registration was switched off after one was created, the sheet is left
    // exactly as it is - it holds who had signed up, which is not ours to
    // throw away.
    if (!eventTakesRegistrations(event)) {
      return { ok: false, reason: 'This event does not take registrations.', skipped: true };
    }

    const accessToken = await getGoogleAccessToken(getServiceAccountJson(), GOOGLE_SHEETS_SCOPE);
    const sheet = await ensureSpreadsheet(db, {
      accessToken,
      event,
      eventId,
      folderId: readiness.driveFolderId
    });
    const registrationsSnapshot = await db
      .collection('registrations')
      .where('eventId', '==', eventId)
      .get();
    const registrations = await attachMembershipAddresses(
      db,
      event,
      registrationsSnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }))
    );
    const { manualRowCount, registrationRowCount } = await writeRegistrationGrid({
      accessToken,
      event,
      registrations,
      sheet
    });

    await registrationSheetRef(db, eventId).set({
      eventId,
      lastError: '',
      lastSyncedDate: FieldValue.serverTimestamp(),
      manualRowCount,
      rowCount: registrationRowCount,
      sheetId: sheet.sheetId,
      sheetTitle: sheet.sheetTitle,
      spreadsheetId: sheet.spreadsheetId,
      spreadsheetUrl: sheet.spreadsheetUrl,
      updatedDate: FieldValue.serverTimestamp()
    });

    return {
      manualRowCount,
      ok: true,
      rowCount: registrationRowCount,
      spreadsheetUrl: sheet.spreadsheetUrl
    };
  } catch (error) {
    console.error('Could not sync the registration sheet', eventId, error);
    await recordSyncFailure(db, eventId, error);

    return { ok: false, reason: error.message || 'The registration sheet could not be updated.' };
  }
}

// Google refuses no particular number of document ids, but a getAll with a
// thousand refs in it is one request that either works or fails entirely, so
// the profiles are read in batches.
const PROFILE_READ_BATCH_SIZE = 200;

// Hangs each membership registration's mailing address off the record before
// the grid is built, read from the member's own profile - the only place an
// address is kept. The membership coordinator posts to the people who have
// joined, so the sheet has to carry it.
//
// Read at sync time rather than copied onto the registration when it was made,
// which is the opposite of what coordinator-assignment-copies.js does, and
// deliberately:
//
//   - the sheet is rewritten in full on every sync anyway, so a live read is
//     self-healing in exactly the way the rest of this module is. A member who
//     moves and updates their profile is posted to at the new address on the
//     next sync, with nothing to remember to refresh;
//   - the memberships already sold get their addresses with no backfill;
//   - a new field on the registration document would have to be added to
//     validRegistration() in firestore.rules as well, or the hasOnly list
//     there would start denying every admin edit of a registration.
//
// Membership events only, so no other event's sheet pays for the reads - and
// they are batched, one request per 200 registrants rather than one per row.
//
// Failures are NOT caught here. The caller treats them as a failed sync,
// records them on the link document and retries on the next change, which is
// better than writing a column of blanks that reads as "we have no address for
// these members".
export async function attachMembershipAddresses(db, event, registrations = []) {
  if (!isMembershipEvent(event)) {
    return registrations;
  }

  const userIds = [...new Set(
    registrations
      .map((registration) => String(registration.userId || '').trim())
      .filter(Boolean)
  )];

  if (!userIds.length) {
    return registrations;
  }

  const addressByUserId = new Map();

  for (let start = 0; start < userIds.length; start += PROFILE_READ_BATCH_SIZE) {
    const refs = userIds
      .slice(start, start + PROFILE_READ_BATCH_SIZE)
      .map((userId) => db.collection('users').doc(userId));
    // Sequential on purpose: the batches exist to keep one request small, and
    // firing them all at once would put the size back.
    const snapshots = await db.getAll(...refs);

    snapshots.forEach((snapshot) => {
      if (snapshot.exists) {
        addressByUserId.set(snapshot.id, snapshot.data()?.billingAddress || null);
      }
    });
  }

  // A registration with no userId - an admin-entered one for somebody with no
  // profile - gets null, which the projection turns into blank cells.
  return registrations.map((registration) => ({
    ...registration,
    membershipAddress: addressByUserId.get(String(registration.userId || '').trim()) || null
  }));
}

// Injectable so the ordering below can be tested without reaching Google. The
// guarantee being protected is narrow and absolute: nothing is written or
// cleared unless the read that found the coordinator's work succeeded.
const DEFAULT_SHEETS_CLIENT = { clearValues, readValues, writeValues };

// Rewrites the sheet: the app's columns from the registrations, and the
// coordinator's own columns put back where they belong.
//
// The read comes first and is deliberately NOT caught here. It is the only
// record of what the coordinator typed, so without it the writes below would
// overwrite notes and the clear would delete walk-ins, with no undo. The
// failure propagates instead and the caller abandons the whole sync, changing
// nothing. A sheet left briefly stale is recoverable; their work is not.
//
// Read with FORMULA rather than the default so a formula a coordinator wrote in
// one of their columns comes back as its text and can be written back as a
// formula. Reading the computed value instead would silently flatten it to a
// number on the first sync after they wrote it.
export async function writeRegistrationGrid({
  accessToken,
  event = null,
  registrations,
  sheet,
  sheetsClient = DEFAULT_SHEETS_CLIENT
}) {
  // From row 1, not row 2: the header's own extra cells are the coordinator's
  // column headings and have to survive as well. partitionExistingGrid knows
  // the first row is the header and does not mistake it for a typed-in row.
  const existingValues = await sheetsClient.readValues({
    accessToken,
    range: buildA1Range(sheet.sheetTitle, 'A1', toColumnLetter(sheet.columnCount - 1)),
    spreadsheetId: sheet.spreadsheetId,
    valueRenderOption: 'FORMULA'
  });
  const update = buildRegistrationSheetUpdate({ event, existingValues, registrations });

  await sheetsClient.writeValues({
    accessToken,
    range: buildA1Range(sheet.sheetTitle, 'A1', `${lastGridColumn(update.columnCount)}${update.rowCount}`),
    spreadsheetId: sheet.spreadsheetId,
    values: update.gridValues
  });

  // Skipped entirely when the coordinator has added no columns of their own,
  // so cells nobody is using are never touched at all.
  if (update.extraColumnCount) {
    await sheetsClient.writeValues({
      accessToken,
      range: buildA1Range(
        sheet.sheetTitle,
        `${firstExtraColumn(update.columnCount)}1`,
        `${lastExtraColumn(update.columnCount, update.extraColumnCount)}${update.rowCount}`
      ),
      spreadsheetId: sheet.spreadsheetId,
      // As typed, not RAW: this is the half where a formula should stay a
      // formula. The app's own columns above are written RAW in the same
      // rewrite, which is why these are two calls and not one.
      valueInputOption: 'USER_ENTERED',
      values: update.extraValues
    });
  }

  // Rewriting the grid leaves whatever the previous, longer version wrote
  // below it. An unbounded range ('A12:L') clears to the bottom of the sheet,
  // so a list that shrank does not keep a ghost of the rows it lost. Done
  // after the writes, not before, so there is no moment where an admin opening
  // the sheet finds it empty - and only ever below everything just written,
  // manual rows included.
  //
  // Only as wide as this rewrite actually wrote. Clearing the sheet's full
  // width would reach columns the sync does not manage and delete whatever a
  // coordinator keeps below the table.
  await sheetsClient.clearValues({
    accessToken,
    range: buildA1Range(
      sheet.sheetTitle,
      `A${update.rowCount + 1}`,
      lastExtraColumn(update.columnCount, update.extraColumnCount)
    ),
    spreadsheetId: sheet.spreadsheetId
  });

  return update;
}

// Which tab of the spreadsheet the grid belongs in.
//
// Matched on the sheetId recorded when the sheet was created, NEVER on
// position. Position was the original approach and it was wrong: a coordinator
// who adds a tab of their own and drags it to the front would have the
// registration grid written straight over it and everything below it cleared -
// the one way this sync could destroy work with no undo. A sheetId is stable
// across both renaming and reordering, which is exactly the property needed.
//
// Returns null when the remembered tab is gone, so the caller creates a
// replacement instead of adopting whichever tab is now first.
//
// sheetId 0 is a REAL id - it is what Google gives the first tab of a new
// spreadsheet, so almost every sheet here has one - which is why this tests for
// an integer and not for truthiness.
export function resolveRegistrationTab(tabs = [], link = {}) {
  if (Number.isInteger(link.sheetId)) {
    return tabs.find((tab) => tab.sheetId === link.sheetId) || null;
  }

  // No remembered id at all. Only reachable for a link document written before
  // the id was recorded; such a spreadsheet was still created by this code, so
  // its own tab is the one named like ours, and failing that the only one it
  // has.
  return tabs.find((tab) => tab.sheetTitle === SHEET_TAB_TITLE) || tabs[0] || null;
}

// Google refuses a duplicate tab title, so a replacement tab gets the first
// free name rather than failing because someone already has a 'Registrations'.
export function nextAvailableTabTitle(tabs = []) {
  const taken = new Set(tabs.map((tab) => tab.sheetTitle));

  if (!taken.has(SHEET_TAB_TITLE)) {
    return SHEET_TAB_TITLE;
  }

  for (let suffix = 2; suffix <= 50; suffix += 1) {
    const candidate = `${SHEET_TAB_TITLE} ${suffix}`;

    if (!taken.has(candidate)) {
      return candidate;
    }
  }

  return `${SHEET_TAB_TITLE} ${Date.now()}`;
}

// Returns the spreadsheet to write into, creating it if this event has never
// had one - which is what makes "set up an event with registration enabled" and
// "a sheet exists for it" the same act, whichever caller gets there first.
async function ensureSpreadsheet(db, { accessToken, event, eventId, folderId }) {
  const linkSnap = await registrationSheetRef(db, eventId).get();
  const link = linkSnap.exists ? linkSnap.data() : null;
  const wantedName = buildRegistrationSheetName(event);

  if (link?.spreadsheetId) {
    const existing = await findExistingSpreadsheet(accessToken, link);

    if (existing) {
      // The event was renamed or its date moved, so the file name no longer
      // matches. Renaming keeps a Drive folder of these readable; it changes
      // nothing about the sheet's id, so every existing link still works.
      if (existing.name !== wantedName) {
        await renameSpreadsheet({ accessToken, spreadsheetId: link.spreadsheetId, title: wantedName });
      }

      // Listed every time rather than read back from the link document. The
      // tab's title is part of the A1 range every write uses, and an admin is
      // free to rename the tab - at which point a remembered title makes every
      // write fail with "Unable to parse range" and the sheet silently stops
      // updating. The id is what identifies the tab; the title is whatever it
      // is called right now.
      const tabs = await listSheetProperties({
        accessToken,
        spreadsheetId: link.spreadsheetId
      });
      const properties = resolveRegistrationTab(tabs, link)
        || await createReplacementTab({ accessToken, event, eventId, link, tabs });

      return {
        columnCount: properties.columnCount,
        sheetId: properties.sheetId,
        sheetTitle: properties.sheetTitle,
        spreadsheetId: link.spreadsheetId,
        spreadsheetUrl: existing.webViewLink || link.spreadsheetUrl || ''
      };
    }

    // The file is gone or in the bin - somebody deleted it. Fall through and
    // create a replacement rather than failing every sync from here on. The
    // rows are rebuilt from Firestore anyway, so nothing is lost but the
    // coordinator's own added columns, which went into the bin with the file.
    console.warn('The linked registration sheet is missing; creating a replacement', eventId);
  }

  const created = await createSpreadsheetInFolder({
    accessToken,
    folderId,
    title: wantedName
  });
  const properties = await getFirstSheetProperties({
    accessToken,
    spreadsheetId: created.spreadsheetId
  });

  // Cosmetics plus the tab rename, in one batch. A failure here must not cost
  // us the sheet we just created - the rows matter more than a bold header, and
  // the next sync will not retry it. But the rename is in this batch, so on
  // failure the tab still has whatever Google called it ('Sheet1', or its
  // translation), and THAT is the title the write range has to use. Reporting
  // the wrong one here is how a sheet gets created and then never written to.
  let sheetTitle = SHEET_TAB_TITLE;

  try {
    await formatNewSheet({
      accessToken,
      columnCount: getRegistrationSheetHeaders(event).length,
      sheetId: properties.sheetId,
      sheetTitle: SHEET_TAB_TITLE,
      spreadsheetId: created.spreadsheetId
    });
  } catch (error) {
    console.error('Could not format the new registration sheet', eventId, error);
    sheetTitle = properties.sheetTitle;
  }

  return {
    columnCount: properties.columnCount,
    sheetId: properties.sheetId,
    sheetTitle,
    spreadsheetId: created.spreadsheetId,
    spreadsheetUrl: created.spreadsheetUrl
  };
}

// A 404 means the file is gone; a 403 means the service account lost access to
// it, which is a real error worth surfacing rather than a reason to litter the
// folder with a second copy.
async function findExistingSpreadsheet(accessToken, link) {
  try {
    const file = await getSpreadsheetFile({ accessToken, spreadsheetId: link.spreadsheetId });

    return file.trashed ? null : file;
  } catch (error) {
    if (error.statusCode === 404) {
      return null;
    }

    throw error;
  }
}

// The tab the sync was writing to has been deleted. A new one is added rather
// than falling back to whichever tab is now first, because that tab belongs to
// whoever made it - overwriting it is the exact failure this is here to avoid.
//
// The rows are rebuilt from Firestore, so the registrations come back intact;
// what is lost is whatever the coordinator had typed into the deleted tab,
// which went with the tab.
async function createReplacementTab({ accessToken, event = null, eventId, link, tabs }) {
  const title = nextAvailableTabTitle(tabs);

  console.warn(
    'The registration sheet tab is missing; adding a replacement',
    eventId,
    title
  );

  const created = await addSheet({
    accessToken,
    spreadsheetId: link.spreadsheetId,
    title
  });

  // Cosmetics only, so a failure must not cost us the tab. Unlike the
  // new-spreadsheet path there is no rename riding along here - the tab was
  // created with the title we want - so a failure cannot leave the title and
  // the write range disagreeing.
  try {
    await formatNewSheet({
      accessToken,
      columnCount: getRegistrationSheetHeaders(event).length,
      sheetId: created.sheetId,
      sheetTitle: created.sheetTitle,
      spreadsheetId: link.spreadsheetId
    });
  } catch (error) {
    console.error('Could not format the replacement registration tab', eventId, error);
  }

  return created;
}

// Best effort by design: this runs on the failure path, so it must not be able
// to throw a second error over the top of the first one.
async function recordSyncFailure(db, eventId, error) {
  try {
    await registrationSheetRef(db, eventId).set({
      eventId,
      lastError: String(error?.message || 'The registration sheet could not be updated.').slice(0, 500),
      lastErrorDate: FieldValue.serverTimestamp(),
      updatedDate: FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (writeError) {
    console.error('Could not record the registration sheet failure', eventId, writeError);
  }
}
