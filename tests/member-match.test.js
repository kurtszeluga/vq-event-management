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

// Collects the queries made as well as answering them, because WHICH queries
// are made is half of what is being tested: the match has to work against a
// phone stored the way every profile in production stores it.
function matchDb({ members = [], users = [] } = {}) {
  const queries = [];

  return {
    collection: (name) => ({
      where: (field, _operator, value) => ({
        limit: () => ({
          get: async () => {
            queries.push(`${name}.${field}=${value}`);

            const rows = name === 'users' ? users : members;
            const docs = rows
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

test('a returning member signing up with a new email is spotted by their phone', () => {
  // The case this exists for. Nothing matches on the new address, so without
  // the phone they are a stranger.
  return findPossibleMemberRecords(matchDb({ users: [EXISTING_PROFILE] }), {
    email: 'ada.lovelace@example.com',
    phoneValues: ['(865) 555-0100']
  }).then((matches) => {
    assert.equal(matches.length, 1);
    assert.equal(matches[0].id, 'user-1');
    assert.equal(matches[0].kind, 'profile');
    assert.equal(matches[0].matchedOn, 'phone');
  });
});

test('a phone stored in another shape is still found', async () => {
  // Every profile in production holds '(865) 555-0100', but a number that got
  // in some other way must not slip past, so the digits and what was typed
  // are queried too.
  const stored = { ...EXISTING_PROFILE, phone: '8655550100' };
  const matches = await findPossibleMemberRecords(matchDb({ users: [stored] }), {
    email: 'new@example.com',
    phoneValues: ['(865) 555-0100']
  });

  assert.equal(matches.length, 1);
});

test('one profile is reported once however many of the phone shapes hit it', async () => {
  const matches = await findPossibleMemberRecords(matchDb({ users: [EXISTING_PROFILE] }), {
    email: 'new@example.com',
    phoneValues: ['(865) 555-0100', '8655550100', '865-555-0100']
  });

  assert.equal(matches.length, 1);
});

test('a role mailbox is not a duplicate of a person', async () => {
  // Its membership is locked Active and nothing in the roster speaks for it -
  // the same exclusion the Membership Sync makes.
  const serviceAccount = {
    ...EXISTING_PROFILE,
    id: 'user-service',
    profileTags: [SERVICE_ACCOUNT_TAG]
  };
  const matches = await findPossibleMemberRecords(matchDb({ users: [serviceAccount] }), {
    email: 'new@example.com',
    phoneValues: ['(865) 555-0100']
  });

  assert.deepEqual(matches, []);
});

test('the member roster is checked on both email and phone', async () => {
  const roster = {
    email: 'Ada@Example.com',
    id: 'member-1',
    name: 'Ada Lovelace',
    normalizedEmail: 'ada@example.com',
    normalizedPhone: '8655550100'
  };
  const byEmail = await findPossibleMemberRecords(matchDb({ members: [roster] }), {
    email: 'ada@example.com',
    phoneValues: ['(212) 555-0199']
  });

  assert.equal(byEmail.length, 1);
  assert.equal(byEmail[0].kind, 'roster');
  assert.equal(byEmail[0].matchedOn, 'email');

  const byPhone = await findPossibleMemberRecords(matchDb({ members: [roster] }), {
    email: 'different@example.com',
    phoneValues: ['(865) 555-0100']
  });

  assert.equal(byPhone.length, 1);
  assert.equal(byPhone[0].matchedOn, 'phone');
});

test('somebody genuinely new matches nothing', async () => {
  const db = matchDb({ users: [EXISTING_PROFILE] });
  const matches = await findPossibleMemberRecords(db, {
    email: 'grace@example.com',
    phoneValues: ['(212) 555-0199']
  });

  assert.deepEqual(matches, []);
  // And the queries it asked are the ones that could have answered.
  assert.ok(db.queries.some((query) => query === 'users.phone=(212) 555-0199'));
  assert.ok(db.queries.some((query) => query === 'members.normalizedEmail=grace@example.com'));
});

test('a half-typed phone is not queried as a match', async () => {
  // Three digits would match a column of profiles if a stored value ever
  // happened to be that short. Only a whole number is worth matching on.
  const db = matchDb({ users: [EXISTING_PROFILE] });

  await findPossibleMemberRecords(db, { email: 'grace@example.com', phoneValues: ['865'] });

  assert.ok(!db.queries.some((query) => query.startsWith('members.normalizedPhone')));
  assert.deepEqual(buildPhoneQueryValues(['865']), ['865']);
});

test('nothing is queried for a signup carrying neither email nor phone', async () => {
  const db = matchDb({ users: [EXISTING_PROFILE] });
  const matches = await findPossibleMemberRecords(db, {});

  assert.deepEqual(matches, []);
  assert.deepEqual(db.queries, []);
});

test('the note names who to look at, and says it is not a refusal', () => {
  const note = describePossibleMemberRecords([
    { email: 'ada@example.com', id: 'user-1', kind: 'profile', matchedOn: 'phone', name: 'Ada Lovelace' }
  ]);

  assert.match(note, /Possible duplicate/);
  assert.match(note, /check before activating/);
  assert.match(note, /Ada Lovelace ada@example\.com/);
  assert.match(note, /existing profile, same phone/);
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
    kind: 'profile',
    matchedOn: 'phone',
    name: `Member Number ${index}`
  }));

  assert.ok(describePossibleMemberRecords(many).length <= 500);
});

test('normalizeMatchPhone keeps the digits and nothing else', () => {
  assert.equal(normalizeMatchPhone('(865) 555-0100'), '8655550100');
  assert.equal(normalizeMatchPhone('+1 865 555 0100'), '18655550100');
  assert.equal(normalizeMatchPhone(null), '');
});
