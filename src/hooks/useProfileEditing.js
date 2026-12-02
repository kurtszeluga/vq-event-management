import { useState } from 'react';
import { getMembershipAddressErrors } from '../../shared/membershipQuestions.js';

// Owns the "update your matched profile before registering" flow: showing
// the editable fields, validating them, and cancelling back to the matched
// profile's original values. Distinct from identity verification (proving
// who the registrant is) and from the registrant form itself (the fields
// being edited), which stay in their own hooks; this one just sequences
// start/cancel/save around them.
export function useProfileEditing({
  applyProfile,
  matchedProfile,
  registrant,
  // A membership signup cannot be taken without a mailing address, so the
  // Save in here holds the same line the submit does. Passed in rather than
  // worked out from the event, which this hook never sees.
  requireMailingAddress = false,
  setFieldErrors,
  setFormError
}) {
  const [needsProfileEdits, setNeedsProfileEdits] = useState(false);

  function handleStartProfileEdit() {
    setNeedsProfileEdits(true);
  }

  function handleCancelProfileEdit() {
    if (matchedProfile) {
      applyProfile(matchedProfile);
    }

    // Cancelling has to clear the validation state too, not just the values.
    // Save populates fieldErrors and formError, and formError renders well above
    // the edit block - so without this, cancelling closed the editor but left
    // "Please fix the highlighted profile fields before saving." on screen with
    // the fields still marked invalid, which reads as the button having done
    // nothing.
    setFieldErrors({});
    setFormError('');
    setNeedsProfileEdits(false);
  }

  function handleSaveProfileEdit() {
    const errors = validateProfileFields(registrant, { requireMailingAddress });

    setFieldErrors(errors);

    if (Object.keys(errors).length) {
      setFormError('Please fix the highlighted profile fields before saving.');
      return;
    }

    setFormError('');
    setNeedsProfileEdits(false);
  }

  return {
    handleCancelProfileEdit,
    handleSaveProfileEdit,
    handleStartProfileEdit,
    needsProfileEdits,
    setNeedsProfileEdits
  };
}

function validateProfileFields({
  billingCity,
  billingPostalCode,
  billingState,
  billingStreet,
  firstName,
  lastName,
  phone
}, { requireMailingAddress = false } = {}) {
  const errors = {};

  if (requireMailingAddress) {
    Object.assign(errors, getMembershipAddressErrors({
      city: billingCity,
      postalCode: billingPostalCode,
      state: billingState,
      street: billingStreet
    }));
  }

  if (!firstName.trim()) {
    errors.firstName = 'First name is required.';
  }

  if (!lastName.trim()) {
    errors.lastName = 'Last name is required.';
  }

  if (phone.replace(/\D/g, '').length < 10) {
    errors.phone = 'Phone number is required.';
  }

  if (billingState && billingState.length !== 2) {
    errors.billingState = 'Use the two-letter state code.';
  }

  if (billingPostalCode && billingPostalCode.trim().length < 5) {
    errors.billingPostalCode = 'ZIP code should be at least 5 characters.';
  }

  return errors;
}
