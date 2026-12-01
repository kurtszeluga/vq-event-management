import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUpdateCoordinator } from '../src/lib/appUpdates.js';

// Two things can go wrong here and both are silent. An update that is not held
// reloads a half-filled registration away; an update that is held and never
// released brings back the stale app shell this aggressive reload was added to
// cure in the first place. Every test below is one of those two.

test('with nothing held, an update is applied at once', () => {
  const coordinator = createUpdateCoordinator();
  let applied = 0;

  const result = coordinator.requestUpdate(() => {
    applied += 1;
  });

  assert.equal(result, true);
  assert.equal(applied, 1, 'the ordinary case must not be deferred');
});

test('a held update does not reload the page', () => {
  const coordinator = createUpdateCoordinator();
  let applied = 0;

  coordinator.holdUpdates();
  const result = coordinator.requestUpdate(() => {
    applied += 1;
  });

  assert.equal(result, false);
  assert.equal(applied, 0, 'this is the half-filled form being thrown away');
});

test('releasing the hold applies the waiting update exactly once', () => {
  const coordinator = createUpdateCoordinator();
  let applied = 0;

  coordinator.holdUpdates();
  coordinator.requestUpdate(() => {
    applied += 1;
  });

  assert.equal(coordinator.releaseUpdates(), true);
  assert.equal(applied, 1);

  // A second release must not re-run it. Releasing twice is what a double
  // unmount in StrictMode looks like.
  assert.equal(coordinator.releaseUpdates(), false);
  assert.equal(applied, 1);
});

test('nested holds wait for the last one', () => {
  const coordinator = createUpdateCoordinator();
  let applied = 0;

  coordinator.holdUpdates();
  coordinator.holdUpdates();
  coordinator.requestUpdate(() => {
    applied += 1;
  });

  coordinator.releaseUpdates();
  assert.equal(applied, 0, 'one page is still holding');

  coordinator.releaseUpdates();
  assert.equal(applied, 1);
});

test('an extra release cannot drive the count below zero', () => {
  const coordinator = createUpdateCoordinator();
  let applied = 0;

  // Without the floor this leaves holds at -1, and the next hold only brings
  // it back to 0 - so the page that asked to be protected is not.
  coordinator.releaseUpdates();
  coordinator.releaseUpdates();
  assert.equal(coordinator.heldCount, 0);

  coordinator.holdUpdates();
  coordinator.requestUpdate(() => {
    applied += 1;
  });

  assert.equal(applied, 0, 'the hold was not honoured');
});

test('releasing with no update waiting does nothing', () => {
  const coordinator = createUpdateCoordinator();

  coordinator.holdUpdates();
  assert.equal(coordinator.releaseUpdates(), false);
  assert.equal(coordinator.hasPendingUpdate, false);
});

test('the service worker registration goes through the coordinator', () => {
  // The guard is worthless if main.jsx ever calls updateServiceWorker(true)
  // straight from onNeedRefresh again.
  const source = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const code = source.replace(/^\s*\/\/.*$/gm, '');
  const needRefresh = code.match(/onNeedRefresh\(\)\s*\{[\s\S]*?\n {2}\}/);

  assert.ok(needRefresh, 'onNeedRefresh is no longer written as a method');
  assert.match(needRefresh[0], /appUpdates\.requestUpdate/);
});

test('the registration page holds updates', () => {
  // The one page where a reload costs real work: the form, and the card
  // payment that runs inside it.
  const source = readFileSync(
    new URL('../src/pages/RegisterPage.jsx', import.meta.url),
    'utf8'
  );

  assert.match(source, /useHoldAppUpdates\(\)/);
});
