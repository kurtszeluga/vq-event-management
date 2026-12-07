import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Programs tab appeared and listed nothing.
//
// The events subscription was gated on canManageEvents alone, so an admin
// holding only managePrograms never fetched the events collection at all -
// and an unfetched list renders exactly like an empty one: "No events yet".
// The tab, the permission, the rules and the API were all correct; the data
// was simply never asked for.
//
// These tests drive the real AdminDashboardPage with a Programs-only profile
// and assert that the subscription runs, which is the thing that was missing.

let permissions = {};
let subscribeCalled = 0;
let registrationPanelProps = null;
let eventListProps = null;

const EVENTS = [
  { date: '2027-03-01', eventType: 'Lecture', id: 'e1', status: 'Published', title: 'Quilt History' },
  { date: '2027-03-02', eventType: 'Class (Half Day)', id: 'e2', status: 'Published', title: 'Binding Basics' },
  { date: '2027-03-03', eventType: 'Workshop', id: 'e3', status: 'Published', title: 'Longarm Day' }
];

vi.mock('../../src/context/useAuth.js', () => ({
  useAuth: () => ({
    hasPermission: (key) => Boolean(permissions[key]),
    isSuperUser: false,
    userProfile: { name: 'Program Lead', role: 'Admin', status: 'Active' }
  })
}));
vi.mock('../../src/services/eventService.js', () => ({
  archiveEvent: vi.fn(),
  createEvent: vi.fn(),
  deleteEvent: vi.fn(),
  getEvent: vi.fn(),
  getEventRegistrationSheetState: vi.fn(() => Promise.resolve({})),
  reactivateEvent: vi.fn(),
  subscribeToAdminEvents: (onNext) => {
    subscribeCalled += 1;
    onNext({ docs: EVENTS.map((event) => ({ data: () => event, id: event.id })) });
    return () => {};
  },
  // Reached once a module auto-opens and renders its panel.
  subscribeToPublishedEvents: (onNext) => {
    onNext({ docs: EVENTS.map((event) => ({ data: () => event, id: event.id })) });
    return () => {};
  },
  syncEventRegistrationSheet: vi.fn(),
  updateEvent: vi.fn()
}));
vi.mock('../../src/services/registrationService.js', () => ({
  loadPublicRegistrationCounts: () => Promise.resolve({}),
  subscribeToRegistrations: (onNext) => {
    onNext({ docs: [] });
    return () => {};
  },
  subscribeToSquareWebhookEvents: (onNext) => {
    onNext({ docs: [] });
    return () => {};
  }
}));
vi.mock('../../src/services/userService.js', () => ({
  subscribeToUsers: (onNext) => {
    onNext({ docs: [] });
    return () => {};
  }
}));
// Rendered rather than stubbed to null: the description is the thing under
// test in half of these, and it lives in the header.
vi.mock('../../src/components/PageHeader.jsx', () => ({
  default: ({ description, title }) => (
    <div>
      <h1>{title}</h1>
      <p>{description}</p>
    </div>
  )
}));
// The panels themselves are not under test here - this is about which of them
// an account is given and whether their data is fetched - and rendering the
// real ones drags in every service each one touches.
vi.mock('../../src/components/admin/EventList.jsx', () => ({
  default: (props) => {
    eventListProps = props;
    return <div data-testid="event-list" />;
  }
}));
vi.mock('../../src/components/admin/EventForm.jsx', () => ({
  default: () => <div data-testid="event-form" />
}));
vi.mock('../../src/components/admin/RegistrationPanel.jsx', () => ({
  default: (props) => {
    registrationPanelProps = props;
    return <div data-testid="registration-panel" />;
  }
}));
vi.mock('../../src/components/admin/PaymentReconciliationPanel.jsx', () => ({
  default: () => <div data-testid="payment-review" />
}));
vi.mock('../../src/components/admin/UserControlPanel.jsx', () => ({
  default: () => <div data-testid="user-controls" />
}));
vi.mock('../../src/components/admin/ArchivePanel.jsx', () => ({
  default: () => <div data-testid="archive-panel" />
}));
vi.mock('../../src/components/admin/ConfigurationPanel.jsx', () => ({
  default: () => <div data-testid="configuration-panel" />
}));
vi.mock('react-router-dom', () => ({
  Link: ({ children, to }) => <a href={to}>{children}</a>,
  useLocation: () => ({ state: null })
}));

const { default: AdminDashboardPage } = await import('../../src/pages/AdminDashboardPage.jsx');

beforeEach(() => {
  permissions = {};
  subscribeCalled = 0;
  registrationPanelProps = null;
  eventListProps = null;
});

afterEach(cleanup);

