import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/firebase.js', () => ({ auth: {}, db: {}, firebaseConfigured: true }));
vi.mock('../../src/services/eventService.js', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn()
}));
vi.mock('../../src/services/storageService.js', () => ({
  deleteEventFile: vi.fn(),
  uploadEventImage: vi.fn(),
  uploadEventPdf: vi.fn()
}));
vi.mock('../../src/services/configurationService.js', () => ({
  subscribeToActiveBusinessTypeDefaults: (onNext) => {
    onNext([]);
    return () => {};
  },
  subscribeToActiveEventLocationDefaults: (onNext) => {
    onNext([]);
    return () => {};
  },
  subscribeToActiveEventTimeDefaults: (onNext) => {
    onNext([]);
    return () => {};
  },
  subscribeToPaymentSettings: (onNext) => {
    onNext({ defaultServiceFee: 1 });
    return () => {};
  }
}));

const { default: EventForm, validateEventForm } = await import('../../src/components/admin/EventForm.jsx');
const { DEFAULT_EVENT_FORM } = await import('../../src/data/eventOptions.js');

afterEach(cleanup);

function renderForm(props = {}) {
  render(
    <EventForm
      onCancelEdit={vi.fn()}
      onSaved={vi.fn()}
      userProfile={{ id: 'admin-1' }}
      {...props}
    />
  );
}

describe('the Membership setup card', () => {
  it('locks the event type, so it cannot be changed by accident', () => {
    renderForm({ initialEventType: 'Membership' });

    const field = screen.getByLabelText(/Event Type/);

    // A disabled text input, not a dropdown. Changing the type on a live
    // signup would strip its dues schedule and leave a flat-priced event.
    expect(field.tagName).toBe('INPUT');
    expect(field).toBeDisabled();
    expect(field).toHaveValue('Membership');
    expect(screen.queryByRole('option', { name: 'Class (Half Day)' })).toBeNull();
  });

  it('locks it when editing an existing Membership event too', () => {
    renderForm({ editingEvent: { eventType: 'Membership', id: 'evt-1', title: 'Guild Membership' } });

    expect(screen.getByLabelText(/Event Type/).tagName).toBe('INPUT');
  });

  it('fills the membership year in rather than handing over a blank', async () => {
    // The trap this card has fallen into twice: a field validation requires
    // but the card never fills, so the save fails with "Please fix the
    // highlighted fields" and the admin cannot see which. The year is seeded
    // for a new signup and for an older one saved before the field existed.
    const { getPaidMembershipYear } = await import('../../shared/membershipDues.js');
    const thisYear = String(getPaidMembershipYear(Date.now()));

    renderForm({ initialEventType: 'Membership' });
    expect(screen.getByLabelText(/Membership Year/)).toHaveValue(Number(thisYear));

    cleanup();
    renderForm({ editingEvent: { eventType: 'Membership', id: 'evt-1', title: 'Guild Membership' } });
    expect(screen.getByLabelText(/Membership Year/)).toHaveValue(Number(thisYear));

    // And an event that carries one keeps it.
    cleanup();
    renderForm({
      editingEvent: { eventType: 'Membership', id: 'evt-2', membershipYear: 2029, title: '2029 Membership' }
    });
    expect(screen.getByLabelText(/Membership Year/)).toHaveValue(2029);
  });

  it('asks for no location', () => {
    renderForm({ initialEventType: 'Membership' });

    expect(screen.queryByLabelText(/Location/)).toBeNull();
  });

  it('says the listing dates open the signup link rather than list it', () => {
    renderForm({ initialEventType: 'Membership' });

    // "List On Website" would promise something that never happens for a type
    // excluded from every list.
    expect(screen.queryByLabelText(/List On Website/)).toBeNull();
    expect(screen.getByLabelText(/Open The Signup Link/)).toBeInTheDocument();
    expect(
      screen.getByText(/Membership never appears in a list on the website/)
    ).toBeInTheDocument();
  });

  // The form that the Membership module actually hands you: the defaults, plus
  // only the fields it puts on screen. If this does not validate, the save
  // fails with "Please fix the highlighted fields" and NOTHING is highlighted,
  // because every remaining error is on a field Membership does not render.
  //
  // Asserting the whole error object, not individual keys. Checking
  // errors.locationPreset alone is what let three other invisible
  // requirements - date, time preset and payment type - ship unnoticed.
  it('validates with exactly what the Membership card asks for, and nothing else', () => {
    const errors = validateEventForm({
      ...DEFAULT_EVENT_FORM,
      description: 'Join or renew your guild membership.',
      eventType: 'Membership',
      listingMode: 'now',
      // These ARE on screen for Membership and are the admin's to fill - the
      // registration window is what opens and closes the signup link, and the
      // membership year is what the member is told they bought. The year is
      // seeded when the admin picks the type (see the test below), so the
      // card never hands them a blank one.
      membershipYear: '2027',
      registrationCloseAt: '2027-06-30T17:00',
      registrationMode: 'now',
      registrationOpenAt: '2026-11-16T09:00',
      title: 'Guild Membership'
    });

    expect(errors).toEqual({});
  });

  it('refuses a membership year that is not a four-digit year', () => {
    // It is what the signup page tells the member they bought, so a typo here
    // sells the wrong year quietly.
    const base = {
      ...DEFAULT_EVENT_FORM,
      description: 'Join or renew your guild membership.',
      eventType: 'Membership',
      listingMode: 'now',
      registrationCloseAt: '2027-06-30T17:00',
      registrationMode: 'now',
      registrationOpenAt: '2026-11-16T09:00',
      title: 'Guild Membership'
    };

    ['', '27', '20270', 'next year'].forEach((membershipYear) => {
      expect(validateEventForm({ ...base, membershipYear }).membershipYear).toBeTruthy();
    });

    expect(validateEventForm({ ...base, membershipYear: '2027' }).membershipYear).toBeUndefined();
  });

  it('requires none of the fields it does not show', () => {
    const errors = validateEventForm({
      ...DEFAULT_EVENT_FORM,
      description: 'Join or renew.',
      eventType: 'Membership',
      listingMode: 'now',
      registrationMode: 'now',
      title: 'Guild Membership'
    });

    for (const hidden of ['location', 'locationPreset', 'date', 'timePreset', 'startTime', 'endTime', 'capacity', 'isPaid', 'cost']) {
      expect(errors[hidden]).toBeUndefined();
    }
  });
});

