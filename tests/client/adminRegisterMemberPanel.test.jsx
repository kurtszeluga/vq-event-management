import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMembershipAnswerErrors,
  sanitizeMembershipAnswers
} from '../../shared/membershipQuestions.js';

vi.mock('../../src/services/registrationService.js', () => ({
  createAdminRegistration: vi.fn()
}));

const { createAdminRegistration } = await import('../../src/services/registrationService.js');
const { default: AdminRegisterMemberPanel } = await import(
  '../../src/components/admin/AdminRegisterMemberPanel.jsx'
);

const MEMBERS = [
  {
    email: 'ada@example.com',
    firstName: 'Ada',
    id: 'user-1',
    lastName: 'Lovelace',
    membershipStatus: 'Active',
    phone: '3526538188',
    status: 'Active',
    userId: 'user-1'
  },
  {
    email: 'grace@example.com',
    firstName: 'Grace',
    id: 'user-2',
    lastName: 'Hopper',
    phone: '9195551234',
    status: 'Active',
    userId: 'user-2'
  },
  {
    email: 'nophone@example.com',
    firstName: 'Nora',
    id: 'user-3',
    lastName: 'Phone',
    phone: '',
    status: 'Active',
    userId: 'user-3'
  },
  {
    email: 'inactive@example.com',
    firstName: 'Ivy',
    id: 'user-4',
    lastName: 'Inactive',
    phone: '9195551235',
    status: 'Inactive',
    userId: 'user-4'
  }
];

// Every fixture is a live, registrable event, because that is the only state
// this panel opens in: it refuses an unpublished or unlisted event outright,
// the same way the member-facing page does. The dates are needed because
// registrability is derived from them rather than from a stored flag.
const DAY_MS = 24 * 60 * 60 * 1000;
const local = (offsetMs) => new Date(Date.now() + offsetMs).toISOString().slice(0, 16);
const LIVE = {
  registrationCloseAt: local(7 * DAY_MS),
  registrationMode: 'now',
  registrationOpenAt: local(-7 * DAY_MS),
  status: 'Published',
  visibleFrom: local(-14 * DAY_MS),
  visibleUntil: local(14 * DAY_MS)
};

const FREE_EVENT = { ...LIVE, allowCashCheckPayment: false, cost: 0, id: 'event-1', isPaid: false, title: 'Guild Meeting' };
const PAID_CASH_CHECK_EVENT = { ...LIVE, allowCashCheckPayment: true, cost: 20, id: 'event-2', isPaid: true, title: 'Retreat' };
const PAID_UNSUPPORTED_EVENT = { ...LIVE, allowCashCheckPayment: false, cost: 20, id: 'event-3', isPaid: true, title: 'Workshop' };
const CASH_CHECK_ONLY_EVENT = {
  ...LIVE,
  allowCashCheckPayment: true,
  cashCheckOnly: true,
  cost: 20,
  id: 'event-4',
  isPaid: true,
  title: 'Hand Quilting Basics'
};

// Membership is an event type like any other, which is why the server applies
// the signup's own rules to an admin's request: the terms, the four questions
// and the mailing address.
const MEMBERSHIP_EVENT = {
  ...LIVE,
  allowCashCheckPayment: true,
  allowNonMemberRegistration: true,
  cost: 50,
  eventType: 'Membership',
  id: 'event-5',
  isPaid: true,
  title: '2027 Annual Guild Membership'
};

function renderPanel(overrides = {}) {
  const props = {
    event: FREE_EVENT,
    onClose: vi.fn(),
    onRegistered: vi.fn(),
    open: true,
    users: MEMBERS,
    ...overrides
  };

  return { props, ...render(<AdminRegisterMemberPanel {...props} />) };
}

async function searchAndSelect(user, term, memberName) {
  await user.type(screen.getByLabelText('Search Members'), term);
  await user.click(screen.getByRole('button', { name: new RegExp(memberName) }));
}

beforeEach(() => {
  createAdminRegistration.mockReset();
});

afterEach(cleanup);

