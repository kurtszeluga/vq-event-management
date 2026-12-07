import {
  MEMBERSHIP_PHONE_TYPES,
  MEMBERSHIP_RENEWAL_TYPES,
  MEMBERSHIP_SKILLS_MAX_LENGTH,
  MEMBERSHIP_VETERAN_ANSWERS
} from '../../shared/membershipQuestions.js';

// The four questions the guild asks of a new or renewing member, in one place
// because two forms now ask them: the member-facing signup on RegisterPage and
// the admin panel recording a membership taken at a meeting.
//
// Extracted rather than copied. The answers are stored on the registration and
// read off it by the membership coordinator, so the two forms asking slightly
// different questions - or one of them missing a reworded option - would put
// answers on the record that nobody can compare. Validation was already shared
// (getMembershipAnswerErrors in shared/membershipQuestions.js); this is the
// other half.
//
// `namePrefix` exists because both forms can be mounted in the same document
// in tests, and two radio groups sharing a name would fight over which is
// checked.
function MembershipQuestionFields({
  disabled = false,
  fieldErrors = {},
  namePrefix = 'membership',
  phoneType,
  renewalType,
  skills,
  veteran,
  onPhoneTypeChange,
  onRenewalTypeChange,
  onSkillsChange,
  onVeteranChange
}) {
  return (
    <div className="membership-questions">
      <h3>Membership Questions</h3>
      <div className={`radio-field ${fieldErrors.membershipPhoneType ? 'field-invalid' : ''}`}>
        <span>Select the type of phone *</span>
        <div className="radio-options">
          {MEMBERSHIP_PHONE_TYPES.map((option) => (
            <label className="checkbox-label" key={option.value}>
              <input
                checked={phoneType === option.value}
                disabled={disabled}
                name={`${namePrefix}-phone-type`}
                type="radio"
                value={option.value}
                onChange={() => onPhoneTypeChange(option.value)}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </div>
      <div className={`radio-field ${fieldErrors.membershipRenewalType ? 'field-invalid' : ''}`}>
        <span>Are you a New member or Renewing your membership? *</span>
        <div className="radio-options">
          {MEMBERSHIP_RENEWAL_TYPES.map((option) => (
            <label className="checkbox-label" key={option.value}>
              <input
                checked={renewalType === option.value}
                disabled={disabled}
                name={`${namePrefix}-renewal-type`}
                type="radio"
                value={option.value}
                onChange={() => onRenewalTypeChange(option.value)}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </div>
      <div className={`radio-field ${fieldErrors.membershipVeteran ? 'field-invalid' : ''}`}>
        <span>Are you a Veteran? *</span>
        <div className="radio-options">
          {MEMBERSHIP_VETERAN_ANSWERS.map((option) => (
            <label className="checkbox-label" key={option.value}>
              <input
                checked={veteran === option.value}
                disabled={disabled}
                name={`${namePrefix}-veteran`}
                type="radio"
                value={option.value}
                onChange={() => onVeteranChange(option.value)}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </div>
      <label>
        <span>
          What skills set (previous work skills, quilting techniques or designs, life experience
          and other talents) would you be willing to share?
        </span>
        <textarea
          disabled={disabled}
          maxLength={MEMBERSHIP_SKILLS_MAX_LENGTH}
          rows={4}
          value={skills}
          onChange={(inputEvent) => onSkillsChange(inputEvent.target.value)}
        />
        <span className="form-help">Optional.</span>
      </label>
    </div>
  );
}

export default MembershipQuestionFields;