describe('every other event type', () => {
  it('keeps the free event type dropdown', () => {
    renderForm();

    const field = screen.getByLabelText(/Event Type/);

    expect(field.tagName).toBe('SELECT');
    expect(screen.getByRole('option', { name: 'Membership' })).toBeInTheDocument();
  });

  it('still requires a location', () => {
    const errors = validateEventForm({
      ...DEFAULT_EVENT_FORM,
      date: '2026-08-01',
      description: 'A class.',
      eventType: 'Class (Half Day)',
      listingMode: 'now',
      registrationMode: 'now',
      title: 'Binding Class'
    });

    expect(errors.locationPreset).toBe('Location is required.');
  });

  it('still says List On Website', () => {
    renderForm({ initialEventType: 'Challenges' });

    expect(screen.getByLabelText(/List On Website/)).toBeInTheDocument();
  });
});

describe('an unlisted signup has no admin registration route', () => {
  it('is named by UNLISTED_EVENT_TYPES, which both admin screens gate on', async () => {
    const { UNLISTED_EVENT_TYPES } = await import('../../src/data/eventOptions.js');

    // EventList and RegistrationPanel both hide their Register Myself /
    // Register A Member controls for these types. Admin-initiated
    // registration cannot take a card, so the only record it could have made
    // is a cash or cheque one against dues collected by card - a record that
    // does not match the money. The signup link is the only way in.
    expect(UNLISTED_EVENT_TYPES).toContain('Membership');
  });
});

describe('editing a saved Membership event', () => {
  // Reported: the dues were changed in Configuration to $10 and the existing
  // membership card kept charging the old rate.
  //
  // getInitialForm spreads the stored event, which carries the schedule
  // NESTED as membershipFeeSchedule and never the flat fields this form uses.
  // So an edit opened on DEFAULT_EVENT_FORM's 25/50 - not the stored rate and
  // not the configured one - and saving wrote those defaults back over
  // whatever Configuration said. Re-saving, the documented way to adopt new
  // dues, could not work.
  it('shows the configured dues, not the form defaults', async () => {
    const { cleanup: cleanupDom } = await import('@testing-library/react');

    cleanupDom();

    vi.resetModules();
    vi.doMock('../../src/services/configurationService.js', () => ({
      subscribeToActiveBusinessTypeDefaults: (onNext) => { onNext([]); return () => {}; },
      subscribeToActiveEventLocationDefaults: (onNext) => { onNext([]); return () => {}; },
      subscribeToActiveEventTimeDefaults: (onNext) => { onNext([]); return () => {}; },
      subscribeToPaymentSettings: (onNext) => {
        onNext({
          defaultServiceFee: 1,
          membershipEarlyFee: 5,
          membershipEarlyStart: '07-01',
          membershipRegularFee: 10,
          membershipRegularStart: '10-01'
        });
        return () => {};
      }
    }));

    const { default: FreshEventForm } = await import('../../src/components/admin/EventForm.jsx');
    const { render: freshRender, screen: freshScreen } = await import('@testing-library/react');

    freshRender(
      <FreshEventForm
        editingEvent={{
          eventType: 'Membership',
          id: 'evt-1',
          membershipFeeSchedule: { earlyFee: 25, earlyStart: '07-01', regularFee: 50, regularStart: '10-01' },
          title: 'Guild Membership'
        }}
        onCancelEdit={vi.fn()}
        onSaved={vi.fn()}
        userProfile={{ id: 'admin-1' }}
      />
    );

    // The read-back line is what the admin checks before saving, so it has to
    // name the rates that will actually be stored.
    expect(await freshScreen.findByText(/\$10\.00/)).toBeInTheDocument();
    expect(freshScreen.queryByText(/\$50\.00/)).toBeNull();

    vi.doUnmock('../../src/services/configurationService.js');
  });
});