describe('rendering', () => {
  it('renders nothing when closed', () => {
    renderPanel({ open: false });
    expect(screen.queryByText('Register A Member')).toBeNull();
  });

  it('shows no search results until at least 2 characters are typed', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.type(screen.getByLabelText('Search Members'), 'a');
    expect(screen.queryByText('ada@example.com')).toBeNull();

    await user.type(screen.getByLabelText('Search Members'), 'd');
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
  });

  it('matches on name, email, or phone', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.type(screen.getByLabelText('Search Members'), '919555');
    expect(screen.getByText('grace@example.com')).toBeInTheDocument();
    expect(screen.queryByText('ada@example.com')).toBeNull();
  });

  it('shows a "no members found" message for a non-matching search', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.type(screen.getByLabelText('Search Members'), 'zzzzz');
    // Names the way out as well as the dead end, since an empty search is the
    // moment an admin finds out the person is not in the system.
    expect(
      screen.getByText('No members found. If they are not in the system, enter them below.')
    ).toBeInTheDocument();
  });
});

describe('selecting a member', () => {
  it('shows the profile name and phone read-only, with no editable fields', async () => {
    const user = userEvent.setup();
    renderPanel();

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('(352) 653-8188')).toBeInTheDocument();
    expect(screen.queryByLabelText('First Name *')).toBeNull();
    expect(screen.queryByLabelText('Last Name *')).toBeNull();
    expect(screen.queryByLabelText('Phone *')).toBeNull();
    expect(screen.getByText(/cannot be edited here/)).toBeInTheDocument();
  });

  it('shows account status and membership status - useful context at the moment a member is picked', async () => {
    const user = userEvent.setup();
    renderPanel();

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText('Account Status')).toBeInTheDocument();
    expect(screen.getByText('Membership Status')).toBeInTheDocument();
    expect(screen.getAllByText('Active')).toHaveLength(2);
  });

  it('shows a non-Active membership status as-is, distinct from account status', async () => {
    const user = userEvent.setup();
    renderPanel({
      users: [
        ...MEMBERS,
        {
          email: 'lapsed@example.com',
          firstName: 'Lex',
          id: 'user-7',
          lastName: 'Lapsed',
          membershipStatus: 'Inactive',
          phone: '9195557777',
          status: 'Active',
          userId: 'user-7'
        }
      ]
    });

    await searchAndSelect(user, 'lapsed', 'Lex Lapsed');

    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });

  it('shows N/A for a Super User\'s membership status - they are not tracked as a Guild member', async () => {
    const user = userEvent.setup();
    renderPanel({
      users: [
        ...MEMBERS,
        {
          email: 'owner@example.com',
          firstName: 'Owen',
          id: 'user-6',
          lastName: 'Owner',
          phone: '9195558888',
          role: 'Super User',
          userId: 'user-6'
        }
      ]
    });

    await searchAndSelect(user, 'owner', 'Owen Owner');

    expect(screen.getByText('N/A')).toBeInTheDocument();
  });

  it('returns to search when Change is clicked, clearing the selected member', async () => {
    const user = userEvent.setup();
    renderPanel();

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Change' }));

    expect(screen.getByLabelText('Search Members')).toBeInTheDocument();
    expect(screen.queryByText('(352) 653-8188')).toBeNull();
  });
});