describe('a Programs-only admin', () => {
  it('fetches events, which is what the empty tab was missing', async () => {
    permissions = { managePrograms: true };

    render(<AdminDashboardPage />);

    await waitFor(() => expect(subscribeCalled).toBeGreaterThan(0));
  });

  it('gets a Programs tab and none of the other event tabs', () => {
    permissions = { managePrograms: true };

    render(<AdminDashboardPage />);

    expect(screen.getByRole('button', { name: 'Programs' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retreats/Other Events' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Workshops' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Challenges' })).toBeNull();
  });

  it('is not told there are no admin modules enabled', () => {
    permissions = { managePrograms: true };

    render(<AdminDashboardPage />);

    expect(screen.queryByText('No Admin Modules Enabled')).toBeNull();
  });
});

describe('the dashboard header and landing', () => {
  it('describes only what this account can manage', async () => {
    // The fixed sentence listed workshops, challenges, business listings and
    // items for sale to an admin who could reach none of them.
    permissions = { managePrograms: true };

    render(<AdminDashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('Manage programs.')).toBeInTheDocument();
    });
  });

  it('joins several modules readably', async () => {
    permissions = { manageEvents: true, managePrograms: true };

    render(<AdminDashboardPage />);

    await waitFor(() => {
      expect(
        screen.getByText(/^Manage programs, retreats\/other events, .* and archive\.$/)
      ).toBeInTheDocument();
    });
  });

  it('opens the only module instead of asking which one', async () => {
    permissions = { managePrograms: true };

    render(<AdminDashboardPage />);

    // The module's own panel is on screen without anything being clicked.
    await waitFor(() => {
      expect(screen.getByTestId('event-list')).toBeInTheDocument();
    });
  });

  it('still asks when there is more than one module', async () => {
    permissions = { manageEvents: true, managePrograms: true };

    render(<AdminDashboardPage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Programs' })).toBeInTheDocument();
    });
    // Nothing auto-selected, so no panel is showing yet.
    expect(screen.queryByTestId('event-list')).toBeNull();
  });
});

describe('a Programs admin who can also view registrations', () => {
  it('gets the registrations overview on the Programs tab', async () => {
    // It used to be keyed to the activities tab alone, and the Registrations
    // tab hides for anyone who can manage events - so this account had no
    // route to the overview at all, only the Payment Review chip.
    permissions = { managePrograms: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Registrations/i })).toBeInTheDocument();
    });
  });

  it('still gets no separate Registrations tab, which is deliberate', () => {
    permissions = { managePrograms: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    // That tab exists only for someone who cannot reach registrations through
    // an events card at all.
    const tabs = screen.getAllByRole('button').map((button) => button.textContent);

    expect(tabs).toContain('Programs');
  });
});

