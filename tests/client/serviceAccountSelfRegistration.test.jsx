import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import EventList from '../../src/components/admin/EventList.jsx';
import { MemoryRouter } from 'react-router-dom';

// A service account is a role mailbox - programs@, workshops@ - signed in so a
// coordinator can record OTHER people's walk-in signups through the system,
// which is what keeps the seat count and the payment total right. It never
// attends anything itself, and the server refuses to register it at all (see
// validateRegistrationEligibility in api/create-registration.js).
//
// So every control that would sign the mailbox up, and the My Registrations
// destination that could only ever be empty for it, are hidden rather than
// left to fail on submit.

const FUTURE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const WORKSHOP = {
  capacity: 20,
  date: FUTURE,
  eventType: 'Workshop',
  id: 'event-1',
  registrationMode: 'now',
  status: 'Published',
  title: 'Longarm Day'
};

function renderEventList(props = {}) {
  return render(
    <MemoryRouter>
      <EventList
        canRegisterOthers
        canViewRegistrations
        events={[WORKSHOP]}
        loading={false}
        onRegisterMember={() => {}}
        onRegisterSelf={() => {}}
        onViewRegistrations={() => {}}
        {...props}
      />
    </MemoryRouter>
  );
}

afterEach(cleanup);

describe('the admin event card for a role mailbox', () => {
  it('offers Register A Member but not Register Myself', () => {
    renderEventList({ canRegisterSelf: false });

    expect(screen.getByRole('button', { name: 'Register A Member' })).toBeInTheDocument();
    expect(screen.queryByText('Register Myself')).toBeNull();
  });

  it('still offers both to an ordinary admin, which is the default', () => {
    renderEventList();

    expect(screen.getByRole('button', { name: 'Register A Member' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Register Myself' })).toBeInTheDocument();
  });
});
