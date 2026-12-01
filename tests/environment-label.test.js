import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveEnvironmentLabel } from '../src/environment.js';

// The badge exists because test and production look identical, and the one
// answer that has to be right is "is this live". These cover the cases where
// getting it wrong costs something - a silent badge on live data, or a "Test"
// badge on top of it - rather than averaging over inputs that cannot fail.

test('the test project is labelled', () => {
  assert.equal(
    resolveEnvironmentLabel({ projectId: 'vq-event-management-test' }),
    'Test'
  );
});

test('the deployed production site shows nothing', () => {
  // Members see this footer. A badge on every page of the live site would
  // train everyone to ignore it, which costs the badge its only job.
  assert.equal(
    resolveEnvironmentLabel({ projectId: 'vq-event-management', dev: false }),
    ''
  );
});

test('a dev server on the production project says so', () => {
  // .env.local carries production Firebase config, so `npm run dev` reads and
  // writes the guild's real data while everything else on screen says local.
  // This is the case the badge is most needed for and the easiest to miss.
  assert.equal(
    resolveEnvironmentLabel({ projectId: 'vq-event-management', dev: true }),
    'Production data'
  );
});

test('an unrecognised project is treated as not-production', () => {
  // A third project, a typo, a half-set environment: none of these are the
  // live site, and calling them Test errs in the direction that is cheap to
  // be wrong in.
  assert.equal(resolveEnvironmentLabel({ projectId: 'vq-something-else' }), 'Test');
});

test('an unset project id produces no badge', () => {
  // firebaseConfigured already refuses to start the app in this state, so a
  // badge here would only add noise to a page that cannot work anyway.
  assert.equal(resolveEnvironmentLabel({ projectId: '' }), '');
  assert.equal(resolveEnvironmentLabel({}), '');
  assert.equal(resolveEnvironmentLabel(), '');
});

test('the production project id matches the one the repo deploys to', () => {
  // If the Firebase project were ever renamed and this constant missed, every
  // environment would quietly become "Test" - including the live one, where
  // the badge then means nothing. .firebaserc is the other place that name
  // lives, so disagreement between them is the signal.
  const firebaserc = JSON.parse(
    readFileSync(new URL('../.firebaserc', import.meta.url), 'utf8')
  );
  const source = readFileSync(new URL('../src/environment.js', import.meta.url), 'utf8');
  const declared = source.match(/PRODUCTION_PROJECT_ID = '([^']+)'/);

  assert.ok(declared, 'the production project id is no longer a plain literal');
  assert.equal(declared[1], firebaserc.projects.default);
});
