import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/firebase.js', () => ({ auth: {}, db: {}, firebaseConfigured: true }));

const { ACTIVITY_FILTERS, getActivityFilterValue } =
  await import('../../src/components/admin/RegistrationPanel.jsx');
const { EVENT_TYPES } = await import('../../src/data/eventOptions.js');

describe('the Registrations activity filters', () => {
  // Reported from the page: a Membership event was listed, but there was no
  // button that would show it. getActivityFilterValue returned '' for it, and
  // the filter compares that against the chosen button - so choosing ANY
  // button hid every Membership registration, and none selected it.
  it('offers a button for Membership', () => {
    expect(ACTIVITY_FILTERS).toContain('Membership');
  });

  it('maps a Membership event to that button', () => {
    expect(getActivityFilterValue('Membership')).toBe('Membership');
  });

  // The invariant underneath both: a button that matches no event type would
  // always read (0), and an event type matching no button is unreachable.
  // Checked against the real type list rather than a copy of it, so adding a
  // type without mapping it fails here.
  it('leaves no button without a type and no type without a button', () => {
    const mapped = EVENT_TYPES.map((eventType) => getActivityFilterValue(eventType));

    for (const filter of ACTIVITY_FILTERS) {
      expect(mapped).toContain(filter);
    }

    for (const filter of mapped) {
      expect(ACTIVITY_FILTERS).toContain(filter);
    }
  });

  it('still groups the types that already shared a button', () => {
    expect(getActivityFilterValue('Class (Half Day)')).toBe('Programs');
    expect(getActivityFilterValue('Lecture')).toBe('Programs');
    expect(getActivityFilterValue('Workshop')).toBe('Workshops');
    expect(getActivityFilterValue('Challenge')).toBe('Challenges');
  });

  // These used to map to '' deliberately - no button, visible only in the
  // unfiltered view. That left the activity row's counts adding up to less
  // than the list: two archived events with Programs (1) beside them, and
  // nothing to say which card was in neither tally.
  it('gathers Business Listing, For Sale and Other under one button', () => {
    for (const eventType of ['Business Listing', 'For Sale', 'Other']) {
      expect(getActivityFilterValue(eventType)).toBe('Other');
    }

    expect(ACTIVITY_FILTERS).toContain('Other');
  });

  // A type nobody has mapped, and a missing one, are countable rather than
  // invisible - the same reasoning as above, applied to whatever comes next.
  it('puts an unmapped or missing type under Other too', () => {
    expect(getActivityFilterValue('Sew-In')).toBe('Other');
    expect(getActivityFilterValue('')).toBe('Other');
    expect(getActivityFilterValue(undefined)).toBe('Other');
  });
});
