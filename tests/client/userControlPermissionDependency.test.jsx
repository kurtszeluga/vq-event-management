import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Register Members On Their Behalf does nothing without View Registrations.
//
// Kurt hit this on 2026-12-04: an Admin ticked for managePrograms and
// registerOthers was shown a Register A Member button that blanked the page.
// The flow reads the event's existing registrations - for the duplicate check
// and the seat count - and firestore.rules gives that read only to
// viewRegistrations, so the permission cannot stand on its own. He chose to
// keep it a modifier rather than widen the rules.
//
// The dashboard hides the control, and the server refuses it; this is the
// third place, the one that stops the misconfiguration being made at all.
// Without it the mistake is silent here and only surfaces days later, on
// somebody else's screen, as a button that does nothing.

const ADMIN = {
  id: 'admin-1',
  billingAddress: {},
  email: 'registrar@example.com',
  firstName: 'Reggie',
  lastName: 'Strar',
  membershipStatus: 'Active',
  name: 'Reggie Strar',
  permissions: { managePrograms: true, registerOthers: true, viewRegistrations: false },
  phone: '',
  profileTags: [],
  role: 'Admin',
  status: 'Active',
  userId: 'admin-1'
};

let listedUser = ADMIN;
const updateUserProfile = vi.fn(() => Promise.resolve());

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
  updateUserProfile: (...args) => updateUserProfile(...args)
}));

vi.mock('../../src/services/registrationService.js', () => ({
  fetchMembershipPaymentsForUser: () => Promise.resolve([]),
  subscribeToMembershipPaymentsForUser: (userIds, onNext) => {
    onNext({ docs: [] });
    return () => {};
  }
}));

const { default: UserControlPanel } = await import('../../src/components/admin/UserControlPanel.jsx');

afterEach(cleanup);
beforeEach(() => {
  listedUser = ADMIN;
  updateUserProfile.mockClear();
});

function renderPanel() {
  return render(
    <UserControlPanel
      canManageAdminUsers
      currentUserProfile={{ id: 'super-1', role: 'Super User', status: 'Active', userId: 'super-1' }}
    />
  );
}

async function openEditForm(user) {
  await user.click(await screen.findByRole('button', { name: /edit/i }));
}

// getAllByText, not getByText: the warning names "View Registrations" too, so
// once it is on screen the plain lookup matches two nodes and throws. Only one
// of them sits inside a checkbox label.
function permissionCheckbox(label) {
  const labelNode = screen
    .getAllByText(label)
    .map((node) => node.closest('label.checkbox-label'))
    .find(Boolean);

  return within(labelNode).getByRole('checkbox');
}

const WARNING = /signing someone up means reading/i;

describe('registerOthers ticked without viewRegistrations', () => {
  it('says so on the form', async () => {
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    expect(screen.getByText(WARNING)).toBeInTheDocument();
  });

  it('stops saying so once View Registrations is ticked too', async () => {
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    await user.click(permissionCheckbox('View Registrations'));

    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it('is silent for an admin who never had registerOthers', async () => {
    listedUser = {
      ...ADMIN,
      permissions: { managePrograms: true, registerOthers: false, viewRegistrations: false }
    };
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    expect(screen.queryByText(WARNING)).toBeNull();
  });

  // The warning follows the form, not the stored record: an admin who unticks
  // View Registrations on somebody who holds both is making exactly the
  // misconfiguration this exists to catch, and should be told before saving.
  it('appears when View Registrations is unticked from a working pair', async () => {
    listedUser = {
      ...ADMIN,
      permissions: { managePrograms: true, registerOthers: true, viewRegistrations: true }
    };
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    expect(screen.queryByText(WARNING)).toBeNull();

    await user.click(permissionCheckbox('View Registrations'));

    expect(screen.getByText(WARNING)).toBeInTheDocument();
  });
});


// The note alone was not enough. Kurt's words on 2026-12-05: "check register
// other doesn't give me a block it's a suttle note and allows the save without
// the view registrations checked." A warning beside a checkbox only works on
// somebody already reading it, and the cost of saving past it lands on a
// different person days later. The panel already refuses an Admin with no
// permissions at all, so refusing a combination that cannot work is the same
// rule, not a new kind of strictness.
describe('saving the broken pair', () => {
  it('is refused, and says which box to tick', async () => {
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    await user.click(screen.getByRole('button', { name: /save user/i }));

    // findAllByText: the panel surfaces a refused save in two places at once -
    // setError above the list and setFormError inside the form - so the single
    // match query throws on the very message it is looking for.
    expect(await screen.findAllByText(/needs View Registrations to work/i)).not.toHaveLength(0);
    expect(updateUserProfile).not.toHaveBeenCalled();
  });

  it('saves once View Registrations is ticked', async () => {
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    await user.click(permissionCheckbox('View Registrations'));
    await user.click(screen.getByRole('button', { name: /save user/i }));

    await waitFor(() => expect(updateUserProfile).toHaveBeenCalled());

    const [, payload] = updateUserProfile.mock.calls[0];

    expect(payload.permissions.registerOthers).toBe(true);
    expect(payload.permissions.viewRegistrations).toBe(true);
  });

  // The other direction: an admin who holds neither is untouched by this rule.
  it('does not block an admin who holds neither', async () => {
    listedUser = {
      ...ADMIN,
      permissions: { managePrograms: true, registerOthers: false, viewRegistrations: false }
    };
    const user = userEvent.setup();
    renderPanel();
    await openEditForm(user);

    await user.click(screen.getByRole('button', { name: /save user/i }));

    await waitFor(() => expect(updateUserProfile).toHaveBeenCalled());
  });
});
