import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Firestore rejects an undefined value outright ("Cannot use \"undefined\" as a
// Firestore value"), and both admin user-write endpoints carry forward absent
// prior values with `|| undefined`. For a brand-new user every one of those is
// undefined, so the whole set must be stripped before it reaches the write.
// Only admin-update-user-profile.js did that, which broke every Add User save.
const FILES = [
  'api/admin-create-user.js',
  'api/admin-update-user-profile.js'
];

FILES.forEach((file) => {
  test(`${file} strips undefined fields off the user profile it writes`, () => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

    assert.match(
      source,
      /const profile = removeUndefinedFields\(\{/,
      'the profile object written to users/{uid} must pass through removeUndefinedFields'
    );
    assert.match(
      source,
      /function removeUndefinedFields\(/,
      'removeUndefinedFields must be defined in this file'
    );
  });
});