describe('incomplete member profiles', () => {
  // This used to block. It put the admin somewhere this form cannot get them
  // out of: the phone is read-only here, so the only way forward was to
  // abandon the registration, edit the profile and come back - for a member
  // who may simply never have given the guild a number.
  it('says a member has no phone on file, and registers them anyway', async () => {
    const user = userEvent.setup();
    renderPanel();

    await searchAndSelect(user, 'nophone', 'Nora Phone');

    expect(screen.getByText(/has no phone number/)).toBeInTheDocument();
    expect(screen.getByText(/You can register them anyway/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalled());
    expect(createAdminRegistration.mock.calls[0][0].phone).toBe('');
  });

  // Told apart from an absent one, because a half-typed number is a mistake
  // worth naming rather than a gap.
  it('says when a phone number is there but incomplete, and still registers', async () => {
    const user = userEvent.setup();

    renderPanel({
      users: [{
        email: 'short@example.com',
        firstName: 'Shona',
        id: 'user-9',
        lastName: 'Short',
        membershipStatus: 'Active',
        phone: '91955',
        status: 'Active',
        userId: 'user-9'
      }]
    });

    await searchAndSelect(user, 'short', 'Shona Short');

    expect(screen.getByText(/incomplete phone number/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });

  // The two that genuinely stop a registration record being usable still do.
  it('still blocks a member with no name on file', async () => {
    const user = userEvent.setup();

    renderPanel({
      users: [{
        email: 'noname@example.com',
        firstName: '',
        id: 'user-8',
        lastName: '',
        membershipStatus: 'Active',
        name: 'noname@example.com',
        phone: '9195551236',
        status: 'Active',
        userId: 'user-8'
      }]
    });

    await searchAndSelect(user, 'noname', 'noname@example.com');

    expect(screen.getByText(/missing a name/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();
    expect(createAdminRegistration).not.toHaveBeenCalled();
  });

  it('blocks submission with an admin-oriented message for an inactive account, instead of the server\'s reactivation error ever being reached', async () => {
    const user = userEvent.setup();
    renderPanel();

    await searchAndSelect(user, 'inactive', 'Ivy Inactive');

    expect(screen.getByText(/account is Inactive, not Active/)).toBeInTheDocument();
    expect(screen.getByText(/Reactivate them via User Controls/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();
    expect(createAdminRegistration).not.toHaveBeenCalled();
  });

  it('does not block an archived member with the generic "Unknown" status, and names it Archived specifically', async () => {
    const user = userEvent.setup();
    renderPanel({
      users: [
        ...MEMBERS,
        {
          archivedDate: '2026-01-01',
          email: 'archived@example.com',
          firstName: 'Ann',
          id: 'user-5',
          lastName: 'Archived',
          phone: '9195559999',
          userId: 'user-5'
        }
      ]
    });

    await searchAndSelect(user, 'archived', 'Ann Archived');

    expect(screen.getByText(/account is Archived, not Active/)).toBeInTheDocument();
  });

  it('never blocks a Super User, even one whose status field was never explicitly set', async () => {
    const user = userEvent.setup();
    renderPanel({
      users: [
        ...MEMBERS,
        {
          email: 'owner@example.com',
          firstName: 'Owen',
          id: 'user-6',
          lastName: 'Owner',
          phone: '9195558888',
          role: 'Super User',
          userId: 'user-6'
        }
      ]
    });

    await searchAndSelect(user, 'owner', 'Owen Owner');

    expect(screen.queryByText(/not Active/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });
});

describe('payment messaging by event type', () => {
  it('shows no payment required for a free event', async () => {
    const user = userEvent.setup();
    renderPanel({ event: FREE_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/no payment is required/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });

  it('shows cash/check messaging with the cost for a paid, cash-check-enabled event', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/pay by cash or check later/)).toBeInTheDocument();
    expect(screen.getByText(/\$20\.00/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });

  // The server has the same guard independently (create-registration.js);
  // this is the client half that should mean it is never actually reached.
  it('disables the submit button and explains why for a paid event with no cash/check option', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_UNSUPPORTED_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/does not support/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();
  });

  // A cash/check-only event forces allowCashCheckPayment true on save, so it
  // reaches this panel already accepted - no override checkbox, same as a
  // regular paid event that opts into cash/check.
  it('shows cash/check messaging with no override needed for a cash/check-only event', async () => {
    const user = userEvent.setup();
    renderPanel({ event: CASH_CHECK_ONLY_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/pay by cash or check later/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Override/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });
});

describe('admin cash/check override', () => {
  it('disables submit until the override checkbox is checked for an unsupported paid event', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_UNSUPPORTED_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /Override/ }));

    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
    expect(screen.getByText(/pay by cash or check later/)).toBeInTheDocument();
  });

  it('sends allowCashCheckOverride and cash-check-later once the override is checked', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    renderPanel({ event: PAID_UNSUPPORTED_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('checkbox', { name: /Override/ }));
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
    expect(createAdminRegistration.mock.calls[0][0]).toMatchObject({
      allowCashCheckOverride: true,
      paymentPreference: 'cash-check-later'
    });
  });

  it('does not offer the override for a free event or an already cash/check-supported paid event', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.queryByRole('checkbox', { name: /Override/ })).toBeNull();
  });
});

describe('duplicate registration detection', () => {
  const EXISTING_REGISTRATION = { eventId: 'event-2', status: 'Registered', userId: 'user-1' };

  it('warns as soon as a member with an active registration is selected, before any submit attempt', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_CASH_CHECK_EVENT, existingRegistrations: [EXISTING_REGISTRATION] });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/already has an active registration/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();
    expect(createAdminRegistration).not.toHaveBeenCalled();
  });

  it('does not warn when the member\'s only registration for this event was cancelled', async () => {
    const user = userEvent.setup();
    renderPanel({
      event: PAID_CASH_CHECK_EVENT,
      existingRegistrations: [{ ...EXISTING_REGISTRATION, status: 'Cancelled' }]
    });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.queryByText(/already has an active registration/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });

  it('clears the warning once Change selects a different, unregistered member', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_CASH_CHECK_EVENT, existingRegistrations: [EXISTING_REGISTRATION] });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    expect(screen.getByText(/already has an active registration/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Change' }));
    await searchAndSelect(user, 'grace', 'Grace Hopper');

    expect(screen.queryByText(/already has an active registration/)).toBeNull();
  });
});

describe('event at capacity', () => {
  it('requires an explicit waitlist confirmation before submitting, not just inline copy', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Waitlisted' });
    renderPanel({ event: FREE_EVENT, isFull: true });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    expect(screen.getByText(/cannot be given.*an active seat/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    // Blocked on a confirmation dialog - the server call has not happened yet.
    expect(createAdminRegistration).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Event Full - Add To Waitlist Instead?' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add To Waitlist' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
  });

  it('going back from the waitlist confirmation does not submit', async () => {
    const user = userEvent.setup();
    renderPanel({ event: FREE_EVENT, isFull: true });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Register Member' }));
    await user.click(screen.getByRole('button', { name: 'Go Back' }));

    expect(createAdminRegistration).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Event Full - Add To Waitlist Instead?' })).toBeNull();
  });

  it('does not show full-event copy or the confirmation dialog when the event is not full', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    renderPanel({ event: FREE_EVENT, isFull: false });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    expect(screen.queryByText(/cannot be given.*an active seat/)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
  });

  it('does not offer the payment-received prompt when the event is full', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_CASH_CHECK_EVENT, isFull: true });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.queryByText(/Payment was already received/)).toBeNull();
  });
});

