import { useEffect } from 'react';
import { appUpdates } from '../lib/appUpdates.js';

/**
 * Keep a new build from reloading the page while this component is mounted.
 *
 * Used by pages that hold work a reload would throw away - the registration
 * form and the card payment that follows it. The hold lasts exactly as long as
 * the component does, so leaving the page lets the waiting update through.
 */
export function useHoldAppUpdates(active = true) {
  useEffect(() => {
    if (!active) {
      return undefined;
    }

    appUpdates.holdUpdates();

    return () => {
      appUpdates.releaseUpdates();
    };
  }, [active]);
}

export default useHoldAppUpdates;
