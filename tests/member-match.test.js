import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPhoneQueryValues,
  describePossibleMemberRecords,
  findPossibleMemberRecords,
  normalizeMatchPhone
} from '../api/_lib/member-match.js';
import { SERVICE_ACCOUNT_TAG } from '../shared/profileTags.js';

// A membership signup creates a profile for anybody whose email is new, and
// email is the only thing the lookup matches on - so this is what stands
// between a returning member with a new address and a second, empty copy of
// their own record.
//
// Profiles only, since 2026-12-03: the `members` roster this also used to
// check was deleted, having had no reader, no reachable writer and no rows. A
// profile IS the member record now.

// Collects the queries made as well as answering them, because WHICH queries
// are made is half of what is being tested: the match has to work against a
// phone stored the way every profile in production stores it.
function matchDb({ users = [] } = {}) {
  const queries = [];

  return {
    collection: (name) => ({
      where: (field, _operator, value) => ({
        limit: () => ({
          get: async () => {
            queries.push(`${name}.${field}=${value}`);

            const docs = users
              .filter((row) => row[field] === value)
              .map((row) => ({ data: () => row, id: row.id }));

            return { docs };
          }
        })
      })
    }),
    queries
  };
}

const EXISTING_PROFILE = {
  email: 'ada@example.com',
  id: 'user-1',
  name: 'Ada Lovelace',
  phone: '(865) 555-0100'
};

test('a returning member signing up with a new email is spotted by their phone', async () => {
  // The case this exists for. Nothing matches on the new address, so without
  // the phone they are a stranger.
  const matches = await findPossibleMemberRecords(matchDb({ users: [EXISTING_PROFILE] }), {
    phoneValues: ['(865) 555-0100']
  });

  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, 'user-1');
  assert.equal(matches[0].name, 'Ada Lovelace');
});

test('a phone stored in another shape is still found', async () => {
  // Every profile in production holds '(865) 555-0100', but a number that got
  // in some other way must not slip past, so the digits and what was typed
  // are queried too.
  const stored = { ...EXISTING_PROFILE, phone: '8655550100' };
  const matches = await findPossibleMemberRecords(matchDb({ users: [stored] }), {
    phoneValues: ['(865) 555-0100']
  });

  assert.equal(matches.length, 1);
});

test('one profile is reported once however many of the phone shapes hit it', async () => {
  const matches = await findPossibleMemberRecords(matchDb({ users: [EXISTING_PROFILE] }), {
    phoneValues: ['(865) 555-0100', '8655550100', '865-555-0100']
  });

  assert.equal(matches.length, 1);
});

test('a role mailbox is not a duplicate of a person', async () => {
  // Its membership and profile are both locked Active, so it would match
  // anything sharing the guild's main number.
  const serviceAccount = {
    ...EXISTING_PROFILE,
    id: 'user-service',
    profileTags: [SERVICE_ACCOUNT_TAG]
  };
  const matches = await findPossibleMemberRecords(matchDb({ users: [serviceAccount] }), {
    phoneValues: ['(865) 555-0100']
  });

  assert.deepEqual(matches, []);
});

test('somebody genuinely new matches nothing, and nothing else is read', async () => {
  const db = matchDb({ users: [EXISTING_PROFILE] });
  const matches = await findPossibleMemberRecords(db, { phoneValues: ['(212) 555-0199'] });

  assert.deepEqual(matches, []);
  assert.ok(db.queries.includes('users.phone=(212) 555-0199'));
  // Only profiles: the roster this used to check as well is gone.
  assert.ok(db.queries.every((query) => query.startsWith('users.')));
});

test('a half-typed phone is queried as typed and nothing is invented from it', async () => {
  // Three digits must not be expanded into a formatted number that would
  // match a stranger.
  const db = matchDb({ users: [EXISTING_PROFILE] });

  await findPossibleMemberRecords(db, { phoneValues: ['865'] });

  assert.deepEqual(db.queries, ['users.phone=865']);
  assert.deepEqual(buildPhoneQueryValues(['865']), ['865']);
});

test('nothing is queried for a signup carrying no phone', async () => {
  const db = matchDb({ users: [EXISTING_PROFILE] });
  const matches = await findPossibleMemberRecords(db, {});

  assert.deepEqual(matches, []);
  assert.deepEqual(db.queries, []);
});

test('the note names who to look at, and says it is not a refusal', () => {
  const note = describePossibleMemberRecords([
    { email: 'ada@example.com', id: 'user-1', name: 'Ada Lovelace' }
  ]);

  assert.match(note, /Possible duplicate/);
  assert.match(note, /check before activating/);
  assert.match(note, /Ada Lovelace ada@example\.com/);
  assert.match(note, /an existing profile with the same phone number/);
});

test('a clean signup gets no note at all rather than a reassuring one', () => {
  // The field is read as "there is something to look at here", so anything
  // other than empty is a false alarm.
  assert.equal(describePossibleMemberRecords([]), '');
  assert.equal(describePossibleMemberRecords(), '');
});

test('the note stays short enough to store on the profile', () => {
  const many = new Array(40).fill(null).map((_, index) => ({
    email: `member${index}@example.com`,
    id: `user-${index}`,
    name: `Member Number ${index}`
  }));

  assert.ok(describePossibleMemberRecords(many).length <= 500);
});

test('normalizeMatchPhone keeps the digits and nothing else', () => {
  assert.equal(normalizeMatchPhone('(865) 555-0100'), '8655550100');
  assert.equal(normalizeMatchPhone('+1 865 555 0100'), '18655550100');
  assert.equal(normalizeMatchPhone(null), '');
});
