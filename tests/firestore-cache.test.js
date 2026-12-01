import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const SRC = new URL('../src/', import.meta.url).pathname;

function sourceFiles(dir = SRC, found = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);

    if (statSync(path).isDirectory()) {
      sourceFiles(path, found);
    } else if (/\.jsx?$/.test(entry)) {
      found.push(path);
    }
  }

  return found;
}

// Firestore is started with a persistent cache so the app has something to show
// when the network has nothing. The ways that quietly stops being true are what
// these cover.

test('the cache is persistent and owned by a single tab', () => {
  const source = readFileSync(join(SRC, 'lib/firebase.js'), 'utf8');

  assert.match(source, /persistentLocalCache/);
  assert.match(source, /persistentSingleTabManager/);
});

test('the multi-tab manager does not come back', () => {
  // It was here for a few hours on 2026-12-01 and took the site's lists out in
  // Safari on macOS: its cross-tab ownership lease can be held by a frozen
  // background tab, and every query then waits for a lease that is never
  // released. There is no error and no failed request - the lists simply stay
  // empty - so this is cheap to reintroduce and expensive to diagnose again.
  const source = readFileSync(join(SRC, 'lib/firebase.js'), 'utf8');
  const code = source.replace(/^\s*\/\/.*$/gm, '');

  assert.doesNotMatch(
    code,
    /persistentMultipleTabManager/,
    'see the comment in lib/firebase.js before changing this back'
  );
});

test('firebase.js is the only module that starts Firestore', () => {
  // initializeFirestore throws if anything called getFirestore on the app
  // first, so a second caller does not degrade the cache - it breaks the app
  // outright, and only once it is running.
  const offenders = sourceFiles()
    .filter((path) => !path.endsWith('lib/firebase.js'))
    .filter((path) => /\b(getFirestore|initializeFirestore)\s*\(/.test(readFileSync(path, 'utf8')))
    .map((path) => path.slice(SRC.length));

  assert.deepEqual(
    offenders,
    [],
    'import { db } from lib/firebase.js instead of starting Firestore again'
  );
});
