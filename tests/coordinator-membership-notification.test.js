import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCoordinatorNotificationHtml,
  buildCoordinatorNotificationText
} from '../api/create-registration.js';

const MEMBERSHIP_EVENT = { eventType: 'Membership', id: 'evt-membership', isPaid: true, title: '2027 Membership' };
const CLASS_EVENT = { eventType: 'Class (Half Day)', id: 'evt-class', isPaid: true, title: 'Raw Edge Applique' };

const SUMMARY = {
  capacity: 0, capacityUnlimited: true, pendingPayment: 0,
  registered: 4, seatsAvailable: 0, totalPaid: 120, waitlisted: 0
};

const REGISTRATION = {
  amountDue: 30,
  email: 'nellie@example.com',
  eventPaymentRequired: true,
  membershipPhoneType: 'cell',
  membershipRenewalType: 'renewing',
  membershipSkills: 'Longarm quilting, binding',
  membershipVeteran: 'yes',
  name: 'Nellie Quilter',
  paymentStatus: 'Paid',
  phone: '865-555-0101',
  status: 'Registered',
  userId: 'user-nellie'
};

const ADDRESS = { city: 'Loudon', postalCode: '37774', state: 'TN', street: '145 Awohili Drive' };

function render(overrides = {}) {
  const options = {
    event: MEMBERSHIP_EVENT,
    membershipAddress: ADDRESS,
    printUrl: 'https://events.villagequilters.com/print',
    registration: REGISTRATION,
    summary: SUMMARY,
    ...overrides
  };

  return { html: buildCoordinatorNotificationHtml(options), text: buildCoordinatorNotificationText(options) };
}

test('a membership notification carries the answers as labels, not stored values', () => {
  const { html, text } = render();

  // 'renewing' and 'cell' are what the app calls these; the coordinator was
  // asked "Renewing Membership" and "Cell Phone (Mobile)".
  for (const output of [html, text]) {
    assert.match(output, /Renewing Membership/);
    assert.match(output, /Cell Phone \(Mobile\)/);
    assert.match(output, /Longarm quilting, binding/);
  }

  assert.match(text, /^Veteran: Yes$/m);
  assert.ok(!text.includes('Veteran: yes'));
});

test('a membership notification carries the mailing address', () => {
  const { html, text } = render();

  for (const output of [html, text]) {
    assert.match(output, /145 Awohili Drive/);
    assert.match(output, /Loudon, TN 37774/);
  }
});

test('the contact details were already there and stay there', () => {
  const { text } = render();

  assert.match(text, /^Name: Nellie Quilter$/m);
  assert.match(text, /^Email: nellie@example\.com$/m);
  assert.match(text, /^Phone: 865-555-0101$/m);
});

test('an ordinary registration gets no membership section at all', () => {
  // The whole point of keying off the event: a class coordinator should not
  // be sent a Veteran row, let alone an empty one.
  const { html, text } = render({
    event: CLASS_EVENT,
    membershipAddress: null,
    registration: { ...REGISTRATION, membershipPhoneType: '', membershipRenewalType: '', membershipSkills: '', membershipVeteran: '' }
  });

  for (const output of [html, text]) {
    assert.ok(!output.includes('Membership Details'));
    assert.ok(!output.includes('Veteran'));
    assert.ok(!output.includes('Skills / Interests'));
  }

  // The ordinary rows are untouched.
  assert.match(text, /^Name: Nellie Quilter$/m);
});

test('a walk-in with no profile says Not set rather than going blank', () => {
  // getMembershipAddressForEmail returns null when the registration has no
  // userId, which is exactly the coordinator-entered walk-in.
  const { html, text } = render({ membershipAddress: null });

  for (const output of [html, text]) {
    assert.match(output, /Membership Details/);
    assert.match(output, /Not set/);
  }

  assert.match(text, /^Street: Not set$/m);
  assert.match(text, /^City, State ZIP: Not set$/m);
});

test('a half-filled address does not leave stray punctuation', () => {
  const { text } = render({ membershipAddress: { city: 'Loudon', postalCode: '', state: '', street: '' } });

  assert.match(text, /^City, State ZIP: Loudon$/m);
  assert.ok(!text.includes('Loudon,'));
});

test('an unanswered question reads Not set, and no skills reads None given', () => {
  const { text } = render({
    registration: { ...REGISTRATION, membershipSkills: '', membershipVeteran: '' }
  });

  assert.match(text, /^Veteran: Not set$/m);
  assert.match(text, /^Skills \/ Interests: None given$/m);
});

test('the membership rows sit between the registrant and the event totals', () => {
  const { text } = render();

  assert.ok(text.indexOf('Phone: 865-555-0101') < text.indexOf('Membership Details'));
  assert.ok(text.indexOf('Membership Details') < text.indexOf('Current Status'));
});
