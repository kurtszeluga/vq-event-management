import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

const YEAR = new Date().getFullYear();

// Production's own shape, which is what surfaced this: the only ACTIVE event
// with registrations is a Membership signup, and the two archived ones are of
// other types. So picking Membership leaves the Archived tally with nothing of
// its own, and switching to Archived leaves Membership with nothing.
const EVENTS = [
  ['evt-membership', { date: '', eventType: 'Membership', status: 'Published', title: 'Guild Membership' }],
  ['evt-archived-class', { date: `${YEAR}-08-13`, eventType: 'Class (Full Day)', status: 'Archived', title: 'Archived Class' }],
  ['evt-archived-other', { date: `${YEAR}-12-31`, eventType: 'Other', status: 'Archived', title: 'Archived Other' }]
];

const REGISTRATIONS = [
  ['reg-membership', { email: 'a@e.com', eventDate: '', eventId: 'evt-membership', eventType: 'Membership', name: 'Ada', status: 'Cancelled' }],
  ['reg-class', { email: 'b@e.com', eventDate: `${YEAR}-08-13`, eventId: 'evt-archived-class', eventType: 'Class (Full Day)', name: 'Grace', status: 'Cancelled' }],
  ['reg-other', { email: 'c@e.com', eventDate: `${YEAR}-12-31`, eventId: 'evt-archived-other', eventType: 'Other', name: 'Mary', status: 'Cancelled' }]
];

const toDocs = (entries) => entries.map(([id, data]) => ({ id, data: () => data }));

vi.mock('../../src/services/eventService.js', () => ({
  subscribeToAdminEvents: (onNext) => {
    onNext({ docs: toDocs(EVENTS) });
    return () => {};
  },
  subscribeToPublishedEvents: () => () => {}
}));

vi.mock('../../src/services/registrationService.js', () => ({
  cancelRegistration: vi.fn(),
  subscribeToAllRegistrationPayments: (onNext) => {
    onNext({ docs: [] });
    return () => {};
  },
  subscribeToRegistrations: (onNext) => {
    onNext({ docs: toDocs(REGISTRATIONS) });
    return () => {};
  },
  updateRegistrationPayment: vi.fn()
}));

vi.mock('../../src/services/userService.js', () => ({
  subscribeToUsers: (onNext) => {
    onNext({ docs: [] });
    return () => {};
  }
}));

vi.mock('../../src/services/configurationService.js', () => ({
  DEFAULT_PAYMENT_SETTINGS: { allowAppInitiatedRefunds: false },
  subscribeToPaymentSettings: (onNext) => {
    onNext({ allowAppInitiatedRefunds: false });
    return () => {};
  }
}));

vi.mock('../../src/services/eventRegistrationSheet.js', () => ({
  getEventRegistrationSheet: async () => null,
  subscribeToRegistrationSheetSignupCounts: (onNext) => {
    onNext({});
    return () => {};
  }
}));

const { default: RegistrationPanel } = await import('../../src/components/admin/RegistrationPanel.jsx');

const button = (name) => screen.getByRole('button', { name });
const cardTitles = () => [...document.querySelectorAll('.registration-event-card h3')]
  .map((heading) => heading.textContent);

afterEach(cleanup);

describe('Registrations filter counts', () => {
  it('leaves the status counts alone when an activity is picked', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(button('Active (1)')).toBeTruthy();
    expect(button('Archived (2)')).toBeTruthy();

    await user.click(button(/^Membership/));

    // The whole complaint: Archived used to drop from (2) to (0) here, because
    // the top row was counted with the activity row applied.
    expect(button('Active (1)')).toBeTruthy();
    expect(button('Archived (2)')).toBeTruthy();
  });

  it('disables an activity with nothing under the current status', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(button('Programs (0)').disabled).toBe(true);
    expect(button('Membership (1)').disabled).toBe(false);
  });

  it('never leaves a selected activity sitting above an empty list', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    await user.click(button(/^Membership/));
    await user.click(button(/^Archived/));

    // Membership has nothing archived under it, so it is dropped rather than
    // left selected over "No registrations match these filters".
    expect(button('Membership (0)').disabled).toBe(true);
    expect(button('Membership (0)').className).not.toContain('active');
    expect(cardTitles()).toEqual(['Archived Other', 'Archived Class']);
  });

  it('does not bring the dropped activity back on returning to the old status', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    await user.click(button(/^Membership/));
    await user.click(button(/^Archived/));
    await user.click(button(/^Active/));

    // Cleared for real. Ignoring it per-render instead would re-select it the
    // moment Membership had matches again, which reads as the filter acting
    // on its own.
    expect(button('Membership (1)').className).not.toContain('active');
    expect(cardTitles()).toEqual(['Guild Membership']);
  });

  it('counts the Other-type event under the Other button', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    await user.click(button(/^Archived/));

    // The report behind this: two archived cards above a single Programs (1),
    // because the Other-type event was counted by no button at all. The row
    // now accounts for both.
    expect(button('Programs (1)')).toBeTruthy();
    expect(button('Other (1)')).toBeTruthy();

    await user.click(button(/^Other/));

    expect(cardTitles()).toEqual(['Archived Other']);
  });

  // The catch-all must not widen what a scoped admin sees: 'Other' is a filter
  // value now, but it is not in their allowed list, so those events stay out.
  it('keeps Other-type events away from a Programs-only admin', async () => {
    render(
      <RegistrationPanel
        allowedActivityFilters={['Programs']}
        canManageEvents
        currentUserProfile={{}}
      />
    );

    await userEvent.setup().click(button(/^Archived/));

    expect(cardTitles()).toEqual(['Archived Class']);
    expect(screen.queryByRole('button', { name: /^Other/ })).toBeNull();
  });

  it('still narrows the activity counts to the selected status', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(button('Programs (0)')).toBeTruthy();

    await user.click(button(/^Archived/));

    // The archived Class (Full Day) counts as Programs; the Membership signup
    // is published, so it leaves the Archived activity tallies entirely.
    expect(button('Programs (1)')).toBeTruthy();
    expect(button('Membership (0)')).toBeTruthy();
  });
});
