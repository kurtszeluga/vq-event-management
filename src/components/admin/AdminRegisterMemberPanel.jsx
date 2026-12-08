import { useEffect, useMemo, useRef, useState } from 'react';
import ConfirmDialog from '../ConfirmDialog.jsx';
import ModalDialog from '../ModalDialog.jsx';
import { createAdminRegistration } from '../../services/registrationService.js';
import { formatCurrency } from '../../utils/eventFormat.js';
import {
  buildDisplayName,
  formatPhoneNumber,
  getProfileFirstName,
  getProfileLastName
} from '../../utils/profileFormat.js';
import {
  canPayLaterByCashCheck,
  getEventPaymentTotal,
  getRegistrationUnavailableReason,
  isPaidEvent as getIsPaidEvent
} from '../../utils/registrationEligibility.js';
import { isMembershipEvent } from '../../../shared/membershipDues.js';
import MembershipQuestionFields from '../MembershipQuestionFields.jsx';
import {
  getMembershipAddressErrors,
  getMembershipAnswerErrors
} from '../../../shared/membershipQuestions.js';
import { US_STATES } from '../../data/usStates.js';

const MAX_VISIBLE_RESULTS = 8;
const ACTIVE_REGISTRATION_STATUSES = ['Pending Payment', 'Registered', 'Waitlisted'];

