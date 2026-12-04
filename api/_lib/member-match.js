import { isServiceAccount } from '../../shared/profileTags.js';

// Whether the guild already holds a record for somebody who is about to be
// given a brand-new profile by a membership signup.
//
// Matched on the phone, which is the one identifier left: this only runs when
// no profile carries the email, and the `members` roster that used to be the
// other place to look was deleted on 2026-12-03 - it had no reader, no
// reachable writer and no rows. A profile IS the member record now.
//
// The answer is NEVER a refusal, and this is the important part. A shared
// phone number is both a real match and a real pair of members - a household
// line, which is why the signup form asks whether the number is a cell or a
// home phone, and why production today has one number against two profiles.
// Turning away a member because their spouse joined first would be a worse
// failure than the duplicate. So a match becomes a note on the new profile,
// where the membership coordinator reads it in User Controls, and the signup
// goes through.
//
// Enough to tell the coordinator there is something to look at. A phone shared
// by half the guild is a data problem, not a list worth printing in full.
const MATCH_LIMIT = 5;
const NOTE_MAX_LENGTH = 500;

export function normalizeMatchPhone(value) {
  return String(value ?? '').replace(/\D/g, '');
}

// The stored forms a phone might take, since Firestore can only match a string
// exactly and there is no normalized phone on a profile to match instead.
// Every profile phone in production is '(865) 555-0100' - the signup form and
// the admin panel both write that shape - so that is the query that matters;
// the digits and whatever was actually typed are included so a number stored
// some other way is not missed.
export function buildPhoneQueryValues(values = []) {
  const queries = new Set();

  values.forEach((value) => {
    const given = String(value ?? '').trim();
    const digits = normalizeMatchPhone(given);

    if (given) {
      queries.add(given);
    }

    if (digits.length === 10) {
      queries.add(digits);
      queries.add(`(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`);
    }
  });

  return [...queries];
}

export async function findPossibleMemberRecords(db, { phoneValues = [] } = {}) {
  const matches = [];
  const seenProfileIds = new Set();
  const phoneQueries = buildPhoneQueryValues(phoneValues);

  for (const phone of phoneQueries) {
    // Sequential rather than parallel: the usual answer is that the first
    // query - the shape every profile is actually stored in - finds it or
    // there is nothing to find.
    const snapshot = await db
      .collection('users')
      .where('phone', '==', phone)
      .limit(MATCH_LIMIT)
      .get();

    snapshot.docs.forEach((docSnapshot) => {
      const data = docSnapshot.data() || {};

      // A role mailbox is not a person, so it is not a duplicate of one.
      if (seenProfileIds.has(docSnapshot.id) || isServiceAccount(data)) {
        return;
      }

      seenProfileIds.add(docSnapshot.id);
      matches.push({
        email: String(data.email || ''),
        id: docSnapshot.id,
        name: String(data.name || '').trim()
      });
    });
  }

  return matches;
}

// What the coordinator reads in User Controls. Written as a sentence rather
// than a code so it means something to whoever opens the profile months from
// now, and capped because it is stored on the record.
export function describePossibleMemberRecords(matches = []) {
  if (!matches.length) {
    return '';
  }

  const described = matches
    .map((match) => {
      const who = [match.name, match.email].filter(Boolean).join(' ') || match.id;

      return `${who} (an existing profile with the same phone number)`;
    })
    .join('; ');

  return `Possible duplicate of an existing record - check before activating: ${described}`
    .slice(0, NOTE_MAX_LENGTH);
}