describe('payment already received', () => {
  it('is not offered for a free event', async () => {
    const user = userEvent.setup();
    renderPanel({ event: FREE_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.queryByText(/Payment was already received/)).toBeNull();
  });

  it('requires a method once checked, disabling submit until one is picked', async () => {
    const user = userEvent.setup();
    renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('checkbox', { name: /Payment was already received/ }));

    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();

    await user.click(screen.getByRole('radio', { name: 'Cash' }));

    expect(screen.getByRole('button', { name: 'Register Member' })).not.toBeDisabled();
  });

  it('sends paymentReceived and the chosen method when checked', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('checkbox', { name: /Payment was already received/ }));
    await user.click(screen.getByRole('radio', { name: 'Check' }));
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
    expect(createAdminRegistration.mock.calls[0][0]).toMatchObject({
      paymentReceived: true,
      paymentReceivedMethod: 'Check'
    });
  });

  it('does not send paymentReceived when left unchecked', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
    expect(createAdminRegistration.mock.calls[0][0]).toMatchObject({
      paymentReceived: false,
      paymentReceivedMethod: ''
    });
  });

  it('unchecking the box clears a previously chosen method', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    const checkbox = screen.getByRole('checkbox', { name: /Payment was already received/ });
    await user.click(checkbox);
    await user.click(screen.getByRole('radio', { name: 'Cash' }));
    await user.click(checkbox);
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
    expect(createAdminRegistration.mock.calls[0][0]).toMatchObject({
      paymentReceived: false,
      paymentReceivedMethod: ''
    });
  });
});

describe('submitting', () => {
  it('sends the expected payload and reports success without calling onClose directly, and never sends profileUpdates', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    const { props } = renderPanel({ event: PAID_CASH_CHECK_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));

    const payload = createAdminRegistration.mock.calls[0][0];
    expect(payload).toMatchObject({
      email: 'ada@example.com',
      eventId: 'event-2',
      name: 'Ada Lovelace',
      paymentPreference: 'cash-check-later',
      phone: '3526538188',
      profileUserId: 'user-1'
    });
    expect(payload.profileUpdates).toBeUndefined();

    // The parent (RegistrationPanel), not this component, closes the modal -
    // it needs to show a success message first.
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onRegistered).toHaveBeenCalledWith({ registrationId: 'reg-1', status: 'Registered' });
  });

  it('sends an empty paymentPreference for a free event', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ registrationId: 'reg-1', status: 'Registered' });
    renderPanel({ event: FREE_EVENT });

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalledTimes(1));
    expect(createAdminRegistration.mock.calls[0][0].paymentPreference).toBe('');
  });

  it('shows the server error and keeps the selected member on failure', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockRejectedValue(
      new Error('This account cannot register members on their behalf.')
    );
    const { props } = renderPanel();

    await searchAndSelect(user, 'ada', 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Register Member' }));

    await waitFor(() => {
      expect(screen.getByText('This account cannot register members on their behalf.')).toBeInTheDocument();
    });
    expect(props.onRegistered).not.toHaveBeenCalled();
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
  });
});

