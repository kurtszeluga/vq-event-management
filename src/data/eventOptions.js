import { MAX_EVENT_IMAGES } from '../../shared/eventImages.js';

export { getEventPlaceholderImage } from '../../shared/eventImages.js';

// Types that can legitimately run without any registration - a Workshop is
// often just an open session members turn up to. These are the only types
// offered a None option in EventForm, and the list is read twice there: once
// to render the option, once to clear a stale 'none' when the type changes to
// one that does not offer it.
export const NO_REGISTRATION_EVENT_TYPES = ['Other', 'Workshop'];

// Re-exported so a component can reach the split without knowing where it
// lives; shared/ is the home because the server enforces the same list.
export { PROGRAM_EVENT_TYPES, isProgramEventType } from '../../shared/eventTypes.js';

export const EVENT_TYPES = [
  'Class (Half Day)',
  'Class (Full Day)',
  'Workshop',
  'Retreat',
  'Lecture',
  'Challenges',
  'Business Listing',
  'For Sale',
  'Membership',
  'Other'
];

// Types that never appear in any public list - not the Programs page, not the
// home page summary, not the GoDaddy feed. A Membership signup is reached only
// by the direct link an admin copies out of the Events module and posts where
// they want it, so it is excluded everywhere a list is built rather than being
// given a page of its own.
export const UNLISTED_EVENT_TYPES = ['Membership'];

export const EVENT_TIME_OPTIONS = [
  {
    value: 'half-day',
    label: 'Half Day Classes Are From 1:30 P.M. To 4:30 P.M.',
    startTime: '13:30',
    endTime: '16:30'
  },
  {
    value: 'full-day',
    label: 'Full Day Classes Are From 9:30 A.M. To 4:30 P.M.',
    startTime: '09:30',
    endTime: '16:30'
  },
  {
    value: 'workshop',
    label: 'Workshops Are From 9:30 A.M. To 4:30 P.M.',
    startTime: '09:30',
    endTime: '16:30'
  },
  {
    value: 'other',
    label: 'Other',
    startTime: '',
    endTime: ''
  }
];

// Built-in fallbacks for the Business Listing type dropdown. Super Users
// extend or replace this list from Configuration; these are what the dropdown
// offers before anything has been configured, and they stay available as
// built-in defaults afterwards.
export const BUSINESS_TYPES = [
  { label: 'Longarm Quilters', value: 'longarm-quilters' },
  { label: 'Quilt Patterns', value: 'quilt-patterns' },
  { label: 'Retreat Facilities', value: 'retreat-facilities' }
];

export const EVENT_LOCATIONS = [
  {
    value: 'chota-rec-center-room-a',
    label:
      'Chota Rec Center Room "A", Located At 145 Awohili Drive, Loudon, TN'
  },
  {
    value: 'other',
    label: 'Other'
  }
];

export const DEFAULT_EVENT_FORM = {
  additionalNotes: '',
  allowCashCheckPayment: false,
  allowNonMemberRegistration: false,
  address: '',
  askingPrice: '',
  businessName: '',
  // Business Listing only - which group the business belongs to, from the
  // configurable list in BUSINESS_TYPES / businessTypeDefaults.
  businessType: '',
  // The label is stored with the value because businessTypeDefaults is
  // admin-read-only - public surfaces cannot resolve one into the other.
  businessTypeLabel: '',
  capacity: '20',
  cashCheckOnly: false,
  // Cash/Check Only events: treat a registration as paid rather than leaving
  // a payment pending. The guild takes 15 dollars at the workshop door and
  // wants a head count, not a ledger of debts - so nothing should nag about
  // money the app was never going to collect. Switched off the day an event
  // takes payment online instead.
  assumePaidAtEvent: true,
  contactEmail: '',
  contactName: '',
  contactPhone: '',
  cost: '0',
  date: '',
  description: '',
  documentFileName: '',
  documentTitle: '',
  documentUrl: '',
  // A retreat runs across days, so it pairs an end date with `date`. Every
  // other type leaves this empty and reads as a single-day event.
  endDate: '',
  endTime: '',
  eventType: '',
  // Go-live transition: when set, the Register button links here instead of
  // registering in this app. Remove with the EventForm field.
  externalRegistrationUrl: '',
  capacityUnlimited: false,
  imageUrls: Array(MAX_EVENT_IMAGES).fill(''),
  isPaid: null,
  listingMode: '',
  location: '',
  locationPreset: '',
  // Membership only - the two dues rates and the day each starts. Copied onto
  // the event from Configuration at save, so changing the guild's dues applies
  // to a Membership event the next time it is saved.
  membershipEarlyFee: '25.00',
  membershipEarlyStart: '07-01',
  membershipRegularFee: '50.00',
  membershipRegularStart: '10-01',
  // Membership only - WHICH membership year this event sells. The guild runs
  // one event per year ("2027 Annual Guild Membership"), so the event is what
  // says which year a member just bought. Stored rather than worked out from
  // the day somebody signs up, because those two disagree at the edges: dues
  // paid from 1 October buy the following year, so an event still taking
  // money in its own October would tell a member the wrong year.
  membershipYear: '',
  ownerName: '',
  presenter: '',
  registrationCloseAt: '',
  registrationMode: '',
  registrationOpen: false,
  registrationOpenAt: '',
  serviceFee: '1.00',
  specialty: '',
  startTime: '',
  status: 'Published',
  supplyListFileName: '',
  supplyListTitle: '',
  supplyListUrl: '',
  timePreset: '',
  title: '',
  visibleFrom: '',
  // Whether a full event queues people. Default on, matching every event that
  // predates the field - see isWaitlistEnabled in shared/registrationWindow.js.
  waitlistEnabled: true,
  visibleUntil: '',
  // Business Listing only, and optional - stored exactly as typed, with the
  // scheme added at render time by normalizeWebsiteUrl.
  website: ''
};