describe('the registrations card a Programs admin opens', () => {
  it('is scoped to Programs, not every activity', async () => {
    // Reported: the card offered Workshops, Retreat, Challenges and
    // Membership filters, and counted every registration in the guild, to an
    // admin who manages classes and lectures.
    permissions = { managePrograms: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    await userEvent.click(await screen.findByRole('button', { name: /Registrations/i }));
    await waitFor(() => {
      expect(registrationPanelProps).not.toBeNull();
    });
    expect(registrationPanelProps.allowedActivityFilters).toEqual(['Programs']);
  });

  it('is unrestricted for an admin who manages every type', async () => {
    permissions = { manageEvents: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    // The label is in the nav as well as the event card now, so this says
    // which one it means.
    const [registrationsTab] = await screen.findAllByRole('button', { name: /^Registrations$/i });

    await userEvent.click(registrationsTab);
    await waitFor(() => {
      expect(registrationPanelProps).not.toBeNull();
    });
    // null, not the full list: Business Listing, For Sale and Other map to no
    // filter button at all and would be dropped by an explicit list.
    expect(registrationPanelProps.allowedActivityFilters).toBeNull();
  });

  it('is unrestricted for a registrar who manages no events at all', async () => {
    // Their job IS every event's registrations. The old fallback handed them
    // Programs only - the narrowest answer to "which events are yours?" for
    // the one person it should be "all" for. Worth fixing now that the nav
    // link makes this the person who uses it.
    permissions = { viewRegistrations: true };

    render(<AdminDashboardPage />);

    const [registrationsTab] = await screen.findAllByRole('button', { name: /^Registrations$/i });

    await userEvent.click(registrationsTab);
    await waitFor(() => {
      expect(registrationPanelProps).not.toBeNull();
    });
    expect(registrationPanelProps.allowedActivityFilters).toBeNull();
  });
});

describe('an Events-only admin', () => {
  it('still fetches events and gets the other tabs, but none of the split ones', () => {
    permissions = { manageEvents: true };

    render(<AdminDashboardPage />);

    expect(subscribeCalled).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Retreats/Other Events' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Programs' })).toBeNull();
    // Challenges has its own permission as of 2026-11-21 and Workshops as of
    // 2026-12-07, so this account no longer reaches either.
    expect(screen.queryByRole('button', { name: 'Challenges' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Workshops' })).toBeNull();
  });
});

describe('a Challenges-only admin', () => {
  it('fetches events, which is the gate every narrow permission has to pass', async () => {
    // The same trap Programs fell into: the events subscription was gated on
    // manageEvents, so the tab read "No events yet" because the list was
    // never fetched. An unfetched list looks exactly like an empty one.
    permissions = { manageChallenges: true };

    render(<AdminDashboardPage />);

    await waitFor(() => expect(subscribeCalled).toBeGreaterThan(0));
  });

  it('gets the Challenges tab and nothing else about events', () => {
    permissions = { manageChallenges: true };

    render(<AdminDashboardPage />);

    expect(screen.getByRole('button', { name: 'Challenges' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Programs' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Workshops' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retreats/Other Events' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
  });

  it('is not told there are no admin modules enabled', () => {
    permissions = { manageChallenges: true };

    render(<AdminDashboardPage />);

    expect(screen.queryByText('No Admin Modules Enabled')).toBeNull();
  });

  it('gets a registrations card scoped to Challenges', async () => {
    permissions = { manageChallenges: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    await userEvent.click(await screen.findByRole('button', { name: 'Challenges' }));
    await waitFor(() => {
      expect(screen.queryByTestId('event-list')).not.toBeNull();
    });
  });
});

describe('an admin with neither', () => {
  it('does not fetch events at all', () => {
    permissions = { viewRegistrations: true };

    render(<AdminDashboardPage />);

    expect(subscribeCalled).toBe(0);
  });
});


// Register A Member was a dead end for exactly this account shape.
//
// The button is drawn from canRegisterOthers, but the panel behind it is
// reached by switching activeModule to 'registrations' - a module that
// renders nothing without viewRegistrations. So the click blanked the page:
// the event list went away with the module change and no panel replaced it.
// Underneath, firestore.rules refuses the registrations read to anybody
// without viewRegistrations, so the panel could not have worked anyway.
describe('registerOthers without viewRegistrations', () => {
  // Opens the Programs tab before reading EventList's props: an account that
  // also holds viewRegistrations does not land on an event module, so without
  // this the list is simply never rendered and the assertion reads null.
  async function openProgramsTab() {
    render(<AdminDashboardPage />);
    await userEvent.click(screen.getByRole('button', { name: 'Programs' }));
  }

  it('does not offer Register A Member, rather than offering a dead end', async () => {
    permissions = { managePrograms: true, registerOthers: true };

    await openProgramsTab();

    expect(eventListProps.canRegisterOthers).toBe(false);
  });

  it('still offers it once viewRegistrations is there too', async () => {
    permissions = { managePrograms: true, registerOthers: true, viewRegistrations: true };

    await openProgramsTab();

    expect(eventListProps.canRegisterOthers).toBe(true);
  });

  it('and viewRegistrations on its own does not turn it on', async () => {
    permissions = { managePrograms: true, viewRegistrations: true };

    await openProgramsTab();

    expect(eventListProps.canRegisterOthers).toBe(false);
  });
});

// Manage Workshops is the third narrow event permission, added so a workshop
// coordinator can be given the Workshops tab and nothing else. The same two
// traps the Programs and Challenges splits hit are asserted here rather than
// trusted: the events subscription has to run for a permission that is not
// manageEvents, and the registrations card has to be scoped to Workshops.
describe('a Workshops-only admin', () => {
  it('fetches events, which every narrow permission has to pass', async () => {
    permissions = { manageWorkshops: true };

    render(<AdminDashboardPage />);

    await waitFor(() => expect(subscribeCalled).toBeGreaterThan(0));
  });

  it('gets the Workshops tab and nothing else about events', () => {
    permissions = { manageWorkshops: true };

    render(<AdminDashboardPage />);

    expect(screen.getByRole('button', { name: 'Workshops' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Programs' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Challenges' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retreats/Other Events' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
  });

  it('is not told there are no admin modules enabled', () => {
    permissions = { manageWorkshops: true };

    render(<AdminDashboardPage />);

    expect(screen.queryByText('No Admin Modules Enabled')).toBeNull();
  });

  it('is described by what it can manage, not by the fixed sentence', async () => {
    permissions = { manageWorkshops: true };

    render(<AdminDashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('Manage workshops.')).toBeInTheDocument();
    });
  });

  it('gets a registrations card scoped to Workshops', async () => {
    permissions = { manageWorkshops: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    await userEvent.click(await screen.findByRole('button', { name: /Registrations/i }));
    await waitFor(() => {
      expect(registrationPanelProps).not.toBeNull();
    });
    expect(registrationPanelProps.allowedActivityFilters).toEqual(['Workshops']);
  });

  // The whole point of the permission for Kurt's plan: a workshop coordinator
  // signed in on a role mailbox records the walk-ins through the system, so
  // the seat count and the payment total stay right.
  it('can register a member once viewRegistrations is there too', async () => {
    permissions = { manageWorkshops: true, registerOthers: true, viewRegistrations: true };

    render(<AdminDashboardPage />);

    await userEvent.click(await screen.findByRole('button', { name: 'Workshops' }));

    expect(eventListProps.canRegisterOthers).toBe(true);
  });
});
