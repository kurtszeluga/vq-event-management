import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>
}));

const { default: EventList } = await import('../../src/components/admin/EventList.jsx');

const EVENT = {
  id: 'evt-1',
  capacity: 20,
  date: '2026-08-01',
  eventType: 'Workshop',
  registrationMode: 'now',
  status: 'Published',
  title: 'Aunt Margaret Scrap Basket',
  waitlistEnabled: true
};

function stat(label) {
  // Each stat renders its label beside its value, so the value is read off
  // the label's own pill rather than by searching the card for a number.
  return screen.getByText(label).parentElement.textContent;
}

afterEach(cleanup);

describe('EventList sheet signups', () => {
  it('counts hand-entered sheet rows against the open seats and names them', () => {
    render(
      <EventList
        events={[EVENT]}
        onDelete={() => {}}
        onEdit={() => {}}
        registrationCounts={{ 'evt-1': { manualSignups: 8, registered: 2 } }}
      />
    );

    expect(stat('Sheet Signups')).toContain('8');
    expect(stat('Registered')).toContain('2');
    // 20 - 2 online - 8 at the door.
    expect(stat('Open Seats')).toContain('10');
  });

  it('says nothing about sheet signups on an event that has none', () => {
    render(
      <EventList
        events={[EVENT]}
        onDelete={() => {}}
        onEdit={() => {}}
        registrationCounts={{ 'evt-1': { registered: 2 } }}
      />
    );

    expect(screen.queryByText('Sheet Signups')).toBeNull();
    expect(stat('Open Seats')).toContain('18');
  });

  it('fills the event when the sheet rows take the last seats', () => {
    render(
      <EventList
        events={[EVENT]}
        onDelete={() => {}}
        onEdit={() => {}}
        registrationCounts={{ 'evt-1': { manualSignups: 18, registered: 2 } }}
      />
    );

    expect(stat('Open Seats')).toContain('0');
    // The register controls read capacity the same way, so a full event
    // offers the waitlist rather than an ordinary registration.
    expect(screen.getByText('Join Waitlist')).toBeTruthy();
    expect(screen.queryByText('Register Myself')).toBeNull();
  });
});
