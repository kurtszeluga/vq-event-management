// A stay of execution for the service worker's automatic reload.
//
// main.jsx applies a new build the moment one appears and reloads the page
// underneath whoever is looking at it. That is deliberate - Safari held a stale
// app shell on July 26, 2026, mixing old client code with newer routes until
// website data was cleared by hand - and it stays the default here.
//
// It is the wrong thing to do to someone half way through a registration or a
// card payment, though, because the reload takes the half-filled form with it.
// A page can hold the update off while it is on screen; the update is applied
// the moment the last hold is released, which in practice is when that page is
// left. Nothing is held across a reload, so the stale-shell case cannot come
// back through this door.

export function createUpdateCoordinator() {
  let holds = 0;
  let pending = null;

  return {
    /**
     * Apply an update now, or remember it until the last hold is released.
     * Returns whether it was applied.
     */
    requestUpdate(apply) {
      if (holds > 0) {
        pending = apply;
        return false;
      }

      apply();
      return true;
    },

    holdUpdates() {
      holds += 1;
    },

    releaseUpdates() {
      // Never below zero: a double release would otherwise leave the count
      // negative and the next hold unable to bring it back above it.
      holds = Math.max(0, holds - 1);

      if (holds > 0 || !pending) {
        return false;
      }

      const apply = pending;
      pending = null;
      apply();
      return true;
    },

    get heldCount() {
      return holds;
    },

    get hasPendingUpdate() {
      return Boolean(pending);
    }
  };
}

export const appUpdates = createUpdateCoordinator();
