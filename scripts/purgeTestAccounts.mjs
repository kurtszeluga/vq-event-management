import { readFileSync } from 'node:fs';
import process from 'node:process';
import { cert, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

// Removes test accounts from the TEST project completely, so their email
// addresses can be signed up again from scratch: the Firebase Auth login, the
// profile, every registration under the email or the profile, the payment
// rows those registrations and that profile produced, the member-directory
// copy, and the short-lived verification/reservation records.
//
// Kept on purpose: auditLogs (the record of what was done, including this),
// events, and coordinator assignments (reported, never touched - repoint
// those by hand if one names a purged person).
//
// Refuses to run against anything but vq-event-management-test. Dry run unless
// --commit is passed.
//
//   FIREBASE_SERVICE_ACCOUNT_PATH=/path/to/test-key.json \
//     node scripts/purgeTestAccounts.mjs a@b.com c@d.com [--commit]

const TEST_PROJECT_ID = 'vq-event-management-test';
const { FIREBASE_SERVICE_ACCOUNT_PATH } = process.env;

if (!FIREBASE_SERVICE_ACCOUNT_PATH) {
  throw new Error('FIREBASE_SERVICE_ACCOUNT_PATH is required');
}

const commit = process.argv.includes('--commit');
const emails = process.argv
  .slice(2)
  .filter((arg) => !arg.startsWith('--'))
  .map((arg) => arg.trim().toLowerCase())
  .filter(Boolean);

if (!emails.length) {
  throw new Error('Name at least one email address to purge.');
}

const serviceAccount = JSON.parse(readFileSync(FIREBASE_SERVICE_ACCOUNT_PATH, 'utf8'));

if (serviceAccount.project_id !== TEST_PROJECT_ID) {
  throw new Error(`Refusing: this key is for "${serviceAccount.project_id}", not ${TEST_PROJECT_ID}.`);
}

initializeApp({ credential: cert(serviceAccount), projectId: serviceAccount.project_id });

const auth = getAuth();
const db = getFirestore();

// path -> short description, so a doc found two ways is deleted once.
const docsToDelete = new Map();
const authUsersToDelete = [];
const affectedEventIds = new Set();
const warnings = [];

function plan(ref, description) {
  if (!docsToDelete.has(ref.path)) {
    docsToDelete.set(ref.path, { ref, description });
  }
}

async function queryAll(collection, field, value) {
  if (value === '' || value === undefined || value === null) {
    return [];
  }

  const snapshot = await db.collection(collection).where(field, '==', value).get();
  return snapshot.docs;
}

for (const email of emails) {
  const uids = new Set();

  try {
    const authUser = await auth.getUserByEmail(email);
    authUsersToDelete.push({ uid: authUser.uid, email });
    uids.add(authUser.uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') {
      throw error;
    }
  }

  for (const docSnap of await queryAll('users', 'email', email)) {
    uids.add(docSnap.id);
    plan(docSnap.ref, `profile ${email}`);
  }

  const registrationIds = new Set();
  const registrationDocs = [
    ...(await queryAll('registrations', 'email', email)),
    ...(await Promise.all([...uids].map((uid) => queryAll('registrations', 'userId', uid)))).flat()
  ];

  for (const docSnap of registrationDocs) {
    const registration = docSnap.data();
    registrationIds.add(docSnap.id);
    affectedEventIds.add(String(registration.eventId || ''));
    plan(docSnap.ref, `registration ${registration.eventTitle || registration.eventId} (${registration.status}/${registration.paymentStatus}) ${registration.email || ''}`);
  }

  for (const registrationId of registrationIds) {
    for (const docSnap of await queryAll('payments', 'registrationId', registrationId)) {
      plan(docSnap.ref, `payment ${docSnap.data().status || ''} for registration ${registrationId}`);
    }
  }

  for (const uid of uids) {
    for (const docSnap of await queryAll('payments', 'entityId', uid)) {
      plan(docSnap.ref, `payment ${docSnap.data().status || ''} on profile ${uid}`);
    }

    const directoryRef = db.collection('memberDirectoryProfiles').doc(uid);
    if ((await directoryRef.get()).exists) {
      plan(directoryRef, `member directory copy ${uid}`);
    }

    const assignments = await db.collection('coordinatorAssignments').get();
    assignments.docs
      .filter((docSnap) => JSON.stringify(docSnap.data()).includes(uid))
      .forEach((docSnap) => warnings.push(`coordinatorAssignments/${docSnap.id} names ${email} - left alone`));
  }

  for (const collection of [
    'registrationReservations',
    'registrationAttempts',
    'registrationVerifications',
    'accountRecoveryVerifications',
    'emailChangeVerifications'
  ]) {
    for (const docSnap of await queryAll(collection, 'email', email)) {
      plan(docSnap.ref, `${collection} ${email}`);
    }
  }
}

affectedEventIds.delete('');

console.log(`Project: ${serviceAccount.project_id}`);
console.log(`Emails: ${emails.join(', ')}\n`);
console.log(`Auth logins (${authUsersToDelete.length}):`);
authUsersToDelete.forEach(({ uid, email }) => console.log(`  ${email}  ${uid}`));
console.log(`\nFirestore documents (${docsToDelete.size}):`);
[...docsToDelete.values()]
  .sort((a, b) => a.ref.path.localeCompare(b.ref.path))
  .forEach(({ ref, description }) => console.log(`  ${ref.path}  -  ${description}`));
console.log(`\nEvents whose lists will be rebuilt: ${[...affectedEventIds].join(', ') || 'none'}`);
warnings.forEach((warning) => console.log(`WARNING: ${warning}`));

if (!commit) {
  console.log('\nDry run - nothing deleted. Re-run with --commit to delete.');
  process.exit(0);
}

const entries = [...docsToDelete.values()];
for (let index = 0; index < entries.length; index += 400) {
  const batch = db.batch();
  entries.slice(index, index + 400).forEach(({ ref }) => batch.delete(ref));
  await batch.commit();
}

for (const { uid } of authUsersToDelete) {
  await auth.deleteUser(uid);
}

console.log(`\nDeleted ${entries.length} documents and ${authUsersToDelete.length} logins.`);

// The registrant-name list and the Google Sheet are derived from the
// registrations; rebuild them so neither still shows a purged person. The
// sheet needs the Google credentials in the environment - if they are not
// there it says so and the next registration change on that event fixes it.
const { syncEventRegistrantNames } = await import('../api/_lib/event-registrant-names.js');
const { syncEventRegistrationSheet } = await import('../api/_lib/event-registration-sheet.js');

for (const eventId of affectedEventIds) {
  await syncEventRegistrantNames(db, eventId).catch((error) => console.log(`names ${eventId}: ${error.message}`));
  await syncEventRegistrationSheet(db, eventId).catch((error) => console.log(`sheet ${eventId}: ${error.message}`));
}

console.log('Rebuilt the registrant lists.');
