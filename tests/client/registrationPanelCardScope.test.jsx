import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

// Every event falls on today, so they all land in whatever the panel's default
// year filter resolves to at run time. This test is about which events get a
// card at all and what their pills say, not about the date filter.
const TODAY = new Date().toISOString().slice(0, 10);

const EVENTS = [
  ['evt-registered', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Registered Workshop' }],
  ['evt-empty', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Nobody Signed Up' }],
  ['evt-cancelled', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Everyone Cancelled' }],
  ['evt-rebooked', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Cancelled Then Rebooked' }],
  ['evt-double', { capacity: 2, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Two Seats One Member' }],
  ['evt-archived', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Archived', title: 'Archived Workshop' }],
  ['evt-retreat', { capacity: 10, date: TODAY, eventType: 'Retreat', status: 'Published', title: 'Empty Retreat' }]
];

const REGISTRATIONS = [
  ['reg-registered', {
    eventId: 'evt-registered', email: 'ada@example.com', name: 'Ada Lovelace', registrationDate: TODAY, status: 'Registered'
  }],
  ['reg-cancelled', {
    eventId: 'evt-cancelled', email: 'grace@example.com', name: 'Grace Hopper', registrationDate: TODAY, status: 'Cancelled'
  }],
  // One member, two records: the cancellation and the signup that replaced it.
  ['reg-rebooked-old', {
    eventId: 'evt-rebooked', email: 'mary@example.com', name: 'Mary Jackson', registrationDate: TODAY, status: 'Cancelled'
  }],
  ['reg-rebooked-new', {
    eventId: 'evt-rebooked', email: 'mary@example.com', name: 'Mary Jackson', registrationDate: TODAY, status: 'Registered'
  }],
  // One member holding two seats, which is how the server counts them.
  ['reg-double-a', {
    eventId: 'evt-double', email: 'joan@example.com', name: 'Joan Clarke', registrationDate: TODAY, status: 'Registered'
  }],
  ['reg-double-b', {
    eventId: 'evt-double', email: 'joan@example.com', name: 'Joan Clarke', registrationDate: TODAY, status: 'Registered'
  }],
  ['reg-archived', {
    eventId: 'evt-archived', email: 'katherine@example.com', name: 'Katherine Johnson', registrationDate: TODAY, status: 'Registered'
  }]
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

function cardFor(title) {
  return screen.getByText(title).closest('.registration-event-card');
}

afterEach(cleanup);

describe('Registrations card scope', () => {
  it('gives a card only to events that someone has registered for', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(screen.getByText('Registered Workshop')).toBeTruthy();
    expect(screen.queryByText('Nobody Signed Up')).toBeNull();
    expect(screen.queryByText('Empty Retreat')).toBeNull();
  });

  it('keeps an event whose only registration is cancelled', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    const card = cardFor('Everyone Cancelled');

    expect(card).toBeTruthy();
    expect(card.textContent).toContain('1 Cancelled');
    expect(card.textContent).toContain('0 Registered');
  });

  it('counts a cancelled record even when the same member registered again', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    const card = cardFor('Cancelled Then Rebooked');

    // Combining by registrant used to decide these numbers, so the cancelled
    // record was absorbed into the registered one and the pill read zero.
    expect(card.textContent).toContain('1 Registered');
    expect(card.textContent).toContain('1 Cancelled');
    expect(card.textContent).toContain('1 registrant (2 records)');
  });

  it('reports capacity by seats held, not by distinct registrants', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    const card = cardFor('Two Seats One Member');

    // Two records for one member hold two seats on the server, which is what
    // makes this event full. Counting registrants said 1/2 with a seat open.
    expect(card.textContent).toContain('2/2 filled (0 open)');
  });

  it('counts the filter buttons to match the cards each one shows', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    // Four active events have registrations; the fifth active one and the
    // empty retreat have none, and the archived one is counted on its own.
    expect(screen.getByRole('button', { name: 'Active (4)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Archived (1)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Workshops (4)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retreat (0)' })).toBeTruthy();
    expect(screen.getAllByText(/registrants?$|registrant \(/).length).toBe(4);

    // The activity count used to ignore the Active/Archived filter, so it
    // reported the archived workshop too and read one higher than the list.
    await user.click(screen.getByRole('button', { name: /^Archived/ }));

    expect(screen.getByRole('button', { name: 'Workshops (1)' })).toBeTruthy();
    expect(screen.getByText('Archived Workshop')).toBeTruthy();
    expect(screen.queryByText('Registered Workshop')).toBeNull();
  });

  it('still opens the drilled-in view for an event with no registrations', async () => {
    const user = userEvent.setup();
    render(
      <RegistrationPanel
        canManageEvents
        canRegisterOthers
        currentUserProfile={{}}
        initialEventId="evt-empty"
      />
    );

    // The card list leaves this event out, but Register A Member lives in the
    // drilled-in view and a first registration has to come from somewhere.
    expect(await screen.findByText('No registrations yet')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Register A Member' }));
    expect(screen.getByRole('heading', { name: 'Register A Member' })).toBeTruthy();
  });
});