// Lets an admin with the registerOthers permission submit a registration on
// behalf of a member who doesn't use or is afraid of online tools. The event
// is fixed by which card the admin opened this from - only a member needs
// picking, not an event too. Payment defaults to cash/check only - this UI
// has no card entry at all - but an event that doesn't otherwise offer
// cash/check can be overridden case by case (cashCheckOverride below), for a
// member who cannot pay online regardless of the event's own settings. The
// server (create-registration.js) re-checks the same override independently
// rather than trusting this component's disabled state.
//
// Contact/phone info is shown read-only, straight from the member's own
// profile, and never sent back as profileUpdates - this form registers the
// member for an event, it does not edit their profile. A stale phone or
// missing name blocks submission with a pointer to User Controls instead of
// letting the admin silently rewrite someone else's profile here.
function AdminRegisterMemberPanel({
  event,
  existingRegistrations = [],
  initialMember = null,
  isFull = false,
  onClose,
  onRegistered,
  open,
  users
}) {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedMember, setSelectedMember] = useState(initialMember);
  // The walk-in path: somebody the guild has no record for yet, whose details
  // the coordinator types in rather than picks. Kept apart from
  // selectedMember rather than faked as one, because every read-only
  // "pulled from their profile" rule below applies to a picked member and to
  // none of this.
  const [addingNewPerson, setAddingNewPerson] = useState(false);
  const [newFirstName, setNewFirstName] = useState('');
  const [newLastName, setNewLastName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPhone, setNewPhone] = useState('');
  // Membership only. The same four questions and the same address the
  // member-facing signup collects, because they go on the same registration
  // record and the membership coordinator reads them off it.
  const [membershipPhoneType, setMembershipPhoneType] = useState('');
  const [membershipRenewalType, setMembershipRenewalType] = useState('');
  const [membershipVeteran, setMembershipVeteran] = useState('');
  const [membershipSkills, setMembershipSkills] = useState('');
  const [membershipStreet, setMembershipStreet] = useState('');
  const [membershipCity, setMembershipCity] = useState('');
  const [membershipState, setMembershipState] = useState('');
  const [membershipPostalCode, setMembershipPostalCode] = useState('');
  // The admin's attestation, which stands in for the member's own checkbox.
  const [termsAttested, setTermsAttested] = useState(false);
  const [duplicateRegistration, setDuplicateRegistration] = useState(null);
  const [cashCheckOverride, setCashCheckOverride] = useState(false);
  const [paymentReceived, setPaymentReceived] = useState(false);
  const [paymentReceivedMethod, setPaymentReceivedMethod] = useState('');
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [waitlistConfirmationOpen, setWaitlistConfirmationOpen] = useState(false);
  const idempotencyKeyRef = useRef(createAttemptKey());

  // Register Myself arrives with the admin's own profile already chosen, so
  // the search step is skipped entirely. Reset on reopen, since the same
  // mounted panel serves both that and the ordinary member search.
  useEffect(() => {
    if (open) {
      setSelectedMember(initialMember);
      setAddingNewPerson(false);
    }
  }, [initialMember, open]);

  // The same reason the member-facing page shows, from the same function, so
  // the two cannot drift into giving different answers about one event.
  const unavailableReason = getRegistrationUnavailableReason(event);
  const eventIsPaid = getIsPaidEvent(event || {});
  const eventAllowsCashCheck = canPayLaterByCashCheck(event || {});
  const canOverrideCashCheck = eventIsPaid && !eventAllowsCashCheck;
  const cashCheckAccepted = eventAllowsCashCheck || (canOverrideCashCheck && cashCheckOverride);
  const unsupported = eventIsPaid && !cashCheckAccepted;
  const profileIssue = getProfileIssue(selectedMember);
  const profileWarning = getProfileWarning(selectedMember);
  // Joining the guild means accepting its terms, which an admin cannot do for
  // somebody who is not there - so the walk-in path stops at Membership. The
  // server refuses it too. Recording dues for a member the guild already has
  // a profile for is a different case and still works.
  const isMembershipSignup = isMembershipEvent(event || {});
  const newPersonEmail = normalizeEmail(newEmail);
  // Typed an address the guild already holds. The server would attach the
  // registration to that profile anyway rather than make a second one, but
  // going through the profile is better: it brings the account-status and
  // duplicate checks with it, and it is how the admin finds out the person is
  // not a stranger after all.
  const matchedExistingProfile = useMemo(() => {
    if (!addingNewPerson || !newPersonEmail) {
      return null;
    }

    return (users || []).find((member) => normalizeEmail(member.email) === newPersonEmail) || null;
  }, [addingNewPerson, newPersonEmail, users]);
  const newPersonDuplicate = useMemo(() => {
    if (!addingNewPerson || !newPersonEmail) {
      return null;
    }

    return findActiveRegistration(existingRegistrations, { email: newPersonEmail });
  }, [addingNewPerson, existingRegistrations, newPersonEmail]);
  const activeDuplicate = duplicateRegistration || newPersonDuplicate;
  // A membership needs a mailing address, because the guild posts to its
  // members and the coordinator reads the address off the registration sheet.
  // For a member the guild already holds, it comes from their profile and is
  // not editable here - the same rule as their name and phone - so an
  // incomplete one is reported with where to fix it rather than patched
  // inline. For a walk-in there is no profile, so it is typed.
  const membershipAddressFromProfile = selectedMember?.billingAddress || null;
  const membershipAddress = selectedMember
    ? {
      city: membershipAddressFromProfile?.city || '',
      postalCode: membershipAddressFromProfile?.postalCode || '',
      state: membershipAddressFromProfile?.state || '',
      street: membershipAddressFromProfile?.street || ''
    }
    : {
      city: membershipCity.trim(),
      postalCode: membershipPostalCode.trim(),
      state: membershipState.trim(),
      street: membershipStreet.trim()
    };
  const membershipIssue = getMembershipIssue({
    address: membershipAddress,
    addressFromProfile: Boolean(selectedMember),
    isMembershipSignup,
    matchedProfileOnWalkIn: addingNewPerson ? matchedExistingProfile : null,
    phoneType: membershipPhoneType,
    renewalType: membershipRenewalType,
    skills: membershipSkills,
    termsAttested,
    veteran: membershipVeteran
  });
  const newPersonIssue = getNewPersonIssue({
    addingNewPerson,
    email: newEmail,
    firstName: newFirstName,
    lastName: newLastName
  })
    // A typed address matching an archived or inactive profile would be
    // refused by the server with "Please confirm whether you want to
    // reactivate the matched profile" - wording written for a self-registrant
    // choosing to reactivate their own, which says nothing to an admin who is
    // shown no such choice here. getProfileIssue has the version aimed at
    // them, so the matched profile's own problem is reported instead.
    || getProfileIssue(matchedExistingProfile);
  // Only offered when the registration will actually hold a seat - a full
  // event goes to the waitlist instead, and collecting payment for a spot
  // that isn't secured yet doesn't make sense until the member is promoted.
  const showPaymentReceivedPrompt = eventIsPaid && cashCheckAccepted && !isFull;

  const filteredMembers = useMemo(() => {
    const normalized = searchTerm.trim().toLowerCase();

    if (normalized.length < 2) {
      return [];
    }

    return (users || []).filter((member) => getMemberSearchText(member).includes(normalized));
  }, [searchTerm, users]);

  function resetForm() {
    setSearchTerm('');
    setSelectedMember(null);
    setAddingNewPerson(false);
    setNewFirstName('');
    setNewLastName('');
    setNewEmail('');
    setNewPhone('');
    setMembershipPhoneType('');
    setMembershipRenewalType('');
    setMembershipVeteran('');
    setMembershipSkills('');
    setMembershipStreet('');
    setMembershipCity('');
    setMembershipState('');
    setMembershipPostalCode('');
    setTermsAttested(false);
    setDuplicateRegistration(null);
    setCashCheckOverride(false);
    setPaymentReceived(false);
    setPaymentReceivedMethod('');
    setFormError('');
    setWaitlistConfirmationOpen(false);
    idempotencyKeyRef.current = createAttemptKey();
  }

  function handleClose() {
    resetForm();
    onClose();
  }

  function handleSelectMember(member) {
    setSelectedMember(member);
    setAddingNewPerson(false);
    setSearchTerm('');
    setDuplicateRegistration(findActiveRegistration(existingRegistrations, member));
    setCashCheckOverride(false);
    setFormError('');
  }

  function handleStartNewPerson() {
    setSelectedMember(null);
    setDuplicateRegistration(null);
    setAddingNewPerson(true);
    setSearchTerm('');
    setCashCheckOverride(false);
    setFormError('');
  }

  function handleChangeMember() {
    setSelectedMember(null);
    setAddingNewPerson(false);
    setNewFirstName('');
    setNewLastName('');
    setNewEmail('');
    setNewPhone('');
    setMembershipPhoneType('');
    setMembershipRenewalType('');
    setMembershipVeteran('');
    setMembershipSkills('');
    setMembershipStreet('');
    setMembershipCity('');
    setMembershipState('');
    setMembershipPostalCode('');
    setTermsAttested(false);
    setDuplicateRegistration(null);
    setCashCheckOverride(false);
    setPaymentReceived(false);
    setPaymentReceivedMethod('');
    setWaitlistConfirmationOpen(false);
    setFormError('');
  }

  async function handleSubmit(event_) {
    event_.preventDefault();
    setFormError('');

    if (!selectedMember && !addingNewPerson) {
      setFormError('Search for and select a member to register, or enter somebody who is not in the system yet.');
      return;
    }

    if (activeDuplicate) {
      setFormError('This person already has an active registration for this event.');
      return;
    }

    if (addingNewPerson && newPersonIssue) {
      setFormError(newPersonIssue);
      return;
    }

    if (membershipIssue) {
      setFormError(membershipIssue);
      return;
    }

    if (profileIssue) {
      setFormError(profileIssue);
      return;
    }

    if (unsupported) {
      setFormError('This event requires online card payment, which admin-initiated registration does not support.');
      return;
    }

    if (showPaymentReceivedPrompt && paymentReceived && !paymentReceivedMethod) {
      setFormError('Select whether the payment received was cash or check.');
      return;
    }

    if (isFull) {
      setWaitlistConfirmationOpen(true);
      return;
    }

    await performSubmit();
  }

  async function performSubmit() {
    // Last line of defence. This panel is only opened for an event group that
    // has an event, but the alternative to checking is `event.id` throwing
    // "undefined is not an object" out of the submit handler, which tells an
    // admin nothing and loses the form they just filled in.
    if (unavailableReason) {
      // The server refuses this too, in validateRegistrationEligibility - this
      // only stops a panel left open across a change to the event from
      // submitting and failing on the far side.
      setFormError(unavailableReason);
      return;
    }

    if (!event?.id) {
      setFormError('This event could not be loaded. Go back to Events/Activities and open it again.');
      setWaitlistConfirmationOpen(false);
      return;
    }

    setSubmitting(true);

    try {
      // No profileUpdates on either path, deliberately. This form registers
      // somebody for an event; it does not edit a profile. On the walk-in
      // path that matters more than it looks: a typed address can turn out to
      // match a profile the guild already holds, and profileUpdates would
      // then rewrite that person's name and phone from this form.
      //
      // The name is sent as one string, which the server splits for the
      // profile it creates - the same route a member-facing signup takes.
      const result = await createAdminRegistration({
        allowCashCheckOverride: canOverrideCashCheck && cashCheckOverride,
        email: addingNewPerson ? newPersonEmail : (selectedMember.email || ''),
        eventId: event.id,
        idempotencyKey: idempotencyKeyRef.current,
        name: addingNewPerson
          ? buildDisplayName(newFirstName.trim(), newLastName.trim())
          : buildDisplayName(getProfileFirstName(selectedMember), getProfileLastName(selectedMember)),
        paymentPreference: eventIsPaid && cashCheckAccepted ? 'cash-check-later' : '',
        paymentReceived: showPaymentReceivedPrompt && paymentReceived,
        paymentReceivedMethod: showPaymentReceivedPrompt && paymentReceived ? paymentReceivedMethod : '',
        phone: addingNewPerson ? newPhone.trim() : (selectedMember.phone || ''),
        // Membership only, and only what the signup itself sends. The terms
        // version is NOT sent: this panel does not subscribe to app settings,
        // so the server reads the version in force and records that instead of
        // a guess made here.
        ...(isMembershipSignup
          ? {
            adminTermsAttested: true,
            // The keys sanitizeMembershipAnswers reads, which are NOT the
            // keys it returns: it takes phoneType and gives back
            // membershipPhoneType. Sending the returned shape looks right and
            // sanitizes to four empty strings, so the panel passed its own
            // checks and the server refused every answer.
            membershipAnswers: {
              phoneType: membershipPhoneType,
              renewalType: membershipRenewalType,
              skills: membershipSkills.trim(),
              veteran: membershipVeteran
            },
            // Only ever for a walk-in: a member the guild already holds keeps
            // the address on their profile, which this form does not edit.
            // The server ignores typed details against an existing profile
            // for the same reason.
            ...(addingNewPerson
              ? { profileUpdates: {
                billingAddress: membershipAddress,
                firstName: newFirstName.trim(),
                lastName: newLastName.trim(),
                phone: newPhone.trim()
              } }
              : {})
          }
          : {}),
        // Left out entirely on the walk-in path: its absence is what tells
        // the server this is somebody with no record yet.
        ...(addingNewPerson ? {} : { profileUserId: selectedMember.userId || selectedMember.id })
      });

      resetForm();
      onRegistered(result);
    } catch (error) {
      setFormError(error.message);
      setWaitlistConfirmationOpen(false);
    } finally {
      setSubmitting(false);
    }
  }

  const selectedMemberDisplayName = selectedMember
    ? buildDisplayName(getProfileFirstName(selectedMember), getProfileLastName(selectedMember)) || selectedMember.email
    : (addingNewPerson
      ? buildDisplayName(newFirstName.trim(), newLastName.trim()) || newEmail.trim()
      : '');

  // Mirrors the member-facing page: no form at all when the event cannot take
  // registrations, and the reason is named. The server has always refused
  // these, but only after the admin had searched for a member and filled the
  // whole form in.
  if (open && unavailableReason) {
    return (
      <ModalDialog
        ariaLabelledBy="admin-register-member-title"
        backdropClassName="registration-modal-backdrop"
        dialogClassName="registration-modal-card"
        onClose={handleClose}
        open={open}
      >
        <div className="form-section-header form-section-header-stacked">
          <div className="form-section-header-top">
            <div>
              <h2 id="admin-register-member-title">Register A Member</h2>
              <p className="section-helper">{event?.title || 'This event'}</p>
            </div>
            <button
              className="button-link button-reset secondary-action compact-action"
              type="button"
              onClick={handleClose}
            >
              Close
            </button>
          </div>
        </div>
        <p className="form-error">{unavailableReason}</p>
      </ModalDialog>
    );
  }

  return (
    <>
      <ModalDialog
        ariaLabelledBy="admin-register-member-title"
        backdropClassName="registration-modal-backdrop"
        dialogClassName="registration-modal-card"
        onClose={submitting ? undefined : handleClose}
        open={open}
      >
        <div className="form-section-header form-section-header-stacked">
          <div className="form-section-header-top">
            <div>
              <h2 id="admin-register-member-title">Register A Member</h2>
              <p className="section-helper">
                {event?.title || 'This event'} - cash or check payment only.
              </p>
            </div>
            <button
              className="button-link button-reset secondary-action compact-action"
              disabled={submitting}
              type="button"
              onClick={handleClose}
            >
              Close
            </button>
          </div>
        </div>
        <form onSubmit={handleSubmit}>
          {!selectedMember && !addingNewPerson ? (
            <>
              <label>
                <span>Search Members</span>
                <input
                  autoFocus
                  onChange={(inputEvent) => setSearchTerm(inputEvent.target.value)}
                  placeholder="Search by name, email, or phone"
                  value={searchTerm}
                />
              </label>
              {searchTerm.trim().length >= 2 ? (
                <div className="admin-register-member-results">
                  {filteredMembers.length ? (
                    <>
                      {filteredMembers.slice(0, MAX_VISIBLE_RESULTS).map((member) => (
                        <button
                          className="button-link button-reset secondary-action compact-action admin-register-member-result"
                          key={member.id}
                          type="button"
                          onClick={() => handleSelectMember(member)}
                        >
                          <strong>
                            {buildDisplayName(getProfileFirstName(member), getProfileLastName(member))
                              || member.email
                              || 'Member'}
                          </strong>
                          <span>{member.email}</span>
                        </button>
                      ))}
                      {filteredMembers.length > MAX_VISIBLE_RESULTS ? (
                        <p className="form-help">
                          Showing {MAX_VISIBLE_RESULTS} of {filteredMembers.length} matches - refine your search.
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <p className="form-help">
                      No members found. If they are not in the system, enter them below.
                    </p>
                  )}
                </div>
              ) : null}
              {/* Offered without searching first, not only after a search
                  comes up empty: a coordinator at the door already knows the
                  person is new, and making them type a name into a search box
                  to be told so is a step for nothing. */}
              <div className="form-actions">
                <button
                  className="button-link button-reset secondary-action"
                  type="button"
                  onClick={handleStartNewPerson}
                >
                  {isMembershipSignup ? 'Sign Up Someone New' : 'Register Someone Not In The System'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="admin-register-member-selected">
                <div>
                  <strong>{selectedMemberDisplayName || 'Somebody not in the system'}</strong>
                  <span>{addingNewPerson ? (newEmail.trim() || 'No email yet') : selectedMember.email}</span>
                </div>
                <button
                  className="button-link button-reset secondary-action compact-action"
                  disabled={submitting}
                  type="button"
                  onClick={handleChangeMember}
                >
                  Change
                </button>
              </div>
              {activeDuplicate ? (
                <p className="form-error">
                  {selectedMemberDisplayName || 'This person'} already has an active registration
                  for this event (status: {activeDuplicate.status}). Their membership status is a
                  separate thing and changing it does not clear this - refund or cancel that
                  registration to sign them up again, or use Change to pick somebody else.
                </p>
              ) : null}
              {addingNewPerson ? (
                <>
                  {/* Typed here rather than read off a profile, because there
                      is no profile to read - this is the one path in this form
                      where the admin is the source of the details. A
                      members-only event turns what they type into a profile
                      (the server does it, in the same transaction as the
                      registration); an event that allows non-members records
                      a guest registration and creates nothing. */}
                  <div className="form-grid">
                    <label>
                      <span>First Name *</span>
                      <input
                        autoFocus
                        disabled={submitting}
                        onChange={(inputEvent) => setNewFirstName(inputEvent.target.value)}
                        value={newFirstName}
                      />
                    </label>
                    <label>
                      <span>Last Name *</span>
                      <input
                        disabled={submitting}
                        onChange={(inputEvent) => setNewLastName(inputEvent.target.value)}
                        value={newLastName}
                      />
                    </label>
                    <label>
                      <span>Email *</span>
                      <input
                        disabled={submitting}
                        onChange={(inputEvent) => setNewEmail(inputEvent.target.value)}
                        type="email"
                        value={newEmail}
                      />
                    </label>
                    <label>
                      <span>Phone</span>
                      <input
                        disabled={submitting}
                        onChange={(inputEvent) => setNewPhone(inputEvent.target.value)}
                        value={newPhone}
                      />
                    </label>
                  </div>
                  <p className="form-help">
                    The email is how the guild recognises them next time, so it is required even
                    though nothing is sent from here. A phone number is worth having - the guild
                    rings people about waitlist seats - but it is not required.
                  </p>
                  {matchedExistingProfile && !activeDuplicate ? (
                    <div className="form-notice admin-register-member-match">
                      <span>
                        The guild already has a profile for that address
                        {buildDisplayName(
                          getProfileFirstName(matchedExistingProfile),
                          getProfileLastName(matchedExistingProfile)
                        )
                          ? ` (${buildDisplayName(
                            getProfileFirstName(matchedExistingProfile),
                            getProfileLastName(matchedExistingProfile)
                          )})`
                          : ''}. Use it instead, so this registration goes on their record rather
                        than reading as a stranger with the same address.
                      </span>
                      <button
                        className="button-link button-reset secondary-action compact-action"
                        disabled={submitting}
                        type="button"
                        onClick={() => handleSelectMember(matchedExistingProfile)}
                      >
                        Use That Profile
                      </button>
                    </div>
                  ) : null}
                  {newPersonIssue && !activeDuplicate ? (
                    <p className="form-error">{newPersonIssue}</p>
                  ) : null}
                </>
              ) : (
                <>
                  <dl className="registration-detail-grid">
                    <div className="registration-detail-item">
                      <dt>Phone</dt>
                      <dd>{formatPhoneNumber(selectedMember.phone || '') || 'Not set'}</dd>
                    </div>
                    <div className="registration-detail-item">
                      <dt>Account Status</dt>
                      <dd>{getDisplayAccountStatus(selectedMember)}</dd>
                    </div>
                    <div className="registration-detail-item">
                      <dt>Membership Status</dt>
                      <dd>{getDisplayMembershipStatus(selectedMember)}</dd>
                    </div>
                  </dl>
                  <p className="form-help">
                    This is pulled from {selectedMemberDisplayName || 'the member'}'s profile and
                    cannot be edited here. Update it via User Controls first if it needs to change.
                  </p>
                  {profileIssue && !activeDuplicate ? (
                    <p className="form-error">{profileIssue}</p>
                  ) : null}
                  {/* .form-notice, not .form-error: something is worth doing,
                      but nothing has gone wrong and the Register button stays
                      live. */}
                  {profileWarning && !activeDuplicate ? (
                    <p className="form-notice">{profileWarning}</p>
                  ) : null}
                </>
              )}
              {isMembershipSignup ? (
                <>
                  {/* The member-facing signup's own questions, from one
                      component so the two forms cannot ask different things
                      about the same record. */}
                  <MembershipQuestionFields
                    disabled={submitting}
                    namePrefix="admin-membership"
                    phoneType={membershipPhoneType}
                    renewalType={membershipRenewalType}
                    skills={membershipSkills}
                    veteran={membershipVeteran}
                    onPhoneTypeChange={setMembershipPhoneType}
                    onRenewalTypeChange={setMembershipRenewalType}
                    onSkillsChange={setMembershipSkills}
                    onVeteranChange={setMembershipVeteran}
                  />
                  <h3>Mailing Address</h3>
                  {addingNewPerson ? (
                    <div className="form-grid">
                      <label>
                        <span>Street *</span>
                        <input
                          disabled={submitting}
                          onChange={(inputEvent) => setMembershipStreet(inputEvent.target.value)}
                          value={membershipStreet}
                        />
                      </label>
                      <label>
                        <span>City *</span>
                        <input
                          disabled={submitting}
                          onChange={(inputEvent) => setMembershipCity(inputEvent.target.value)}
                          value={membershipCity}
                        />
                      </label>
                      <label>
                        <span>State *</span>
                        <select
                          disabled={submitting}
                          onChange={(inputEvent) => setMembershipState(inputEvent.target.value)}
                          value={membershipState}
                        >
                          <option value="">Select a state</option>
                          {US_STATES.map((state) => (
                            <option key={state.value} value={state.value}>{state.label}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>ZIP *</span>
                        <input
                          disabled={submitting}
                          onChange={(inputEvent) => setMembershipPostalCode(inputEvent.target.value)}
                          value={membershipPostalCode}
                        />
                      </label>
                    </div>
                  ) : (
                    <>
                      <p className="form-help">
                        {[
                          membershipAddress.street,
                          membershipAddress.city,
                          [membershipAddress.state, membershipAddress.postalCode]
                            .filter(Boolean).join(' ')
                        ].filter(Boolean).join(', ') || 'No mailing address on this profile.'}
                      </p>
                      <p className="form-help">
                        The guild posts to its members, so a membership needs one. It comes from
                        the profile and cannot be edited here - add it in User Controls if it is
                        missing or wrong.
                      </p>
                    </>
                  )}
                  {/* The admin's attestation in place of the member's own
                      checkbox. The record stores the terms version and the
                      date exactly as a member's signup does, and says it came
                      through this admin - rather than claiming the member
                      clicked something they never saw. */}
                  <label className="checkbox-label">
                    <input
                      checked={termsAttested}
                      disabled={submitting}
                      type="checkbox"
                      onChange={(inputEvent) => setTermsAttested(inputEvent.target.checked)}
                    />
                    <span>
                      I confirm {selectedMemberDisplayName || 'this member'} has been given the
                      Guild terms and conditions and agrees to them. This is recorded against your
                      name on their membership.
                    </span>
                  </label>
                  {membershipIssue && !activeDuplicate ? (
                    <p className="form-error">{membershipIssue}</p>
                  ) : null}
                </>
              ) : null}
              {canOverrideCashCheck ? (
                <label className="checkbox-label">
                  <input
                    checked={cashCheckOverride}
                    disabled={submitting}
                    type="checkbox"
                    onChange={(inputEvent) => setCashCheckOverride(inputEvent.target.checked)}
                  />
                  <span>
                    Override: accept cash or check for this registration only, even though this
                    event does not otherwise offer it. Use this only when the member cannot pay
                    online.
                  </span>
                </label>
              ) : null}
              {/* Suppressed while a duplicate is showing, the same way
                  profileIssue and profileWarning are. Two red boxes at once
                  gave no clue which one was actually stopping the submit -
                  and this one is clearable by ticking the override, while
                  the duplicate is not. */}
              {unsupported && !activeDuplicate ? (
                <p className="form-error">
                  This event requires online card payment, which admin-initiated registration does
                  not support unless the override above is checked. Check it to accept cash or
                  check for this registration only, or have the member register themselves.
                </p>
              ) : eventIsPaid ? (
                <p className="form-help">
                  This registration will be marked pay by cash or check later. Cost:{' '}
                  {formatCurrency(getEventPaymentTotal(event))}.
                </p>
              ) : (
                <p className="form-help">This event is free - no payment is required.</p>
              )}
              {isFull && !unsupported ? (
                <p className="form-error">
                  This event is full. {selectedMemberDisplayName || 'This member'} cannot be given
                  an active seat - submitting will add them to the waitlist instead.
                </p>
              ) : null}
              {showPaymentReceivedPrompt ? (
                <>
                  <label className="checkbox-label">
                    <input
                      checked={paymentReceived}
                      disabled={submitting}
                      type="checkbox"
                      onChange={(inputEvent) => {
                        setPaymentReceived(inputEvent.target.checked);

                        if (!inputEvent.target.checked) {
                          setPaymentReceivedMethod('');
                        }
                      }}
                    />
                    <span>
                      Payment was already received (for example, handed to you in person) - mark
                      it paid now instead of leaving it pending.
                    </span>
                  </label>
                  {paymentReceived ? (
                    <div className="radio-field">
                      <span>How was payment received? *</span>
                      <div className="radio-options">
                        <label className="checkbox-label">
                          <input
                            checked={paymentReceivedMethod === 'Cash'}
                            disabled={submitting}
                            name="paymentReceivedMethod"
                            type="radio"
                            onChange={() => setPaymentReceivedMethod('Cash')}
                          />
                          <span>Cash</span>
                        </label>
                        <label className="checkbox-label">
                          <input
                            checked={paymentReceivedMethod === 'Check'}
                            disabled={submitting}
                            name="paymentReceivedMethod"
                            type="radio"
                            onChange={() => setPaymentReceivedMethod('Check')}
                          />
                          <span>Check</span>
                        </label>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}
              {formError ? <p className="form-error">{formError}</p> : null}
              <div className="form-actions">
                <button
                  className="button-link button-reset"
                  disabled={
                    submitting
                    || unsupported
                    || Boolean(activeDuplicate)
                    || Boolean(profileIssue)
                    || Boolean(newPersonIssue)
                    || Boolean(membershipIssue)
                    || (showPaymentReceivedPrompt && paymentReceived && !paymentReceivedMethod)
                  }
                  type="submit"
                >
                  {submitting
                    ? 'Registering...'
                    : (isMembershipSignup
                      ? 'Record Membership'
                      : (addingNewPerson ? 'Register This Person' : 'Register Member'))}
                </button>
                <button
                  className="button-link button-reset secondary-action"
                  disabled={submitting}
                  type="button"
                  onClick={handleClose}
                >
                  Cancel
                </button>
              </div>
            </>
          )}
        </form>
      </ModalDialog>
      <ConfirmDialog
        busy={submitting}
        cancelLabel="Go Back"
        confirmLabel="Add To Waitlist"
        description={`This event is full - ${selectedMemberDisplayName || 'this member'} cannot be given an active seat. They will be added to the waitlist instead of an active registration. Continue?`}
        open={waitlistConfirmationOpen}
        title="Event Full - Add To Waitlist Instead?"
        onCancel={() => {
          if (!submitting) {
            setWaitlistConfirmationOpen(false);
          }
        }}
        onConfirm={performSubmit}
      />
    </>
  );
}

// What stops a membership being recorded. Every one of these is a rule the
// server enforces too, checked here so the admin reads it beside the field
// rather than as a submit-time refusal:
//
// - the three required questions (skills is optional, by the guild's own form)
// - a complete mailing address, because the guild posts to its members and the
//   coordinator reads it off the registration sheet
// - the attestation, which is what stands in for the member's own checkbox
//
// And one rule only this side has: a walk-in whose typed address turns out to
// match a profile the guild already holds is sent to that profile. Both the
// address and the questions would otherwise be read off a record this form is
// not allowed to edit, so what the admin typed would quietly not be used.
function getMembershipIssue({
  address,
  addressFromProfile,
  isMembershipSignup,
  matchedProfileOnWalkIn,
  phoneType,
  renewalType,
  skills,
  termsAttested,
  veteran
}) {
  if (!isMembershipSignup) {
    return '';
  }

  if (matchedProfileOnWalkIn) {
    return 'The guild already has a profile for that email address. Use that profile so the membership goes on their record.';
  }

  const answerErrors = getMembershipAnswerErrors({
    phoneType,
    renewalType,
    skills,
    veteran
  });

  if (Object.keys(answerErrors).length) {
    return 'Answer every required membership question before recording this membership.';
  }

  if (Object.keys(getMembershipAddressErrors(address)).length) {
    return addressFromProfile
      ? 'This member has no complete mailing address on their profile. Add it in User Controls, then record their membership.'
      : 'Enter a complete mailing address - street, city, state and ZIP.';
  }

  if (!termsAttested) {
    return 'Confirm that this member has been given the Guild terms and agrees to them.';
  }

  return '';
}

// What stops the walk-in path submitting. Deliberately short: a name and an
// email. The email is required because it is the only durable handle on this
// person - findUserProfileByEmail matches on it, so it is what recognises them
// next time and what stops a second profile being made for them. Nothing is
// sent to it from here.
//
// The phone is not required, for the same reason it does not block a picked
// member: a gap worth having, not a reason the registration cannot exist. See
// getProfileWarning.
function getNewPersonIssue({ addingNewPerson, email, firstName, lastName }) {
  if (!addingNewPerson) {
    return '';
  }

  if (!firstName?.trim() || !lastName?.trim()) {
    return 'Enter a first and last name for the person being registered.';
  }

  const trimmedEmail = String(email || '').trim();

  if (!trimmedEmail) {
    return 'Enter an email address for the person being registered.';
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
    return 'Enter a valid email address for the person being registered.';
  }

  return '';
}

// Mirrors create-registration.js's alreadyRegistered check (same status list,
// same userId-or-email match) so the admin sees this before filling out the
// rest of the form, not as a submit-time server error.
function findActiveRegistration(registrations, member) {
  const memberUserId = member?.userId || member?.id || '';
  const memberEmail = normalizeEmail(member?.email);

  return (registrations || []).find((registration) => {
    if (!ACTIVE_REGISTRATION_STATUSES.includes(registration.status)) {
      return false;
    }

    return (memberUserId && registration.userId === memberUserId)
      || (memberEmail && normalizeEmail(registration.email) === memberEmail);
  }) || null;
}

// The registrant name/phone shown here are read straight from the member's
// stored profile (never edited in this form), so a stale or incomplete
// profile has to be fixed at the source - via User Controls - rather than
// patched inline as part of registering them for an event. Also catches an
// inactive/archived account before submit: the server refuses that with
// "Please confirm whether you want to reactivate the matched profile." -
// wording written for a self-registrant choosing to reactivate their own
// profile, which reads as a non sequitur to an admin who never sees a
// reactivation option in this form at all. Checking here, with wording aimed
// at the admin, means that server message should never actually be seen.
//
// Only the two things that make a registration record unusable block it. A
// missing phone number is a gap in the profile, not a reason the registration
// cannot exist - see getProfileWarning.
function getProfileIssue(member) {
  if (!member) {
    return '';
  }

  if (!isProfileActive(member)) {
    return `This member's account is ${getDisplayAccountStatus(member)}, not Active. Reactivate them via User Controls before registering them for this event.`;
  }

  const firstName = getProfileFirstName(member);
  const lastName = getProfileLastName(member);

  if (!firstName?.trim() || !lastName?.trim()) {
    return "This member's profile is missing a name. Update it via User Controls before registering them.";
  }

  return '';
}

// A missing or partial phone number used to block the registration outright,
// which put an admin in a bind this form cannot get them out of: the phone is
// read-only here, so the only way forward was to abandon the registration,
// go and edit the profile, and come back - for a member who may genuinely not
// have given the guild a phone number at all.
//
// It is worth saying, because the guild does ring people (the waitlist offer
// notification exists precisely so a coordinator can chase someone), so an
// event roster with no number on it is a real gap. But it is a gap in the
// profile, which is where it has to be fixed, and holding the registration
// hostage to it fixes nothing.
function getProfileWarning(member) {
  if (!member || getProfileIssue(member)) {
    return '';
  }

  const digits = String(member.phone || '').replace(/\D/g, '');

  if (!digits.length) {
    return "This member's profile has no phone number. You can register them anyway - add one via User Controls if the guild needs to reach them about this event.";
  }

  if (digits.length < 10) {
    return "This member's profile has an incomplete phone number. You can register them anyway - correct it via User Controls if the guild needs to reach them about this event.";
  }

  return '';
}

// Mirrors create-registration.js's getProfileStatus() exactly (including the
// Super User exception - Super User accounts aren't managed through the
// ordinary status field, so one whose status was never explicitly set should
// not read as inactive), so this client-side gate blocks in precisely the
// same cases the server would.
function isProfileActive(member) {
  return getDisplayAccountStatus(member) === 'Active';
}

function getDisplayAccountStatus(member) {
  if (member.role === 'Super User') {
    return 'Active';
  }

  return isArchivedProfile(member) ? 'Archived' : (member.status || 'Unknown');
}

function isArchivedProfile(member) {
  return Boolean(member.archivedBy || member.archivedDate || member.status === 'Archived');
}

// Mirrors UserControlPanel.jsx's getDisplayMembershipStatus(): Super Users
// aren't Guild members in the membership-tracking sense, so their
// membershipStatus field (if any) isn't meaningful here.
function getDisplayMembershipStatus(member) {
  if (member.role === 'Super User') {
    return 'N/A';
  }

  return member.membershipStatus || 'Unknown';
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function getMemberSearchText(member) {
  return [
    member.name,
    getProfileFirstName(member),
    getProfileLastName(member),
    member.email,
    member.phone
  ].filter(Boolean).join(' ').toLowerCase();
}

function createAttemptKey() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }

  return `attempt-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default AdminRegisterMemberPanel;
