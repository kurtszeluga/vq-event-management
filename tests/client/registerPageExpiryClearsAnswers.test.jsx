import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

// Found on test 2026-12-11: when a membership signup's payment hold ran out,
// the page said "the form has been cleared" - and the name and address boxes
// did empty - but phone type, New/Renewing, veteran and the terms tick came
// back still selected. Those live on RegisterPage itself, not in the
// registrant form that handleEmailChange resets.
//
// Drives the real page to the real expiry: the countdown inside
// SeatHoldStatus is not mocked, only the time it counts against.

vi.mock('../../src/components/RegistrationPaymentPanel.jsx', () => ({
  default: () => <div data-testid="payment-panel">card field</div>
}));

vi.mock('../../src/lib/firebase.js', () => ({
  auth: {},
  db: {},
  firebaseConfigured: true,
  storage: {}
}));

vi.mock('../../src/context/useAuth.js', () => ({
  useAuth: () => ({ currentUser: null, userProfile: null })
}));

vi.mock('../../src/hooks/useEventRegistration.js', () => ({
  useEventRegistration: () => ({
    displayedTermsVersion: '1',
    event: {
      cost: 11,
      eventType: 'Membership',
      id: 'event-1',
      isPaid: true,
      registrationMode: 'now',
      status: 'Published',
      title: '2027 Annual Guild Membership'
    },
    eventError: '',
    loadingEvent: false,
    membershipSettings: { requireMembershipCheck: false }
  })
}));

// Verified by email, so the form below the lookup actually renders - without
// this the page stops at the email box and SeatHoldStatus never mounts, which
// would make this test pass while proving nothing.
vi.mock('../../src/hooks/useIdentityVerification.js', () => ({
  useIdentityVerification: () => ({
    accountVerified: false,
    authError: '',
    authPassword: '',
    authSubmitting: false,
    email: 'member@example.com',
    emailVerificationChallengeId: '',
    emailVerificationCode: '',
    emailVerificationError: '',
    emailVerificationMessage: '',
    emailVerificationSending: false,
    emailVerificationVerifying: false,
    emailVerified: true,
    handleEmailChange,
    handleEmailLookup: () => {},
    handlePasswordSignIn: () => {},
    handleStartEmailVerification: () => {},
    handleVerifyEmailCode: () => {},
    lookup: { allowNonMemberRegistration: true, profileExists: false, status: 'ok' },
    lookupComplete: true,
    lookupLoading: false,
    passwordSetupToken: '',
    reactivateProfile: () => {},
    reactivationTermsAccepted: false,
    registrationVerificationToken: 'token-1',
    runEmailLookup: () => {},
    setAuthError: () => {},
    setAuthPassword: () => {},
    setEmailVerificationCode: () => {},
    setEmailVerificationError: () => {},
    setReactivationTermsAccepted: () => {},
    showEmailVerification: false
  })
}));

const reservationExpiresAt = new Date(Date.now() + 2500).toISOString();
const resetPaymentReservation = vi.fn();
const handleEmailChange = vi.fn();

vi.mock('../../src/hooks/usePaymentReservation.js', () => ({
  usePaymentReservation: () => ({
    ensurePaymentReservation: () => Promise.resolve(null),
    isPaidEvent: true,
    joiningWaitlist: false,
    markReservationExpired: () => {},
    paymentRequiredForCurrentSeat: true,
    // Long enough to answer the questions first, short enough to wait out.
    paymentReservation: { expiresAt: reservationExpiresAt },
    paymentReservationError: '',
    paymentReservationExpired: false,
    paymentReservationLoading: false,
    releaseCurrentReservation: () => {},
    requiresSquarePayment: true,
    resetPaymentReservation,
    setSquareCard: () => {},
    setSquareWalletToken: () => {},
    squareCard: null,
    squareConfig: null,
    squareError: '',
    squareWalletToken: '',
    tokenizeSquarePayment: () => Promise.resolve('')
  })
}));

const { default: RegisterPage } = await import('../../src/pages/RegisterPage.jsx');

afterEach(() => {
  cleanup();
});

it('clears the membership answers and the terms tick when the hold runs out', async () => {
  render(
    <MemoryRouter initialEntries={['/register/event-1']}>
      <Routes>
        <Route path="/register/:eventId" element={<RegisterPage />} />
      </Routes>
    </MemoryRouter>
  );

  const answers = () => [
    screen.getByRole('radio', { name: /home phone/i }),
    screen.getByRole('radio', { name: /renewing membership/i }),
    screen.getByRole('radio', { name: /^yes$/i })
  ];
  const terms = () => screen.getByRole('checkbox', { name: /read and agree to the guild terms/i });

  answers().forEach((radio) => fireEvent.click(radio));
  fireEvent.click(terms());

  // Proves the answers really were taken, so the check below is not passing
  // on a page that never recorded them.
  answers().forEach((radio) => expect(radio).toBeChecked());
  expect(terms()).toBeChecked();

  await waitFor(() => expect(resetPaymentReservation).toHaveBeenCalled(), { timeout: 5000 });

  expect(screen.getByText(/form has been cleared/i)).toBeInTheDocument();
  answers().forEach((radio) => expect(radio).not.toBeChecked());
  expect(terms()).not.toBeChecked();
}, 10000);
