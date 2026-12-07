import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// My Registrations is the one destination a role mailbox can never have
// anything on: it is not registrable at all (see the server check in
// api/create-registration.js), so the link only ever led to an empty table.

let authState = {};

vi.mock('../../src/context/useAuth.js', () => ({ useAuth: () => authState }));
vi.mock('../../src/services/configurationService.js', () => ({
  subscribeToDirectorySettings: (onNext) => {
    onNext({ enableMemberDirectory: false });
    return () => {};
  }
}));
vi.mock('../../src/components/MobileNavSheet.jsx', () => ({ default: () => null }));
vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>,
  NavLink: ({ children, to }) => <a href={to}>{typeof children === 'function' ? children({}) : children}</a>,
  Outlet: () => null,
  useLocation: () => ({ pathname: '/' })
}));

const { default: App } = await import('../../src/App.jsx');

const MEMBER = {
  currentUser: { email: 'member@example.com', uid: 'user-1' },
  hasPermission: () => false,
  isAdmin: false,
  isSuperUser: false,
  logOut: () => {},
  userProfile: { membershipStatus: 'Active', name: 'Ada', status: 'Active' }
};

const ROLE_MAILBOX = {
  ...MEMBER,
  currentUser: { email: 'workshops@example.com', uid: 'user-2' },
  isAdmin: true,
  userProfile: {
    membershipStatus: 'Active',
    name: 'Workshops Coordinator',
    profileTags: ['serviceAccount'],
    role: 'Admin',
    status: 'Active'
  }
};

beforeEach(() => {
  authState = { ...MEMBER };
});

afterEach(cleanup);

describe('the My Registrations nav link', () => {
  it('is there for an ordinary signed-in member', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getAllByText('My Registrations').length).toBeGreaterThan(0);
    });
  });

  it('is gone for a service account', async () => {
    authState = { ...ROLE_MAILBOX };

    render(<App />);

    await waitFor(() => {
      expect(screen.queryByText('My Registrations')).toBeNull();
    });
  });

  it('takes the home hero button with it, so the two agree', async () => {
    authState = { ...ROLE_MAILBOX };

    render(<App />);

    // The hero renders on '/' only and has its own copy of the link - a
    // visible button right under a removed nav entry reads as a bug.
    await waitFor(() => {
      expect(screen.queryByText('My registrations')).toBeNull();
    });
    // Still signed in, so it is not showing Sign in either.
    expect(screen.queryByText('Sign in')).toBeNull();
  });

  it('leaves the hero button for an ordinary member', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('My registrations')).toBeInTheDocument();
    });
  });
});
