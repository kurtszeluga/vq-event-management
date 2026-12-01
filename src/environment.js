// Which Firebase project this bundle talks to, and whether that is the guild's
// real data.
//
// The question worth answering is "is what I am looking at live", and the
// honest signal for that is the Firestore project, not the host name. A local
// dev server started from .env.local points at PRODUCTION, so a badge keyed off
// localhost would call that a test site - wrong in the one case where being
// wrong costs something.

const PRODUCTION_PROJECT_ID = 'vq-event-management';

// import.meta.env is absent under plain node, which is where the test for this
// file runs. `|| {}` keeps the module importable there; the label is computed
// by resolveEnvironmentLabel so the cases can be exercised directly.
const env = import.meta.env || {};

/**
 * Anything that is not the production project is called "Test", including a
 * project nobody has seen before. That errs in the safe direction: taking
 * production for test is the expensive mistake, not the reverse.
 *
 * Returns '' for the deployed production site, so members never see a badge.
 */
export function resolveEnvironmentLabel({ projectId, dev = false } = {}) {
  if (!projectId) {
    return '';
  }

  if (projectId !== PRODUCTION_PROJECT_ID) {
    return 'Test';
  }

  // Production data reached from a dev server is the trap worth naming out
  // loud: everything else on the screen says "local", and the data does not.
  if (dev) {
    return 'Production data';
  }

  return '';
}

export const FIREBASE_PROJECT_ID = env.VITE_FIREBASE_PROJECT_ID || '';

export const IS_PRODUCTION_DATA = FIREBASE_PROJECT_ID === PRODUCTION_PROJECT_ID;

export const ENVIRONMENT_LABEL = resolveEnvironmentLabel({
  projectId: FIREBASE_PROJECT_ID,
  dev: Boolean(env.DEV)
});
