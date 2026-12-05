import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Kurt, 2026-12-05, looking at a profile whose dues had just been paid by
// card: "user controls doesn't look right, payment method?"
//
// The panel offers Cash, Check and Comped - the three things an admin does by
// hand - so a stored method of 'Online', written by the server when dues are
// paid by card, matched no option. A controlled select whose value matches
// nothing falls back to the first option, so the form read "Not recorded until
// paid" directly beneath Payment Status "Paid" and Amount Paid "11".
//
// The money was recorded correctly throughout; only this control lied about
// it. Which is its own kind of bad: an admin who believes the form and picks
// Cash to "fix" it turns a true record into a false one.

const CARD_PAID = {
  id: 'member-1',
  billingAddress: {},
  email: 'member@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  membershipPaymentAmount: 11,
  membershipPaymentMethod: 'Online',
  membershipPaymentNote: 'Membership dues recorded from the registration (Online).',
  membershipPaymentStatus: 'Paid',
  membershipStatus: 'Active',
  name: 'Ada Lovelace',
  permissions: {},
  phone: '',
  profileTags: [],
  role: 'General User',
  status: 'Active',
  userId: 'member-1'
};

let listedUser = CARD_PAID;

vi.mock('../../src/lib/firebase.js', () => ({ auth: {}, db: {} }));

vi.mock('../../src/services/userService.js', () => ({
  archiveUserProfile: vi.fn(),
  createUserByAdmin: vi.fn(),
  loadUserAuthStatus: vi.fn(() => Promise.resolve({})),
  reactivateUserProfile: vi.fn(),
  subscribeToUsers: (onNext) => {
    onNext({ docs: [{ id: listedUser.id, data: () => listedUser }] });
    return () => {};
  },
  updateUserPasswordByAdmin: vi.fn(),
  updateUserProfile: vi.fn(() => Promise.resolve())
}));

// The edit form seeds the payment fields from the member's latest payment row
// rather than from the profile, so the row is what decides what this control
// shows.
vi.mock('../../src/services/registrationService.js', () => ({
  fetchMembershipPaymentsForUser: () => Promise.resolve([
    {
      amount: 11,
      createdDate: new Date('2026-12-05T14:39:29Z'),
      entityId: 'member-1',
      method: 'Online',
      note: 'Membership dues recorded from the registration (Online).',
      status: 'Paid'
    }
  ]),
  subscribeToMembershipPaymentsForUser: (userIds, onNext) => {
    onNext({ docs: [] });
    return () => {};
  }
}));

const { default: UserControlPanel } = await import('../../src/components/admin/UserControlPanel.jsx');

afterEach(cleanup);
beforeEach(() => {
  listedUser = CARD_PAID;
});

async function openEditForm() {
  const user = userEvent.setup();

  render(
    <UserControlPanel
      canManageAdminUsers
      currentUserProfile={{ id: 'super-1', role: 'Super User', status: 'Active', userId: 'super-1' }}
    />
  );
  await user.click(await screen.findByRole('button', { name: /edit/i }));

  return user;
}

function methodSelect() {
  return within(screen.getByText('Payment Method').closest('label')).getByRole('combobox');
}

describe('a membership paid by card', () => {
  it('shows Online rather than falling back to the placeholder', async () => {
    await openEditForm();

    expect(methodSelect().value).toBe('Online');
    expect(
      within(methodSelect()).getByRole('option', { name: 'Online' })
    ).toBeInTheDocument();
  });

  it('still offers the methods an admin can actually record', async () => {
    await openEditForm();

    ['Cash', 'Check', 'Comped'].forEach((method) => {
      expect(within(methodSelect()).getByRole('option', { name: method })).toBeInTheDocument();
    });
  });
});

describe('a membership with an ordinary method', () => {
  it('is unchanged - no stray option is added', async () => {
    listedUser = { ...CARD_PAID, membershipPaymentMethod: 'Cash' };

    await openEditForm();

    const options = within(methodSelect())
      .getAllByRole('option')
      .map((option) => option.textContent.trim());

    expect(options).toEqual(['Not recorded until paid', 'Cash', 'Check', 'Comped']);
  });
});

// Kurt, 2026-12-05: "i still don't see the membership year in the user
// control edit card". It had been added to My Profile and to a registration's
// details, but not to the admin's own editor - which is where "is she paid
// up?" actually gets asked.
//
// Years are computed from the clock rather than hard-coded, so these keep
// meaning the same thing after 1 January.
const NEXT_YEAR = new Date().getFullYear() + 1;
const LAST_YEAR = new Date().getFullYear() - 1;

describe('the membership year', () => {
  it('is shown, with whether the dues are still current', async () => {
    listedUser = { ...CARD_PAID, membershipYearPaid: NEXT_YEAR };

    await openEditForm();

    expect(screen.getByText(`${NEXT_YEAR} (current)`)).toBeInTheDocument();
  });

  it('says so when the year has passed', async () => {
    listedUser = { ...CARD_PAID, membershipYearPaid: LAST_YEAR };

    await openEditForm();

    expect(screen.getByText(`${LAST_YEAR} (not current)`)).toBeInTheDocument();
  });

  it('reads "Not recorded" rather than blank when nothing is stored', async () => {
    listedUser = { ...CARD_PAID };
    delete listedUser.membershipYearPaid;

    await openEditForm();

    expect(screen.getByText('Not recorded')).toBeInTheDocument();
  });
});

// The Details view is a different block from the edit form, and the year was
// only added to the latter - so a screenshot of a refunded member on
// 2026-12-05 showed Membership Status and three payment fields with no year
// anywhere. Both views now carry it.
describe('the membership year in the details view', () => {
  async function openDetails() {
    const user = userEvent.setup();

    render(
      <UserControlPanel
        canManageAdminUsers
        currentUserProfile={{ id: 'super-1', role: 'Super User', status: 'Active', userId: 'super-1' }}
      />
    );
    await user.click(await screen.findByRole('button', { name: /details/i }));
  }

  it('sits beside the status it qualifies', async () => {
    listedUser = { ...CARD_PAID, membershipYearPaid: NEXT_YEAR };

    await openDetails();

    expect(screen.getByText('Membership Year')).toBeInTheDocument();
    expect(screen.getByText(`${NEXT_YEAR} (current)`)).toBeInTheDocument();
  });

  it('reads "Not recorded" for a profile that has never paid dues', async () => {
    listedUser = { ...CARD_PAID };
    delete listedUser.membershipYearPaid;

    await openDetails();

    expect(screen.getByText('Not recorded')).toBeInTheDocument();
  });
});
