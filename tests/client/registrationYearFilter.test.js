import { describe, expect, it, vi } from 'vitest';

// Kurt, 2026-12-05: "As super user, i click registrations and I can only see
// memberships??" - then, having seen it himself: "2026 was the chosen year but
// workshops isn't showing until 2027 is selected but membership is showing".
//
// Two faults, one symptom. The filter defaulted to the current calendar year,
// and the guild's programme year runs into the next one - so in December every
// live event is hidden. And a membership event has no date at all, so the
// date-based match short-circuited to true for EVERY year: it was the one row
// that always showed, which was enough to suppress the panel's own "try All
// Years" empty-state hint. The filter looked like it was working.

vi.mock('react-router-dom', () => ({ Link: ({ children }) => children }));
vi.mock('../../src/services/eventService.js', () => ({
  subscribeToAdminEvents: () => () => {},
  subscribeToPublishedEvents: () => () => {}
}));
vi.mock('../../src/services/registrationService.js', () => ({
  cancelRegistration: vi.fn(),
  subscribeToAllRegistrationPayments: () => () => {},
  subscribeToRegistrations: () => () => {},
  updateRegistrationPayment: vi.fn()
}));
vi.mock('../../src/services/userService.js', () => ({ subscribeToUsers: () => () => {} }));
vi.mock('../../src/services/configurationService.js', () => ({
  DEFAULT_PAYMENT_SETTINGS: { allowAppInitiatedRefunds: false },
  subscribeToPaymentSettings: () => () => {}
}));

const { DEFAULT_YEAR_FILTER, matchesScopeYear } = await import(
  '../../src/components/admin/RegistrationPanel.jsx'
);

const workshop2027 = {
  event: { date: '2027-01-21', eventType: 'Workshop' },
  eventDate: '2027-01-21',
  eventType: 'Workshop'
};
const membership2027 = {
  event: { eventType: 'Membership', membershipYear: 2027 },
  eventDate: '',
  eventType: 'Membership'
};

describe('the default', () => {
  it('is All Years, so next season is not hidden before anyone touches it', () => {
    expect(DEFAULT_YEAR_FILTER).toBe('');
    expect(matchesScopeYear(workshop2027, DEFAULT_YEAR_FILTER)).toBe(true);
    expect(matchesScopeYear(membership2027, DEFAULT_YEAR_FILTER)).toBe(true);
  });
});

describe('a membership event', () => {
  it('belongs to its membership year, not to every year', () => {
    expect(matchesScopeYear(membership2027, '2027')).toBe(true);
    expect(matchesScopeYear(membership2027, '2026')).toBe(false);
    // The one answer that could never be right: a 2027 membership showing up
    // when an admin deliberately asked for 2025.
    expect(matchesScopeYear(membership2027, '2025')).toBe(false);
  });

  it('still matches everything when the event carries no year', () => {
    // Nothing to place it by, and dropping it would lose it from every year
    // rather than just one - the same rule a dated event with an unreadable
    // date has always had.
    const noYear = { event: { eventType: 'Membership' }, eventDate: '', eventType: 'Membership' };

    expect(matchesScopeYear(noYear, '2026')).toBe(true);
    expect(matchesScopeYear(noYear, '2027')).toBe(true);
  });
});

describe('a dated event', () => {
  it('matches only its own year', () => {
    expect(matchesScopeYear(workshop2027, '2027')).toBe(true);
    expect(matchesScopeYear(workshop2027, '2026')).toBe(false);
  });

  it('is unaffected by a membershipYear it has no business carrying', () => {
    const odd = { ...workshop2027, event: { ...workshop2027.event, membershipYear: 2026 } };

    expect(matchesScopeYear(odd, '2027')).toBe(true);
    expect(matchesScopeYear(odd, '2026')).toBe(false);
  });
});