describe('an event that cannot take registrations', () => {
  it('refuses a listing dated into the future, with the reason and no form', () => {
    // The member-facing page does the same thing. The server refuses these
    // too, but it did so only after an admin had searched for a member and
    // filled the whole form in.
    renderPanel({ event: { ...FREE_EVENT, visibleFrom: local(14 * DAY_MS) } });

    expect(screen.getByText(/not listed on the website until/i)).toBeTruthy();
    expect(screen.queryByLabelText('Search Members')).toBeNull();
    expect(screen.queryByRole('button', { name: /register member/i })).toBeNull();
  });

  it('refuses a draft', () => {
    renderPanel({ event: { ...FREE_EVENT, status: 'Draft' } });

    expect(screen.getByText(/still a draft/i)).toBeTruthy();
    expect(screen.queryByLabelText('Search Members')).toBeNull();
  });

  it('refuses a listing already removed from the site', () => {
    renderPanel({ event: { ...FREE_EVENT, visibleUntil: local(-DAY_MS) } });

    expect(screen.getByText(/removed from the website/i)).toBeTruthy();
    expect(screen.queryByLabelText('Search Members')).toBeNull();
  });

  it('refuses an event that registers through an external link', () => {
    // The Dec 11 luncheon case: listed, published, window open - and still not
    // registrable here, because the previous system owns it.
    renderPanel({
      event: { ...FREE_EVENT, externalRegistrationUrl: 'https://form.jotform.com/example' }
    });

    expect(screen.getByText(/handled through the link shown on the event listing/i)).toBeTruthy();
    expect(screen.queryByLabelText('Search Members')).toBeNull();
  });

  it('still offers the form for a live event', () => {
    renderPanel();

    expect(screen.getByLabelText('Search Members')).toBeTruthy();
  });
});

describe('Register Myself: the admin preselected', () => {
  // An admin registering themselves runs this same panel with their own
  // profile already chosen. It matters for a plain (non-Super) admin: the
  // member search only lists admin profiles for a Super User, so they could
  // never find themselves by typing.
  it('skips the search and opens with the admin already selected', () => {
    renderPanel({ initialMember: MEMBERS[0] });

    expect(screen.queryByLabelText('Search Members')).toBeNull();
    expect(screen.getAllByText(/Ada Lovelace/).length).toBeGreaterThan(0);
  });

  it('offers the cash/check payment-received prompt to them', () => {
    // The whole point of routing Register Myself through here: the server
    // honours a collected cash/check payment only for an admin-authorized
    // request, so the member-facing page can never offer this.
    renderPanel({ event: PAID_CASH_CHECK_EVENT, initialMember: MEMBERS[0] });

    expect(screen.getByText(/Payment was already received/i)).toBeTruthy();
  });

  it('still starts at the search when no one is preselected', () => {
    renderPanel();

    expect(screen.getByLabelText('Search Members')).toBeTruthy();
  });
});

// Reported 2026-12-05 with a screenshot: a member who already held a
// registration showed TWO red boxes at once - the duplicate, and "this event
// requires online card payment" - with no way to tell which was stopping the
// submit. Only the duplicate was: the payment one clears by ticking the
// override. profileIssue and profileWarning were already suppressed while a
// duplicate is showing; this one was not.
//
// The same screenshot showed Membership Status "Inactive" sitting directly
// under "already has an active registration", which reads as a contradiction.
// They are separate things, and the message now says so - setting a member
// Inactive does not release their registration.
describe('when the member already has a registration', () => {
  const DUPLICATE = { email: 'ada@example.com', eventId: 'event-3', status: 'Registered' };

  it('shows the duplicate as the only blocker', async () => {
    const user = userEvent.setup();

    renderPanel({ event: PAID_UNSUPPORTED_EVENT, existingRegistrations: [DUPLICATE] });
    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/already has an active registration/)).toBeInTheDocument();
    expect(screen.queryByText(/requires online card payment/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Register Member' })).toBeDisabled();
  });

  it('says that changing the membership status will not clear it', async () => {
    const user = userEvent.setup();

    renderPanel({ event: PAID_UNSUPPORTED_EVENT, existingRegistrations: [DUPLICATE] });
    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/membership status is a separate thing/i)).toBeInTheDocument();
    expect(screen.getByText(/refund or cancel that registration/i)).toBeInTheDocument();
  });

  it('still warns about card payment once the duplicate is out of the way', async () => {
    const user = userEvent.setup();

    renderPanel({ event: PAID_UNSUPPORTED_EVENT, existingRegistrations: [] });
    await searchAndSelect(user, 'ada', 'Ada Lovelace');

    expect(screen.getByText(/requires online card payment/)).toBeInTheDocument();
  });
});

