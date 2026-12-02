import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

// The shape production actually had: a Membership signup carries no date at
// all - the event form deliberately never asks for one - and the Registrations
// card defaults to the current year. A dated event from an EARLIER year is
// here to prove the year filter still bites.
const LAST_YEAR = `${new Date().getFullYear() - 1}-06-15`;

const EVENTS = [
  ['evt-membership', { date: '', eventType: 'Membership', status: 'Published', title: 'TESTING 2027 Guild Membership' }],
  ['evt-challenge', { date: '', eventType: 'Challenges', status: 'Published', title: 'Undated Challenge' }],
  ['evt-off-year', { date: LAST_YEAR, eventType: 'Workshop', status: 'Published', title: 'Earlier Year Workshop' }]
];

const REGISTRATIONS = [
  // Cancelled, exactly as the live one was: the card still has to appear.
  ['reg-membership', {
    email: 'ada@example.com', eventDate: '', eventId: 'evt-membership', eventType: 'Membership', name: 'Ada Lovelace', status: 'Cancelled'
  }],
  ['reg-challenge', {
    email: 'grace@example.com', eventDate: '', eventId: 'evt-challenge', eventType: 'Challenges', name: 'Grace Hopper', status: 'Registered'
  }],
  ['reg-off-year', {
    email: 'mary@example.com', eventDate: LAST_YEAR, eventId: 'evt-off-year', eventType: 'Workshop', name: 'Mary Jackson', status: 'Registered'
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

const { default: RegistrationPanel } = await import('../../src/components/admin/RegistrationPanel.jsx');

afterEach(cleanup);

describe('an event with no date', () => {
  it('shows a dateless Membership signup in the default view', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    // The year filter defaults to the current one, and a dateless event used
    // to fail it unless its type was Challenges - which hid a live Membership
    // registration behind a filter nobody knew to clear.
    expect(screen.getByText('TESTING 2027 Guild Membership')).toBeTruthy();
    expect(screen.getByText('Undated Challenge')).toBeTruthy();
  });

  it('still hides a dated event from an earlier year', () => {
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    // The guard on the change above: no date means the year cannot disagree,
    // not that the year filter stopped being applied.
    expect(screen.queryByText('Earlier Year Workshop')).toBeNull();
  });

  it('counts the dateless events and keeps them under the Membership filter', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(screen.getByRole('button', { name: 'Membership (1)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Challenges (1)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Workshops (0)' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /^Membership/ }));

    expect(screen.getByText('TESTING 2027 Guild Membership')).toBeTruthy();
    expect(screen.queryByText('Undated Challenge')).toBeNull();
  });

  it('reaches the earlier year through All Years, with no quarter buttons left', async () => {
    const user = userEvent.setup();
    render(<RegistrationPanel canManageEvents currentUserProfile={{}} />);

    expect(screen.queryByRole('button', { name: /Quarter|^Q[1-4] / })).toBeNull();

    await user.selectOptions(screen.getByRole('combobox'), '');

    expect(screen.getByText('Earlier Year Workshop')).toBeTruthy();
    expect(screen.getByText('TESTING 2027 Guild Membership')).toBeTruthy();
  });
});
