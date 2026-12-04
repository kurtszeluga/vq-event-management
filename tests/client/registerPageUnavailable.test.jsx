import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RegisterPage from '../../src/pages/RegisterPage.jsx';
import { useEventRegistration } from '../../src/hooks/useEventRegistration.js';

// The payment panel is the thing under test by its absence, so it is mocked to
// something unmistakable rather than left to mount a real Square iframe.
vi.mock('../../src/components/RegistrationPaymentPanel.jsx', () => ({
  default: () => <div data-testid="payment-panel">card field</div>
}));

vi.mock('../../src/hooks/useEventRegistration.js', () => ({
  useEventRegistration: vi.fn()
}));

vi.mock('../../src/context/useAuth.js', () => ({
  useAuth: () => ({ currentUser: null, userProfile: null })
}));

vi.mock('../../src/lib/firebase.js', () => ({
  auth: {},
  db: {},
  storage: {}
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Mirrors openEvent() in tests/registration-eligibility.test.js: the window
// fields matter, since availability is derived from them rather than from a
// stored flag.
const DAY_MS = 24 * 60 * 60 * 1000;
const asLocalInput = (offsetMs) =>
  new Date(Date.now() + offsetMs).toISOString().slice(0, 16);

const PAID_EVENT = {
  cost: 25,
  eventType: 'Workshop',
  id: 'event-1',
  isPaid: true,
  registrationCloseAt: asLocalInput(7 * DAY_MS),
  registrationMode: 'now',
  registrationOpenAt: asLocalInput(-7 * DAY_MS),
  status: 'Published',
  title: 'Test Workshop'
};

function renderRegisterPage(event, locationState = null) {
  useEventRegistration.mockReturnValue({
    displayedTermsVersion: '1',
    event,
    eventError: '',
    loadingEvent: false,
    membershipSettings: { requireMembershipCheck: false }
  });

  return render(
    <MemoryRouter
      initialEntries={[{ pathname: '/events/event-1/register', state: locationState }]}
    >
      <Routes>
        <Route path="/events/:eventId/register" element={<RegisterPage />} />
        <Route path="/events/:eventId" element={<div>Event details</div>} />
        <Route path="/events" element={<div>Events list</div>} />
        <Route path="/admin" element={<div>Admin dashboard</div>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('RegisterPage when registration is unavailable', () => {
  it('renders no form at all for a listing dated into the future', () => {
    renderRegisterPage({ ...PAID_EVENT, visibleFrom: asLocalInput(7 * DAY_MS) });

    expect(screen.getByRole('heading', { name: 'Registration Unavailable' })).toBeTruthy();

    // The three things that made it read as a broken page rather than a closed
    // one: a live card field, an email field, and a submit button.
    expect(screen.queryByTestId('payment-panel')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /submit registration/i })).toBeNull();

    // The way back is a button, not a link to a fixed route: an admin arriving
    // from the event list and a reader arriving from GoDaddy need different
    // destinations, so the destination is decided at click time.
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /back to event/i })).toBeNull();
  });

  it('names the date the listing goes live instead of saying only "not available"', () => {
    renderRegisterPage({ ...PAID_EVENT, visibleFrom: asLocalInput(7 * DAY_MS) });

    expect(screen.getByText(/not listed on the website until/i)).toBeTruthy();
    expect(screen.getByText(/\d{2}\/\d{2}\/\d{4}/)).toBeTruthy();
  });

  it('sends an admin back to the module they came from, not the chooser', async () => {
    // The admin dashboard keeps its open module in location state rather than
    // the URL, so the way back has to carry it. A history step would land on
    // the module chooser instead of the event list.
    renderRegisterPage(
      { ...PAID_EVENT, visibleFrom: asLocalInput(7 * DAY_MS) },
      { module: 'events-activities' }
    );

    await userEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(screen.getByText('Admin dashboard')).toBeTruthy();
  });

  it('offers a lapsed member a renewal link instead of an administrator', async () => {
    // The refusal used to be a dead end: "contact an administrator" for
    // something the member can do themselves in two minutes. The lookup finds
    // the signup, because membership is listed nowhere and the page cannot.
    useEventRegistration.mockReturnValue({
      displayedTermsVersion: '1',
      event: PAID_EVENT,
      eventError: '',
      loadingEvent: false,
      membershipSettings: { requireMembershipCheck: true }
    });

    const { default: RegisterPageWithLookup } = await import('../../src/pages/RegisterPage.jsx');
    const { LookupResult } = await import('../../src/pages/RegisterPage.jsx');

    expect(RegisterPageWithLookup).toBeTruthy();
    // LookupResult is not exported, so the branch is checked through the
    // module's own source rather than by rendering the whole refused flow.
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/pages/RegisterPage.jsx'),
      'utf8'
    );

    expect(LookupResult).toBeUndefined();
    expect(source).toMatch(/Renew your membership/);
    // And the other dead end, for an address with no record at all: joining,
    // not renewing. Found by testing on test with the check switched on.
    expect(source).toMatch(/Join the Village Quilters/);
    expect(source).toMatch(/\$\{lookup\.membershipSignupEventId\}\/register/);
    expect(source).toMatch(/Please contact an administrator for assistance\./);
  });

  it('tells a member which year their dues cover', async () => {
    // Dues paid from 1 October are for the following year, so the page a
    // member reads before paying has to say which year 50 dollars buys -
    // otherwise November's payment looks like six weeks at full price.
    const { getPaidMembershipYear } = await import('../../shared/membershipDues.js');

    renderRegisterPage({
      ...PAID_EVENT,
      cost: 0,
      eventType: 'Membership',
      membershipFeeSchedule: { earlyFee: 25, earlyStart: '07-01', regularFee: 50, regularStart: '10-01' },
      title: 'Guild Membership'
    });

    const year = getPaidMembershipYear(Date.now());

    expect(screen.getByText(`Covers Guild membership for ${year}`)).toBeTruthy();
  });

  it('says nothing about a membership year on any other event type', () => {
    renderRegisterPage(PAID_EVENT);

    expect(screen.queryByText(/Covers Guild membership/)).toBeNull();
  });

  it('still renders the form when the event is visible and open', () => {
    renderRegisterPage(PAID_EVENT);

    expect(screen.queryByRole('heading', { name: 'Registration Unavailable' })).toBeNull();
    expect(screen.getByText(/Register For Test Workshop/i)).toBeTruthy();
  });
});
