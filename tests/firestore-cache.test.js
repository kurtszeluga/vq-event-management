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

test('the cache is persistent and shared between tabs', () => {
  const source = readFileSync(join(SRC, 'lib/firebase.js'), 'utf8');

  assert.match(source, /persistentLocalCache/);
  // Without the multi-tab manager only the first tab to ask gets persistence
  // and the rest silently fall back to memory - which is most of the admin
  // screens, since they get opened side by side.
  assert.match(source, /persistentMultipleTabManager/);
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