// Reported 2026-12-07: an admin could only register somebody the guild
// already had a profile for, so a walk-in at the door could not be recorded
// at all - which is the case the coordinators were given these accounts for.
describe('registering somebody not in the system', () => {
  async function startNewPerson(user) {
    await user.click(screen.getByRole('button', { name: 'Register Someone Not In The System' }));
  }

  async function fillNewPerson(user, { email = 'walkin@example.com', first = 'Wanda', last = 'Walkin', phone = '' } = {}) {
    await user.type(screen.getByLabelText('First Name *'), first);
    await user.type(screen.getByLabelText('Last Name *'), last);
    await user.type(screen.getByLabelText('Email *'), email);

    if (phone) {
      await user.type(screen.getByLabelText('Phone'), phone);
    }
  }

  it('is offered without searching first', () => {
    renderPanel();

    // A coordinator at the door already knows the person is new; making them
    // type a name into a search box to be told so is a step for nothing.
    expect(
      screen.getByRole('button', { name: 'Register Someone Not In The System' })
    ).toBeInTheDocument();
  });

  it('sends no profileUserId, which is what marks it as a walk-in', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ status: 'Registered' });
    renderPanel();

    await startNewPerson(user);
    await fillNewPerson(user, { phone: '9195559999' });
    await user.click(screen.getByRole('button', { name: 'Register This Person' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalled());

    const [payload] = createAdminRegistration.mock.calls[0];

    expect('profileUserId' in payload).toBe(false);
    expect(payload.email).toBe('walkin@example.com');
    expect(payload.name).toBe('Wanda Walkin');
    expect(payload.phone).toBe('9195559999');
  });

  it('sends no profileUpdates, so a matched profile is never rewritten', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ status: 'Registered' });
    renderPanel();

    await startNewPerson(user);
    await fillNewPerson(user);
    await user.click(screen.getByRole('button', { name: 'Register This Person' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalled());

    // The whole reason the details are sent as name/email/phone rather than as
    // profileUpdates: a typed address can turn out to match a profile the
    // guild already holds, and profileUpdates would rewrite that person's name
    // and phone from this form.
    const [payload] = createAdminRegistration.mock.calls[0];

    expect('profileUpdates' in payload).toBe(false);
  });

  it('requires a name and a valid email, but not a phone', async () => {
    const user = userEvent.setup();
    renderPanel();

    await startNewPerson(user);

    const submit = screen.getByRole('button', { name: 'Register This Person' });

    expect(submit).toBeDisabled();

    await user.type(screen.getByLabelText('First Name *'), 'Wanda');
    expect(submit).toBeDisabled();

    await user.type(screen.getByLabelText('Last Name *'), 'Walkin');
    expect(submit).toBeDisabled();

    await user.type(screen.getByLabelText('Email *'), 'not-an-address');
    expect(submit).toBeDisabled();

    await user.type(screen.getByLabelText('Email *'), '@example.com');
    // Still no phone, deliberately: a gap worth having, not a reason the
    // registration cannot exist. Same rule as a picked member's profile.
    expect(submit).toBeEnabled();
  });

  it('points at the existing profile when the address is already known', async () => {
    const user = userEvent.setup();
    renderPanel();

    await startNewPerson(user);
    await fillNewPerson(user, { email: 'ada@example.com', first: 'Ada', last: 'L' });

    expect(screen.getByText(/already has a profile for that address/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Use That Profile' }));

    // Switched to the real member, so the account-status and phone checks come
    // with it and the registration lands on their record.
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
    expect(screen.queryByLabelText('First Name *')).toBeNull();
  });

  it('refuses a walk-in who already has an active registration', async () => {
    const user = userEvent.setup();
    renderPanel({
      existingRegistrations: [
        { email: 'walkin@example.com', eventId: 'event-1', id: 'reg-1', status: 'Registered' }
      ]
    });

    await startNewPerson(user);
    await fillNewPerson(user);

    expect(screen.getByText(/already has an active registration/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register This Person' })).toBeDisabled();
  });

  it('is offered on a membership signup too, under its own label', () => {
    // Blocked for a day while the terms question was open: an admin cannot
    // click the member's checkbox for them. Answered by the admin attesting
    // instead, so a new member can now be signed up at a meeting.
    renderPanel({ event: MEMBERSHIP_EVENT });

    expect(screen.getByRole('button', { name: 'Sign Up Someone New' })).toBeInTheDocument();
  });
});

describe('a walk-in whose address matches an unusable profile', () => {
  it('reports the profile problem rather than letting the server word it', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByRole('button', { name: 'Register Someone Not In The System' }));
    await user.type(screen.getByLabelText('First Name *'), 'Ivy');
    await user.type(screen.getByLabelText('Last Name *'), 'Inactive');
    await user.type(screen.getByLabelText('Email *'), 'inactive@example.com');

    // The server would say "Please confirm whether you want to reactivate the
    // matched profile", which is written for somebody reactivating their own.
    expect(screen.getByText(/Reactivate them via User Controls/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register This Person' })).toBeDisabled();
  });
});

// Recording a membership taken at a meeting. The admin cannot click the
// member's own terms checkbox, so they attest instead - the decision Kurt made
// on 2026-12-07 - and the panel asks for everything else the member-facing
// signup asks for, because it all lands on the same registration record.
describe('recording a membership for an existing member', () => {
  const ADDRESSED_MEMBER = {
    billingAddress: { city: 'Sanford', country: 'United States', postalCode: '27330', state: 'NC', street: '12 Quilt Lane' },
    email: 'addie@example.com',
    firstName: 'Addie',
    id: 'user-9',
    lastName: 'Address',
    membershipStatus: 'Unknown',
    phone: '9195550000',
    status: 'Active',
    userId: 'user-9'
  };

  async function answerQuestions(user) {
    await user.click(screen.getByRole('radio', { name: 'Cell Phone (Mobile)' }));
    await user.click(screen.getByRole('radio', { name: 'New Member' }));
    await user.click(screen.getByRole('radio', { name: 'No' }));
  }

  it('asks the signup questions and refuses to submit without them', async () => {
    const user = userEvent.setup();
    renderPanel({ event: MEMBERSHIP_EVENT, users: [ADDRESSED_MEMBER] });

    await searchAndSelect(user, 'addie', 'Addie');

    expect(screen.getByText('Membership Questions')).toBeInTheDocument();

    const submit = screen.getByRole('button', { name: 'Record Membership' });

    expect(submit).toBeDisabled();
    expect(screen.getByText(/Answer every required membership question/i)).toBeInTheDocument();
  });

  it('will not record it until the admin attests the terms', async () => {
    const user = userEvent.setup();
    renderPanel({ event: MEMBERSHIP_EVENT, users: [ADDRESSED_MEMBER] });

    await searchAndSelect(user, 'addie', 'Addie');
    await answerQuestions(user);

    expect(screen.getByRole('button', { name: 'Record Membership' })).toBeDisabled();
    expect(screen.getByText(/has been given the Guild terms and agrees/i)).toBeInTheDocument();
  });

  it('sends the attestation and the answers, and no terms version', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ status: 'Registered' });
    renderPanel({ event: MEMBERSHIP_EVENT, users: [ADDRESSED_MEMBER] });

    await searchAndSelect(user, 'addie', 'Addie');
    await answerQuestions(user);
    await user.click(screen.getByRole('checkbox', { name: /has been given the Guild terms/i }));
    await user.click(screen.getByRole('button', { name: 'Record Membership' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalled());

    const [payload] = createAdminRegistration.mock.calls[0];

    expect(payload.adminTermsAttested).toBe(true);
    // Never the member's own acceptance: that field is their act, and the
    // server only honours adminTermsAttested for an admin-authorized request.
    expect('termsAccepted' in payload).toBe(false);
    // The version in force is read server-side - this panel does not
    // subscribe to app settings, so a guess made here could name the wrong one.
    expect('termsVersion' in payload).toBe(false);
    // Run through the server's own sanitizer rather than compared to a shape
    // written out here. The first version of this test asserted the keys the
    // panel happened to send, which were the ones sanitizeMembershipAnswers
    // RETURNS rather than the ones it READS - so the test passed while every
    // real signup was refused with "Answer every required membership
    // question". Asserting on the far side of the sanitizer cannot do that.
    expect(sanitizeMembershipAnswers(payload.membershipAnswers)).toEqual({
      membershipPhoneType: 'cell',
      membershipRenewalType: 'new',
      membershipSkills: '',
      membershipVeteran: 'no'
    });
    expect(getMembershipAnswerErrors(payload.membershipAnswers)).toEqual({});
  });

  it('never sends profileUpdates for a member the guild already holds', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ status: 'Registered' });
    renderPanel({ event: MEMBERSHIP_EVENT, users: [ADDRESSED_MEMBER] });

    await searchAndSelect(user, 'addie', 'Addie');
    await answerQuestions(user);
    await user.click(screen.getByRole('checkbox', { name: /has been given the Guild terms/i }));
    await user.click(screen.getByRole('button', { name: 'Record Membership' }));

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalled());

    // Their address comes from their profile, which this form does not edit. A
    // billingAddress-only update would arrive at the server with the name and
    // phone sanitized to '' and wipe them.
    const [payload] = createAdminRegistration.mock.calls[0];

    expect('profileUpdates' in payload).toBe(false);
  });

  it('says where to fix a profile with no mailing address', async () => {
    const user = userEvent.setup();
    renderPanel({
      event: MEMBERSHIP_EVENT,
      users: [{ ...ADDRESSED_MEMBER, billingAddress: null }]
    });

    await searchAndSelect(user, 'addie', 'Addie');
    await answerQuestions(user);

    // The guild posts to its members and the coordinator reads the address off
    // the sheet, so a membership cannot be taken without one.
    expect(screen.getByText(/no complete mailing address on their profile/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Record Membership' })).toBeDisabled();
  });
});

