// The four questions a Membership signup asks beyond the usual contact
// details. Shared by the browser (which renders them) and the Vercel functions
// (which store them), so the two cannot drift into accepting different answers.
//
// Four fixed questions rather than a per-event question builder, deliberately.
// The guild asks these four of everyone who joins or renews and has no second
// form that asks anything else, so a builder would be a configuration surface
// with exactly one configuration - and a column layout in the registration
// sheet that changes under the coordinator every time someone edits it.

export const MEMBERSHIP_PHONE_TYPES = [
  { label: 'Cell Phone (Mobile)', value: 'cell' },
  { label: 'Home Phone', value: 'home' }
];

export const MEMBERSHIP_RENEWAL_TYPES = [
  { label: 'New Member', value: 'new' },
  { label: 'Renewing Membership', value: 'renewing' }
];

export const MEMBERSHIP_VETERAN_ANSWERS = [
  { label: 'Yes', value: 'yes' },
  { label: 'No', value: 'no' }
];

// Long enough for a real answer about a working life, short enough that it
// cannot be used to push an unbounded string into a Firestore document or a
// spreadsheet cell.
export const MEMBERSHIP_SKILLS_MAX_LENGTH = 1500;

function labelFor(options, value) {
  return options.find((option) => option.value === value)?.label || '';
}

export function getMembershipPhoneTypeLabel(value) {
  return labelFor(MEMBERSHIP_PHONE_TYPES, value);
}

export function getMembershipRenewalTypeLabel(value) {
  return labelFor(MEMBERSHIP_RENEWAL_TYPES, value);
}

export function getMembershipVeteranLabel(value) {
  return labelFor(MEMBERSHIP_VETERAN_ANSWERS, value);
}

// Normalizes whatever arrived into the four stored fields. An unrecognised
// value becomes '' rather than being stored as typed: these are dropdown
// answers, and a value outside the list can only come from a tampered request.
export function sanitizeMembershipAnswers(answers = {}) {
  const inList = (options, value) => (
    options.some((option) => option.value === value) ? value : ''
  );

  return {
    membershipPhoneType: inList(MEMBERSHIP_PHONE_TYPES, String(answers.phoneType || '').trim()),
    membershipRenewalType: inList(MEMBERSHIP_RENEWAL_TYPES, String(answers.renewalType || '').trim()),
    membershipSkills: String(answers.skills || '').trim().slice(0, MEMBERSHIP_SKILLS_MAX_LENGTH),
    membershipVeteran: inList(MEMBERSHIP_VETERAN_ANSWERS, String(answers.veteran || '').trim())
  };
}

// The mailing address a membership signup has to carry, as the same shape of
// error map as the answers above - keyed by the form field each message
// belongs to.
//
// Required for a membership and only for a membership: the guild posts to its
// members, and the membership coordinator reads these off the registration
// sheet (see MEMBERSHIP_ADDRESS_HEADERS in eventRegistrationSheet.js). Every
// other event collects the same fields for the card payment, where they are
// optional and stay that way - a member registering for a class has already
// given the guild an address by then.
//
// Checked against the address that will END UP on the profile, which for a
// returning member may be the one already stored rather than anything typed
// today. The browser and api/create-registration.js both resolve it that way
// before calling this.
export function getMembershipAddressErrors(address = {}) {
  const street = String(address.street || '').trim();
  const city = String(address.city || '').trim();
  const state = String(address.state || '').trim();
  // Digits only, so '37902-1234' counts as the five it starts with and a
  // typed-in '379' does not.
  const postalCode = String(address.postalCode || '').replace(/\D/g, '');
  const errors = {};

  if (!street) {
    errors.billingStreet = 'Street address is required.';
  }

  if (!city) {
    errors.billingCity = 'City is required.';
  }

  // The form offers a dropdown of two-letter codes, so anything else arrived
  // from a request that did not come through it.
  if (state.length !== 2) {
    errors.billingState = 'Select the state.';
  }

  if (postalCode.length < 5) {
    errors.billingPostalCode = 'ZIP code is required.';
  }

  return errors;
}

export function hasCompleteMembershipAddress(address) {
  return Object.keys(getMembershipAddressErrors(address)).length === 0;
}

// Which of the four are required. Skills is optional on the user's
// instruction - plenty of members will not have an answer ready, and a
// required free-text box is how a signup gets abandoned.
export function getMembershipAnswerErrors(answers = {}) {
  const sanitized = sanitizeMembershipAnswers(answers);
  const errors = {};

  if (!sanitized.membershipPhoneType) {
    errors.membershipPhoneType = 'Select the type of phone.';
  }

  if (!sanitized.membershipRenewalType) {
    errors.membershipRenewalType = 'Select whether you are a new or renewing member.';
  }

  if (!sanitized.membershipVeteran) {
    errors.membershipVeteran = 'Select whether you are a veteran.';
  }

  return errors;
}
