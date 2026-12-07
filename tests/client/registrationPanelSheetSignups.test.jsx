import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

// Dated today so every card lands in whatever the panel's default year filter
// resolves to at run time. This test is about the capacity pill.
const TODAY = new Date().toISOString().slice(0, 10);

const EVENTS = [
  ['evt-door', { capacity: 20, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Scrap Basket' }],
  ['evt-full', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Full By Hand' }],
  ['evt-online', { capacity: 10, date: TODAY, eventType: 'Workshop', status: 'Published', title: 'Online Only' }]
];

const REGISTRATIONS = [
  ['reg-door-a', { eventId: 'evt-door', email: 'ada@example.com', name: 'Ada Lovelace', registrationDate: TODAY, status: 'Registered' }],
  ['reg-door-b', { eventId: 'evt-door', email: 'grace@example.com', name: 'Grace Hopper', registrationDate: TODAY, status: 'Registered' }],
  ['reg-full-a', { eventId: 'evt-full', email: 'mary@example.com', name: 'Mary Jackson', registrationDate: TODAY, status: 'Registered' }],
  ['reg-full-b', { eventId: 'evt-full', email: 'joan@example.com', name: 'Joan Clarke', registrationDate: TODAY, status: 'Registered' }],
  ['reg-online', { eventId: 'evt-online', email: 'katherine@example.com', name: 'Katherine Johnson', registrationDate: TODAY, status: 'Registered' }]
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

// Eight rows typed into one event's sheet, none in the others.
vi.mock('../../src/services/eventRegistrationSheet.js', () => ({
  getEventRegistrationSheet: async () => null,
  subscribeToRegistrationSheetSignupCounts: (onNext) => {
    onNext({ 'evt-door': 8, 'evt-full': 8 });
    return () => {};
  }
}));

const { default: RegistrationPanel } = await import('../../src/components/admin/RegistrationPanel.jsx');

function cardFor(title) {
  return screen.getByText(title).closest('.registration-event-card');
}

afterEach(cleanup);

describe('Registrations capacity with hand-entered sheet signups', () => {
  it('counts the sheet rows against capacity and says how many came from there', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    // Two online and eight at the door against twenty seats. Without the
    // sheet rows this read 2/20 filled (18 open), over a table of two.
    expect(cardFor('Scrap Basket').textContent).toContain('10/20 filled (10 open, 8 from the sheet)');
  });

  it('fills an event whose last seats went at the door', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(cardFor('Full By Hand').textContent).toContain('10/10 filled (0 open, 8 from the sheet)');
  });

  it('says nothing about a sheet for an event that has no rows in one', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    const card = cardFor('Online Only').textContent;

    expect(card).toContain('1/10 filled (9 open)');
    expect(card).not.toContain('from the sheet');
  });
});