describe('signing up a brand-new member at a meeting', () => {
  async function fillNewMember(user) {
    await user.click(screen.getByRole('button', { name: 'Sign Up Someone New' }));
    await user.type(screen.getByLabelText('First Name *'), 'Nina');
    await user.type(screen.getByLabelText('Last Name *'), 'Newcomer');
    await user.type(screen.getByLabelText('Email *'), 'nina@example.com');
    await user.click(screen.getByRole('radio', { name: 'Cell Phone (Mobile)' }));
    await user.click(screen.getByRole('radio', { name: 'New Member' }));
    await user.click(screen.getByRole('radio', { name: 'No' }));
  }

  it('types the address, because there is no profile to read it from', async () => {
    const user = userEvent.setup();
    createAdminRegistration.mockResolvedValue({ status: 'Registered' });
    renderPanel({ event: MEMBERSHIP_EVENT, users: [] });

    await fillNewMember(user);

    const submit = screen.getByRole('button', { name: 'Record Membership' });

    expect(submit).toBeDisabled();
    expect(screen.getByText(/Enter a complete mailing address/i)).toBeInTheDocument();

    await user.type(screen.getByLabelText('Street *'), '9 Thimble Road');
    await user.type(screen.getByLabelText('City *'), 'Sanford');
    await user.selectOptions(screen.getByLabelText('State *'), 'NC');
    await user.type(screen.getByLabelText('ZIP *'), '27330');
    await user.click(screen.getByRole('checkbox', { name: /has been given the Guild terms/i }));
    await user.click(submit);

    await waitFor(() => expect(createAdminRegistration).toHaveBeenCalled());

    const [payload] = createAdminRegistration.mock.calls[0];

    expect('profileUserId' in payload).toBe(false);
    expect(payload.adminTermsAttested).toBe(true);
    expect(payload.profileUpdates.billingAddress).toEqual({
      city: 'Sanford',
      postalCode: '27330',
      state: 'NC',
      street: '9 Thimble Road'
    });
  });

  it('sends them to the existing profile when the address is already known', async () => {
    const user = userEvent.setup();
    renderPanel({ event: MEMBERSHIP_EVENT });

    await user.click(screen.getByRole('button', { name: 'Sign Up Someone New' }));
    await user.type(screen.getByLabelText('First Name *'), 'Ada');
    await user.type(screen.getByLabelText('Last Name *'), 'Lovelace');
    await user.type(screen.getByLabelText('Email *'), 'ada@example.com');

    // Otherwise the typed address and answers would be read off a record this
    // form is not allowed to edit, so what the admin typed would be silently
    // dropped - the server ignores typed details against an existing profile.
    expect(screen.getByText(/Use that profile so the membership goes on their record/i))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Record Membership' })).toBeDisabled();
  });
});
