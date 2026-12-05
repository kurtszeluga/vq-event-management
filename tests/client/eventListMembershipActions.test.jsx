import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

const { default: EventList } = await import('../../src/components/admin/EventList.jsx');

// Reported 2026-12-05: "the admin membership card doesn't have a register a
// member option".
//
// The card's own comment said an unlisted signup "gets one control, not two" -
// Register A Member, and no Register Myself, because on a membership signup
// the two read as the same action. The code gave it NEITHER, so the Membership
// card had no way to sign anybody up at all, and a member handing over a
// cheque for next year's dues could not be recorded without sending them to
// the public link.

const MEMBERSHIP = {
  cost: 50,
  eventType: 'Membership',
  id: 'evt-1',
  isPaid: true,
  membershipYear: 2027,
  registrationCloseAt: new Date(Date.now() + 86_400_000).toISOString(),
  registrationMode: 'now',
  registrationOpenAt: new Date(Date.now() - 86_400_000).toISOString(),
  status: 'Published',
  title: '2027 Annual Guild Membership'
};

const CLASS = {
  capacity: 10,
  date: '2027-12-01',
  eventType: 'Class (Half Day)',
  id: 'evt-1',
  registrationCloseAt: new Date(Date.now() + 86_400_000).toISOString(),
  registrationMode: 'now',
  registrationOpenAt: new Date(Date.now() - 86_400_000).toISOString(),
  status: 'Published',
  title: 'Binding Basics'
};

function renderList(event, props = {}) {
  return render(
    <EventList
      canRegisterOthers
      canViewRegistrations
      events={[event]}
      onDelete={() => {}}
      onEdit={() => {}}
      onRegisterMember={() => {}}
      onRegisterSelf={() => {}}
      onViewRegistrations={() => {}}
      registrationCounts={{ 'evt-1': { registered: 0 } }}
      {...props}
    />
  );
}

afterEach(cleanup);

describe('a Membership card', () => {
  it('offers Register A Member', () => {
    renderList(MEMBERSHIP);

    expect(screen.getByText('Register A Member')).toBeTruthy();
  });

  it('does not offer Register Myself, which is the same action on a signup', () => {
    renderList(MEMBERSHIP);

    expect(screen.queryByText('Register Myself')).toBeNull();
  });

  it('keeps its registration link, which is how members reach an unlisted signup', () => {
    renderList(MEMBERSHIP);

    expect(screen.getByText('Copy Registration Link')).toBeTruthy();
  });

  it('offers nothing when the admin may not register others', () => {
    renderList(MEMBERSHIP, { canRegisterOthers: false });

    expect(screen.queryByText('Register A Member')).toBeNull();
    expect(screen.queryByText('Register Myself')).toBeNull();
  });
});

describe('an ordinary class card', () => {
  it('still gets both controls', () => {
    renderList(CLASS);

    expect(screen.getByText('Register A Member')).toBeTruthy();
    expect(screen.getByText('Register Myself')).toBeTruthy();
  });
});
