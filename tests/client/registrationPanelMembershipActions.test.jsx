import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

// Asked for on 2026-12-05: "fix the registration panel too so it matches".
//
// EventList had already been corrected so a Membership card offers Register A
// Member and not Register Myself. RegistrationPanel carries its own copy of
// that gate and still hid both, so the same event showed different controls
// depending on which tab you reached it from - and from the Registrations tab
// there was no way to sign anybody up for membership at all.

const TODAY = new Date().toISOString().slice(0, 10);

const EVENTS = [
  ['evt-membership', {
    cost: 50,
    eventType: 'Membership',
    isPaid: true,
    membershipYear: 2027,
    status: 'Published',
    title: '2027 Annual Guild Membership'
  }],
  ['evt-class', {
    capacity: 10,
    date: TODAY,
    eventType: 'Class (Half Day)',
    status: 'Published',
    title: 'Binding Basics'
  }]
];

const REGISTRATIONS = [
  ['reg-membership', {
    email: 'ada@example.com',
    eventId: 'evt-membership',
    eventType: 'Membership',
    name: 'Ada Lovelace',
    registrationDate: TODAY,
    status: 'Registered'
  }],
  ['reg-class', {
    email: 'grace@example.com',
    eventId: 'evt-class',
    eventType: 'Class (Half Day)',
    name: 'Grace Hopper',
    registrationDate: TODAY,
    status: 'Registered'
  }]
];

const toDocs = (entries) => entries.map(([id, data]) => ({ data: () => data, id }));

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

const { default: RegistrationPanel } = await import(
  '../../src/components/admin/RegistrationPanel.jsx'
);

afterEach(cleanup);

function cardFor(title) {
  const heading = screen.getByText(title);

  return heading.closest('article') || heading.parentElement.parentElement;
}

function renderPanel(props = {}) {
  return render(
    <RegistrationPanel
      canManageEvents
      canRegisterOthers
      currentUserProfile={{ id: 'admin-1', role: 'Super User' }}
      {...props}
    />
  );
}

describe('a Membership event card', () => {
  it('offers Register A Member', () => {
    renderPanel();

    expect(within(cardFor('2027 Annual Guild Membership')).getByText('Register A Member')).toBeTruthy();
  });

  it('does not offer Register Myself, which is the same action on a signup', () => {
    renderPanel();

    expect(within(cardFor('2027 Annual Guild Membership')).queryByText('Register Myself')).toBeNull();
  });

  it('offers neither without the permission', () => {
    renderPanel({ canRegisterOthers: false });

    const card = cardFor('2027 Annual Guild Membership');

    expect(within(card).queryByText('Register A Member')).toBeNull();
    expect(within(card).queryByText('Register Myself')).toBeNull();
  });
});

describe('an ordinary class card', () => {
  it('still gets both controls', () => {
    renderPanel();

    const card = cardFor('Binding Basics');

    expect(within(card).getByText('Register A Member')).toBeTruthy();
    expect(within(card).getByText('Register Myself')).toBeTruthy();
  });
});
