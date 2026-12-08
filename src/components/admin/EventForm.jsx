import { useEffect, useMemo, useRef, useState } from 'react';
import { MAX_EVENT_IMAGES } from '../../../shared/eventImages.js';
import { isListingEventType } from '../../../shared/eventListing.js';
import {
  getGuildDateTimeLocalValue,
  getRegistrationListingConflicts,
  isRegistrationWindowInverted
} from '../../../shared/registrationWindow.js';
import {
  formatMonthDay,
  getDayBefore,
  getPaidMembershipYear,
  normalizeMembershipFeeSchedule,
  readMembershipFeeSchedule
} from '../../../shared/membershipDues.js';
import ConfirmDialog from '../ConfirmDialog.jsx';
import {
  BUSINESS_TYPES,
  DEFAULT_EVENT_FORM,
  NO_REGISTRATION_EVENT_TYPES,
  EVENT_LOCATIONS,
  EVENT_TIME_OPTIONS,
  EVENT_TYPES
} from '../../data/eventOptions.js';
import { createEvent, updateEvent } from '../../services/eventService.js';
import {
  deleteEventFile,
  uploadEventImage,
  uploadEventPdf
} from '../../services/storageService.js';
import {
  subscribeToActiveBusinessTypeDefaults,
  subscribeToActiveEventLocationDefaults,
  subscribeToActiveEventTimeDefaults,
  subscribeToPaymentSettings
} from '../../services/configurationService.js';
import { formatDateOnly, formatTimeRange } from '../../utils/eventFormat.js';
import { formatPhoneNumber } from '../../utils/profileFormat.js';

// Which Default Start/End Time entry a type opens with. Keyed on the entry's
// Dropdown Value, which a Super User sets in Configuration - so a type here
// whose entry has not been created yet simply falls back to Other with the
// times left blank, exactly as an unmapped type always has.
// The time of day a "list now" listing comes down on the day of the event.
const LISTING_END_DEFAULT_TIME = '09:00';

const eventTypeTimePresetMap = {
  'Class (Half Day)': 'half-day',
  'Class (Full Day)': 'full-day',
  Lecture: 'lecture',
  Workshop: 'workshop'
};

function isInvalidTimeRange(startTime, endTime) {
  return Boolean(startTime && endTime && endTime <= startTime);
}

function EventForm({
  allowedEventTypes = EVENT_TYPES,
  editingEvent,
  initialEventType = '',
  onCancelEdit,
  onSaved,
  userProfile
}) {
  // An account restricted to Programs is offered only program types, because
  // /api/admin-manage-event will refuse anything else and a dropdown that
  // leads to a refusal on save explains nothing at the moment of choosing.
  // An event already being edited keeps its own type in the list, so opening
  // an existing record never silently blanks the field.
  const selectableEventTypes = useMemo(() => {
    const existing = editingEvent?.eventType;

    return existing && !allowedEventTypes.includes(existing)
      ? [...allowedEventTypes, existing]
      : allowedEventTypes;
  }, [allowedEventTypes, editingEvent]);
  const documentInputRef = useRef(null);
  const imageInputRefs = useRef([]);
  const pdfInputRef = useRef(null);
  const [form, setForm] = useState(DEFAULT_EVENT_FORM);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [previewFile, setPreviewFile] = useState(null);
  const [uploadMessage, setUploadMessage] = useState('');
  const [uploadingField, setUploadingField] = useState('');
  const [saving, setSaving] = useState(false);
  const [savingAction, setSavingAction] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [configuredBusinessTypes, setConfiguredBusinessTypes] = useState([]);
  const [configuredLocations, setConfiguredLocations] = useState([]);
  const [configuredTimeOptions, setConfiguredTimeOptions] = useState([]);
  const [confirmNonMemberRegistrationOpen, setConfirmNonMemberRegistrationOpen] = useState(false);
  const [defaultServiceFee, setDefaultServiceFee] = useState('1.00');
  const [configuredDues, setConfiguredDues] = useState(() => normalizeMembershipFeeSchedule({}));
  const isEditing = Boolean(editingEvent);

  useEffect(() => {
    setForm(getInitialForm(editingEvent, initialEventType));
  }, [editingEvent, initialEventType]);

  useEffect(() => {
    const unsubscribeBusinessTypes = subscribeToActiveBusinessTypeDefaults(
      setConfiguredBusinessTypes,
      () => setConfiguredBusinessTypes([])
    );
    const unsubscribeLocations = subscribeToActiveEventLocationDefaults(
      setConfiguredLocations,
      () => setConfiguredLocations([])
    );
    const unsubscribeTimes = subscribeToActiveEventTimeDefaults(
      setConfiguredTimeOptions,
      () => setConfiguredTimeOptions([])
    );
    const unsubscribeSettings = subscribeToPaymentSettings(
      (settings) => {
        setDefaultServiceFee(formatServiceFeeDefault(settings.defaultServiceFee));
        setConfiguredDues(readMembershipFeeSchedule(settings));
      },
      () => {
        setDefaultServiceFee('1.00');
        setConfiguredDues(normalizeMembershipFeeSchedule({}));
      }
    );

    return () => {
      unsubscribeBusinessTypes();
      unsubscribeLocations();
      unsubscribeTimes();
      unsubscribeSettings();
    };
  }, []);

  useEffect(() => {
    if (form.eventType !== 'Membership') {
      return;
    }

    setForm((current) => ({
      ...current,
      membershipEarlyFee: formatServiceFeeDefault(configuredDues.earlyFee),
      membershipEarlyStart: configuredDues.earlyStart,
      membershipRegularFee: formatServiceFeeDefault(configuredDues.regularFee),
      membershipRegularStart: configuredDues.regularStart
    }));
  }, [configuredDues, form.eventType]);

  // An event saved before its type collected a time carries no timePreset and
  // no startTime - every published Lecture is in that state, since Lecture had
  // no time field until now. Editing one would open with the dropdown unset
  // and block the save on a field the admin never saw a default for, so seed
  // it from the type's own default the way creating one does.
  //
  // Runs after the options arrive rather than in getInitialForm, because the
  // defaults come from a Firestore subscription and are empty on first render.
  // Only ever fills a blank: an event saved as Other with its own times has a
  // truthy timePreset and is left alone.
  useEffect(() => {
    const presetValue = eventTypeTimePresetMap[form.eventType];

    if (!presetValue || form.timePreset || form.startTime) {
      return;
    }

    const option = eventTimeOptions.find((item) => item.value === presetValue);

    if (!option) {
      return;
    }

    setForm((current) => (
      current.timePreset || current.startTime
        ? current
        : {
            ...current,
            timePreset: option.value,
            startTime: option.startTime || '',
            endTime: option.endTime || ''
          }
    ));
    // eventTimeOptions is rebuilt every render, so it is deliberately not a
    // dependency - configuredTimeOptions is the state that actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configuredTimeOptions, form.eventType, form.startTime, form.timePreset]);

  useEffect(() => {
    if (!['future', 'now'].includes(form.registrationMode)) {
      return;
    }

    const defaultCloseAt = getRegistrationDefaultCloseAt(form);

    if (!defaultCloseAt || form.registrationCloseAt) {
      return;
    }

    setForm((current) => (
      current.registrationCloseAt
        ? current
        : { ...current, registrationCloseAt: defaultCloseAt }
    ));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    form.date,
    form.eventType,
    form.registrationCloseAt,
    form.registrationMode,
    form.startTime,
    form.timePreset
  ]);

  const eventTypeSelected = Boolean(form.eventType);
  // Locked, not merely defaulted. Reaching this form through the Membership
  // module - or opening a Membership event to edit - means the type is already
  // decided, and changing it by accident is a real hazard: it would strip the
  // dues schedule and turn a live signup into a flat-priced event. The generic
  // Events/Activities module still offers a free choice, so nothing here
  // prevents creating one deliberately from there.
  const eventTypeLocked = initialEventType === 'Membership'
    || editingEvent?.eventType === 'Membership';
  const eventLabel = form.eventType || 'Event';
  const businessTypeOptions = mergeOptionLists(configuredBusinessTypes, BUSINESS_TYPES);
  const eventLocations = mergeOptionLists(configuredLocations, EVENT_LOCATIONS);
  const eventTimeOptions = mergeOptionLists(configuredTimeOptions, EVENT_TIME_OPTIONS);
  const isBusinessListing = form.eventType === 'Business Listing';
  const isForSale = form.eventType === 'For Sale';
  const isChallenge = form.eventType === 'Challenges';
  const isRetreat = form.eventType === 'Retreat';
  const isLecture = form.eventType === 'Lecture';
  const isMembership = form.eventType === 'Membership';
  const isListingOnly = isBusinessListing || isForSale;
  const showEventScheduleFields = eventTypeSelected && !isListingOnly;
  // A challenge runs over a posting window rather than happening on a day, so
  // it collects no date, time or presenter - only the visibleFrom/visibleUntil
  // pair further down.
  const showDateField = showEventScheduleFields && !isChallenge && !isMembership;
  // A retreat runs across days, so its single date becomes a start/end pair.
  // The direct time fields below already give it a start and end time.
  const showEndDateField = showEventScheduleFields && isRetreat;
  const showTimePresetField = showEventScheduleFields && !isRetreat && !isChallenge && !isMembership;
  const showDirectTimeFields = showEventScheduleFields && isRetreat;
  const showPresenterField = showEventScheduleFields && !isRetreat && !isChallenge && !isMembership;
  const showCapacityField = showEventScheduleFields && !isLecture && !isChallenge && !isMembership;
  // A membership signup does not happen anywhere, so it collects no location.
  const showLocationFields = showEventScheduleFields && !isMembership;
  // Nothing to decide on an event that cannot fill.
  const showWaitlistField = showCapacityField && !form.capacityUnlimited;
  const showImageUpload = eventTypeSelected;
  const showDocumentUpload = isChallenge;
  const showSupplyListUpload = supportsSupplyList(form.eventType);
  const showRegistrationSection = eventTypeSelected && !isListingOnly && !isLecture;
  // A membership signup is how someone BECOMES a member, so restricting it to
  // members is not a setting anyone should be able to choose wrongly.
  const showNonMemberField = showRegistrationSection && !isMembership;
  const showFeesSection = eventTypeSelected && !isListingOnly && !isChallenge && !isLecture && !isMembership;
  // Membership replaces the Fees section rather than extending it: the price is
  // not a number typed here, it is the dues schedule from Configuration read
  // against the day the member signs up.
  const showMembershipDuesSection = isMembership;
  const showRegistrationDateFields = ['future', 'now'].includes(form.registrationMode);
  const supportsNoRegistration = NO_REGISTRATION_EVENT_TYPES.includes(form.eventType);

  function updateField(name, value) {
    setSuccessMessage('');
    setForm((current) => ({ ...current, [name]: value }));
    setFieldErrors((current) => {
      if (!current[name]) {
        return current;
      }

      const next = { ...current };
      delete next[name];
      return next;
    });
  }

  // Keyed on the event having a DATE, not on its type. It used to answer only
  // for classes and workshops, which left a Retreat or an Other event with an
  // empty Registration Ends box for the admin to fill in by hand - the two
  // types where the guild is least likely to want a different answer. A type
  // with no date of its own (Challenges, Membership) still gets nothing,
  // because there is nothing to count back from.
  function getRegistrationDefaultCloseAt(event) {
    const presetValue = event.timePreset || eventTypeTimePresetMap[event.eventType];
    const presetStartTime = eventTimeOptions.find(
      (option) => option.value === presetValue
    )?.startTime;

    return getEventStartDateTime({
      ...event,
      startTime: event.startTime || presetStartTime || ''
    });
  }

  // Switching to Now stamps both dates; switching to In The Future hands the
  // admin back a field they can see and edit, seeded with whatever Now left.
  function handleListingMode(value) {
    setSuccessMessage('');
    setForm((current) => stampNowDates(
      { ...current, listingMode: value },
      { defaultCloseAt: getRegistrationDefaultCloseAt(current) }
    ));
    setFieldErrors((current) => {
      const next = { ...current };
      delete next.listingMode;
      delete next.visibleFrom;
      delete next.registrationOpenAt;
      return next;
    });
  }

  // The listing date carries the registration-open date with it, for the same
  // reason updateScheduleField carries the close date with the event start.
  function updateListingStart(value) {
    setSuccessMessage('');
    setForm((current) => alignRegistrationOpenAt({ ...current, visibleFrom: value }));
    setFieldErrors((current) => {
      const next = { ...current };
      delete next.visibleFrom;
      delete next.registrationOpenAt;
      return next;
    });
  }

  function updateScheduleField(name, value) {
    setSuccessMessage('');
    setForm((current) => {
      const previousEventStart = getRegistrationDefaultCloseAt(current);
      const previousListingEnd = getListingEndDefault(current);
      const next = { ...current, [name]: value };
      const nextEventStart = getRegistrationDefaultCloseAt(next);

      if (
        ['future', 'now'].includes(next.registrationMode)
        && nextEventStart
        && (!current.registrationCloseAt || current.registrationCloseAt === previousEventStart)
      ) {
        next.registrationCloseAt = nextEventStart;
      }

      // The listing-end default is 9 a.m. on the day of the event, so it has
      // to follow the date whichever order the admin fills the form in -
      // picking the date after choosing Now is the common one. Carried only
      // while the field still holds the default it was given.
      if (
        next.listingMode === 'now'
        && (!current.visibleUntil || current.visibleUntil === previousListingEnd)
      ) {
        next.visibleUntil = getListingEndDefault(next) || next.visibleUntil;
      }

      return alignRegistrationCloseToListingEnd(next, nextEventStart);
    });
    setFieldErrors((current) => {
      const next = { ...current };
      delete next[name];
      if (name === 'date' || name === 'startTime') {
        delete next.registrationCloseAt;
      }
      if (name === 'date') {
        delete next.visibleUntil;
      }
      return next;
    });
  }

  function handleMoneyFieldFocus(name) {
    setForm((current) => {
      const value = current[name];

      if (value === '' || Number(value) !== 0) {
        return current;
      }

      return { ...current, [name]: '' };
    });
  }

  function handleAllowNonMemberRegistration(value) {
    if (value) {
      setConfirmNonMemberRegistrationOpen(true);
      return;
    }

    updateField('allowNonMemberRegistration', value);
  }

  function handleConfirmNonMemberRegistration() {
    updateField('allowNonMemberRegistration', true);
    setConfirmNonMemberRegistrationOpen(false);
  }

  function handleRegistrationMode(value) {
    setSuccessMessage('');
    setForm((current) => {
      const isRegistrationEnabled = ['future', 'now'].includes(value);
      const defaultCloseAt = getRegistrationDefaultCloseAt(current);

      return stampNowDates(
        {
          ...current,
          registrationMode: value,
          registrationOpenAt: isRegistrationEnabled ? current.registrationOpenAt : '',
          registrationCloseAt: isRegistrationEnabled
            ? defaultCloseAt || (value === 'now' ? '' : current.registrationCloseAt)
            : ''
        },
        { defaultCloseAt }
      );
    });
    setFieldErrors((current) => {
      const next = { ...current };
      delete next.registrationMode;
      return next;
    });
  }

  function handleTimePreset(value) {
    setSuccessMessage('');
    const option = eventTimeOptions.find((item) => item.value === value);
    setForm((current) => {
      const previousEventStart = getRegistrationDefaultCloseAt(current);
      const next = {
        ...current,
        timePreset: value,
        startTime: option?.startTime || '',
        endTime: option?.endTime || ''
      };
      const nextEventStart = getRegistrationDefaultCloseAt(next);

      if (
        ['future', 'now'].includes(next.registrationMode)
        && nextEventStart
        && (!current.registrationCloseAt || current.registrationCloseAt === previousEventStart)
      ) {
        next.registrationCloseAt = nextEventStart;
      }

      return next;
    });
  }

  function handleEventType(value) {
    setSuccessMessage('');
    const nextTimePreset = eventTypeTimePresetMap[value];
    const nextTimeOption = eventTimeOptions.find(
      (item) => item.value === nextTimePreset
    );
    const isClassOrWorkshop = Boolean(nextTimeOption);
    const isLectureType = value === 'Lecture';
    const isRetreatType = value === 'Retreat';
    const isChallengeType = value === 'Challenges';
    const isMembershipType = value === 'Membership';
    const isListingType = value === 'Business Listing' || value === 'For Sale';
    const defaultLocation = value && !isListingType && !isMembershipType
      ? getDefaultLocationForEventType(value, eventLocations)
      : null;
    // Membership is in neither list for the same reason it is in both: it has
    // a price and no seat limit, but neither comes from the fee or capacity
    // fields, so both are handled below rather than by these flags.
    const doesNotUseFees = [
      'Business Listing',
      'For Sale',
      'Challenges',
      'Lecture',
      'Membership'
    ].includes(value);
    const doesNotUseCapacity = [
      'Business Listing',
      'For Sale',
      'Challenges',
      'Lecture',
      'Membership'
    ].includes(value);

    setForm((current) => ({
      ...current,
      eventType: value,
      location: defaultLocation ? getLocationSelectionValue(defaultLocation) : '',
      locationPreset: defaultLocation?.value
        || (value && !isListingType && !isMembershipType ? 'other' : ''),
      timePreset: isChallengeType || isMembershipType ? 'other' : value ? nextTimeOption?.value || 'other' : '',
      startTime: isChallengeType || isMembershipType ? '00:00' : nextTimeOption?.startTime || '',
      endTime: isChallengeType || isMembershipType ? '00:00' : nextTimeOption?.endTime || '',
      capacityUnlimited: doesNotUseCapacity ? true : current.capacityUnlimited,
      allowCashCheckPayment: doesNotUseFees ? false : current.allowCashCheckPayment,
      cashCheckOnly: doesNotUseFees ? false : current.cashCheckOnly,
      // Defaulted to the year the dues taken today would buy, which is the
      // year this event is almost certainly being created for - one is
      // usually set up in the autumn, when October's dues already sell the
      // next year.
      membershipYear: isMembershipType
        ? current.membershipYear || String(getPaidMembershipYear(Date.now()))
        : current.membershipYear,
      allowNonMemberRegistration: isMembershipType
        ? true
        : value === 'Business Listing' || value === 'For Sale' || isLectureType
          ? false
          : current.allowNonMemberRegistration,
      presenter: isRetreatType || isChallengeType || isMembershipType ? '' : current.presenter,
      date: isChallengeType || isMembershipType ? '' : current.date,
      endDate: isRetreatType ? current.endDate : '',
      supplyListFileName: supportsSupplyList(value) ? current.supplyListFileName : '',
      supplyListTitle: supportsSupplyList(value) ? current.supplyListTitle : '',
      supplyListUrl: supportsSupplyList(value) ? current.supplyListUrl : '',
      documentFileName: value === 'Challenges' ? current.documentFileName : '',
      documentTitle: value === 'Challenges' ? current.documentTitle : '',
      documentUrl: value === 'Challenges' ? current.documentUrl : '',
      isPaid: doesNotUseFees ? false : current.isPaid,
      registrationMode: value === 'Business Listing' || value === 'For Sale' || isLectureType
        ? 'none'
        // Switching to a type that offers no None option would otherwise leave
        // 'none' selected with no matching <option> - the dropdown renders
        // blank, validation still passes because the value is set, and the
        // event saves taking no registrations without anyone choosing that.
        : current.registrationMode === 'none' && !NO_REGISTRATION_EVENT_TYPES.includes(value)
          ? ''
          : current.registrationMode,
      registrationCloseAt: isClassOrWorkshop && ['future', 'now'].includes(current.registrationMode)
        ? getRegistrationDefaultCloseAt({
            ...current,
            eventType: value,
            startTime: nextTimeOption?.startTime || ''
          })
        : value === 'Business Listing' || value === 'For Sale' || isLectureType
          ? ''
          : current.registrationCloseAt,
      registrationOpen: false,
      registrationOpenAt: value === 'Business Listing' || value === 'For Sale' || isLectureType
        ? ''
        : current.registrationOpenAt,
      visibleUntil: value === 'For Sale' ? '' : current.visibleUntil
    }));
    setFieldErrors((current) => {
      const next = { ...current };
      delete next.eventType;
      return next;
    });
  }

  function handleLocationPreset(value) {
    setSuccessMessage('');
    const location = eventLocations.find((item) => item.value === value);
    setForm((current) => ({
      ...current,
      location: value === 'other' ? '' : getLocationSelectionValue(location),
      locationPreset: value
    }));
  }

  function handleImageUrl(index, value) {
    setSuccessMessage('');
    setForm((current) => {
      const imageUrls = [...current.imageUrls];
      imageUrls[index] = value;
      return { ...current, imageUrls };
    });
  }

  // Three mutually-exclusive payment types, checkbox-styled rather than a
  // radio group per request - selecting one clears the state that would
  // make either of the other two read as checked.
  //
  // Cost and service fee are never cleared here even though Free hides both
  // and Cash/Check Only hides the fee - buildEventPayload already zeroes
  // whatever isn't applicable at save time, so leaving the underlying value
  // alone means switching back to a paid type restores what was there
  // instead of silently saving a real event at $0.
  function handlePaymentTypeSelection(paymentType) {
    setSuccessMessage('');
    setForm((current) => {
      if (paymentType === 'free') {
        return {
          ...current,
          allowCashCheckPayment: false,
          cashCheckOnly: false,
          isPaid: false
        };
      }

      if (paymentType === 'cashCheckOnly') {
        return {
          ...current,
          allowCashCheckPayment: true,
          cashCheckOnly: true,
          isPaid: true
        };
      }

      const nextServiceFee = current.serviceFee && Number(current.serviceFee) !== 0
        ? current.serviceFee
        : defaultServiceFee;

      return {
        ...current,
        // Cash/Check Only forces allowCashCheckPayment true above (it has no
        // other way to accept payment). That should not survive switching to
        // Online - only the admin's own "Allow cash/check payment later"
        // click should turn it on from here.
        allowCashCheckPayment: current.cashCheckOnly ? false : current.allowCashCheckPayment,
        cashCheckOnly: false,
        isPaid: true,
        serviceFee: nextServiceFee
      };
    });
    setFieldErrors((current) => {
      const next = { ...current };
      delete next.isPaid;
      return next;
    });
  }

  function resetForm() {
    setForm(getInitialForm(editingEvent, initialEventType));
    setError('');
    setFieldErrors({});
    setUploadMessage('');
    setUploadingField('');
    setSavingAction('');
    setSuccessMessage('The form has been reset.');
  }

  async function handleFileUpload(fieldName, file, options = {}) {
    if (!file) {
      return;
    }

    setError('');
    setUploadMessage('');
    setSuccessMessage('');
    setUploadingField(fieldName);

    try {
      const previousImageUrl = options.imageIndex !== undefined
        ? form.imageUrls[options.imageIndex]
        : '';
      const previousFileUrl = options.imageIndex === undefined
        ? form[fieldName]
        : '';
      const fileUrl = options.imageIndex !== undefined
        ? await uploadEventImage(file, userProfile)
        : await uploadEventPdf(file, userProfile);

      if (options.imageIndex !== undefined) {
        handleImageUrl(options.imageIndex, fileUrl);
        if (previousImageUrl && previousImageUrl !== fileUrl) {
          await deleteEventFile(previousImageUrl).catch(() => {});
        }
      } else {
        const fileNameField = fieldName === 'documentUrl'
          ? 'documentFileName'
          : 'supplyListFileName';
        const titleField = fieldName === 'documentUrl'
          ? 'documentTitle'
          : 'supplyListTitle';

        setForm((current) => ({
          ...current,
          [fieldName]: fileUrl.url,
          [fileNameField]: fileUrl.fileName,
          [titleField]: ''
        }));
        if (previousFileUrl && previousFileUrl !== fileUrl.url) {
          await deleteEventFile(previousFileUrl).catch(() => {});
        }
      }
      setUploadMessage(options.imageIndex !== undefined ? 'Image uploaded.' : 'Document uploaded.');
    } catch (pickerError) {
      setError(pickerError.message);
    } finally {
      setUploadingField('');
    }
  }

  async function handleRemoveImage(index) {
    const imageUrl = form.imageUrls[index];

    if (!imageUrl) {
      return;
    }

    setError('');
    setUploadMessage('');
    setSuccessMessage('');
    setUploadingField(`remove-image-${index}`);

    try {
      await deleteEventFile(imageUrl);
      handleImageUrl(index, '');
      setUploadMessage('Image removed.');
    } catch (deleteError) {
      handleImageUrl(index, '');
      setError(`Image removed from the event, but the stored file could not be deleted. ${deleteError.message}`);
    } finally {
      setUploadingField('');
    }
  }

  async function handleRemoveDocument() {
    const documentUrl = form.supplyListUrl;

    if (!documentUrl) {
      return;
    }

    setError('');
    setUploadMessage('');
    setSuccessMessage('');
    setUploadingField('remove-supplyListUrl');

    try {
      await deleteEventFile(documentUrl);
      updateField('supplyListUrl', '');
      updateField('supplyListFileName', '');
      updateField('supplyListTitle', '');
      setPreviewFile(null);
      setUploadMessage('Document removed.');
    } catch (deleteError) {
      updateField('supplyListUrl', '');
      updateField('supplyListFileName', '');
      updateField('supplyListTitle', '');
      setPreviewFile(null);
      setError(`Document removed from the event, but the stored file could not be deleted. ${deleteError.message}`);
    } finally {
      setUploadingField('');
    }
  }

  async function handleRemoveChallengeDocument() {
    const documentUrl = form.documentUrl;

    if (!documentUrl) {
      return;
    }

    setError('');
    setUploadMessage('');
    setSuccessMessage('');
    setUploadingField('remove-documentUrl');

    try {
      await deleteEventFile(documentUrl);
      updateField('documentUrl', '');
      updateField('documentFileName', '');
      updateField('documentTitle', '');
      setPreviewFile(null);
      setUploadMessage('Document removed.');
    } catch (deleteError) {
      updateField('documentUrl', '');
      updateField('documentFileName', '');
      updateField('documentTitle', '');
      setPreviewFile(null);
      setError(`Document removed from the event, but the stored file could not be deleted. ${deleteError.message}`);
    } finally {
      setUploadingField('');
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    await saveEvent({ asDraft: false });
  }

  async function handleSaveDraft() {
    await saveEvent({ asDraft: true });
  }

  async function saveEvent({ asDraft }) {
    setError('');
    setUploadMessage('');
    setSuccessMessage('');
    const validationErrors = asDraft
      ? validateDraftEventForm(form)
      : validateEventForm(form);

    if (Object.keys(validationErrors).length) {
      setFieldErrors(validationErrors);
      setError('Please fix the highlighted fields.');
      return;
    }

    setFieldErrors({});
    setSaving(true);
    setSavingAction(asDraft ? 'draft' : 'submit');

    const payload = buildEventPayload(form, showSupplyListUpload, asDraft);

    try {
      let savedEventId = editingEvent?.id || '';

      if (isEditing) {
        await updateEvent(editingEvent.id, payload, userProfile);
      } else {
        savedEventId = await createEvent({
          ...payload,
          createdBy: userProfile?.email || userProfile?.userId || 'admin'
        }, userProfile);
      }

      setForm(DEFAULT_EVENT_FORM);
      setSuccessMessage(
        asDraft
          ? 'Draft saved.'
          : isEditing
            ? 'Event changes saved.'
            : 'Event submitted and saved.'
      );
      onSaved({ ...payload, id: savedEventId, eventId: savedEventId });
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSaving(false);
      setSavingAction('');
    }
  }

  return (
    <>
      <form className="admin-form" noValidate onSubmit={handleSubmit}>
      <div className="form-section-header">
        <h2>{isEditing ? 'Edit Event' : 'Event/Activity Details'}</h2>
      </div>

      <div className="form-grid stacked">
        {eventTypeLocked ? (
          <label>
            <span>Event Type</span>
            <input disabled readOnly value={form.eventType} />
            <span className="form-help">
              Set by the {form.eventType} section and cannot be changed here.
            </span>
          </label>
        ) : (
          <label>
            <span>Event Type *</span>
            <select
              className={fieldErrors.eventType ? 'field-invalid' : ''}
              value={form.eventType}
              onChange={(event) => handleEventType(event.target.value)}
            >
              <option value="">Select One</option>
              {selectableEventTypes.map((eventType) => (
                <option key={eventType} value={eventType}>
                  {eventType}
                </option>
              ))}
            </select>
            <span className="form-help">
              Choose this first so the form can show the right fields.
            </span>
          </label>
        )}

        {!eventTypeSelected ? (
          <div className="event-form-placeholder form-span">
            <h3>Select an Event Type</h3>
            <p>The rest of the event card stays collapsed until you choose one.</p>
          </div>
        ) : null}

        {eventTypeSelected ? (
          <div className="event-type-card form-span">
            <h3>{getEventTypeCardTitle(form.eventType)}</h3>
            <div className="form-grid stacked">
        {!isBusinessListing ? (
          <label>
            <span>{eventLabel} Title *</span>
            <input
              className={fieldErrors.title ? 'field-invalid' : ''}
              value={form.title}
              onChange={(event) => updateField('title', event.target.value)}
              onBlur={(event) => updateField('title', toTitleCase(event.target.value))}
            />
          </label>
        ) : null}

        {isBusinessListing ? (
          <>
            <label>
              <span>Owner Name *</span>
              <input
                className={fieldErrors.ownerName ? 'field-invalid' : ''}
                value={form.ownerName}
                onChange={(event) => updateField('ownerName', event.target.value)}
                onBlur={(event) => updateField('ownerName', toTitleCase(event.target.value))}
              />
            </label>
            <label>
              <span>Business Type</span>
              <select
                className={fieldErrors.businessType ? 'field-invalid' : ''}
                value={form.businessType}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  const selected = businessTypeOptions.find((option) => option.value === nextValue);

                  // The label is stored alongside the value because the public
                  // pages cannot read businessTypeDefaults to resolve it.
                  setForm((current) => ({
                    ...current,
                    businessType: nextValue,
                    businessTypeLabel: selected?.label || ''
                  }));
                }}
              >
                <option value="">Select One</option>
                {businessTypeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <small className="form-help">
                Groups the listing on the business pages. Managed under Configuration.
              </small>
            </label>
            <label>
              <span>Business Name *</span>
              <input
                className={fieldErrors.businessName ? 'field-invalid' : ''}
                value={form.businessName}
                onChange={(event) => updateField('businessName', event.target.value)}
                onBlur={(event) => updateField('businessName', toTitleCase(event.target.value))}
              />
            </label>
            <label>
              <span>Specialty</span>
              <input
                className={fieldErrors.specialty ? 'field-invalid' : ''}
                value={form.specialty}
                onChange={(event) => updateField('specialty', event.target.value)}
                onBlur={(event) => updateField('specialty', toTitleCase(event.target.value))}
              />
            </label>
            <label>
              <span>Website</span>
              <input
                className={fieldErrors.website ? 'field-invalid' : ''}
                inputMode="url"
                placeholder="villagequilters.com"
                value={form.website}
                onChange={(event) => updateField('website', event.target.value)}
              />
              {fieldErrors.website ? <small>{fieldErrors.website}</small> : null}
            </label>
            <label>
              <span>Email *</span>
              <input
                className={fieldErrors.contactEmail ? 'field-invalid' : ''}
                type="email"
                value={form.contactEmail}
                onChange={(event) => updateField('contactEmail', event.target.value)}
              />
            </label>
            <label>
              <span>Phone *</span>
              <input
                className={fieldErrors.contactPhone ? 'field-invalid' : ''}
                value={form.contactPhone}
                onChange={(event) => updateField('contactPhone', formatPhoneNumber(event.target.value))}
              />
            </label>
            <label className="form-span">
              <span>Address *</span>
              <input
                className={fieldErrors.address ? 'field-invalid' : ''}
                value={form.address}
                onChange={(event) => updateField('address', event.target.value)}
                onBlur={(event) => updateField('address', toTitleCase(event.target.value))}
              />
            </label>
          </>
        ) : null}

        {isForSale ? (
          <>
            <label>
              <span>Asking Price *</span>
              <input
                className={fieldErrors.askingPrice ? 'field-invalid' : ''}
                min="0"
                step="0.01"
                type="number"
                value={form.askingPrice}
                onChange={(event) => updateField('askingPrice', event.target.value)}
              />
            </label>
            <label>
              <span>Contact Name *</span>
              <input
                className={fieldErrors.contactName ? 'field-invalid' : ''}
                value={form.contactName}
                onChange={(event) => updateField('contactName', event.target.value)}
                onBlur={(event) => updateField('contactName', toTitleCase(event.target.value))}
              />
            </label>
            <label>
              <span>Contact Email</span>
              <input
                type="email"
                value={form.contactEmail}
                onChange={(event) => updateField('contactEmail', event.target.value)}
              />
            </label>
            <label>
              <span>Contact Phone *</span>
              <input
                className={fieldErrors.contactPhone ? 'field-invalid' : ''}
                value={form.contactPhone}
                onChange={(event) => updateField('contactPhone', formatPhoneNumber(event.target.value))}
              />
            </label>
          </>
        ) : null}

        {showEventScheduleFields ? (
          <>
            {showDateField ? (
              <label>
                <span>{showEndDateField ? `${eventLabel} Start Date *` : `${eventLabel} Date *`}</span>
                <input
                  className={fieldErrors.date ? 'field-invalid' : ''}
                  type="date"
                  value={form.date}
                  onChange={(event) => updateScheduleField('date', event.target.value)}
                />
                {fieldErrors.date ? <small>{fieldErrors.date}</small> : null}
              </label>
            ) : null}

            {showEndDateField ? (
              <label>
                <span>{eventLabel} End Date *</span>
                <input
                  className={fieldErrors.endDate ? 'field-invalid' : ''}
                  min={form.date || undefined}
                  type="date"
                  value={form.endDate}
                  onChange={(event) => updateScheduleField('endDate', event.target.value)}
                />
                {fieldErrors.endDate ? <small>{fieldErrors.endDate}</small> : null}
              </label>
            ) : null}

            {showTimePresetField ? (
              <div className="form-stack-group">
                <label>
                  <span>{eventLabel} Time *</span>
                  <select
                    className={fieldErrors.timePreset ? 'field-invalid' : ''}
                    disabled={!eventTypeSelected}
                    value={form.timePreset}
                    onChange={(event) => handleTimePreset(event.target.value)}
                  >
                    <option value="">Select One</option>
                    {eventTimeOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {getTimeOptionDisplay(option)}
                      </option>
                    ))}
                  </select>
                  <span className="form-help">
                    Choose Other to enter a specific time.
                  </span>
                </label>
                {form.timePreset === 'other' ? (
                  <div className="form-row-pair nested-fields">
                    <label>
                      <span>Start Time</span>
                      <input
                        className={fieldErrors.startTime ? 'field-invalid' : ''}
                        disabled={!eventTypeSelected}
                        type="time"
                        value={form.startTime}
                        onChange={(event) =>
                          updateScheduleField('startTime', event.target.value)
                        }
                      />
                    </label>
                    <label>
                      <span>End Time</span>
                      <input
                        className={fieldErrors.endTime ? 'field-invalid' : ''}
                        disabled={!eventTypeSelected}
                        type="time"
                        value={form.endTime}
                        onChange={(event) =>
                          updateScheduleField('endTime', event.target.value)
                        }
                      />
                      {fieldErrors.endTime ? <small>{fieldErrors.endTime}</small> : null}
                    </label>
                  </div>
                ) : null}
              </div>
            ) : null}

            {showDirectTimeFields ? (
              <div className="form-row-pair">
                <label>
                  <span>{eventLabel} Start Time *</span>
                  <input
                    className={fieldErrors.startTime ? 'field-invalid' : ''}
                    disabled={!eventTypeSelected}
                    type="time"
                    value={form.startTime}
                    onChange={(event) => updateScheduleField('startTime', event.target.value)}
                  />
                </label>
                <label>
                  <span>{eventLabel} End Time *</span>
                  <input
                    className={fieldErrors.endTime ? 'field-invalid' : ''}
                    disabled={!eventTypeSelected}
                    type="time"
                    value={form.endTime}
                    onChange={(event) => updateScheduleField('endTime', event.target.value)}
                  />
                  {fieldErrors.endTime ? <small>{fieldErrors.endTime}</small> : null}
                </label>
              </div>
            ) : null}

            {showLocationFields ? (
            <div className="form-stack-group">
              <label>
                <span>{eventLabel} Location *</span>
                <select
                  className={fieldErrors.locationPreset ? 'field-invalid' : ''}
                  disabled={!eventTypeSelected}
                  value={form.locationPreset}
                  onChange={(event) => handleLocationPreset(event.target.value)}
                >
                  <option value="">Select One</option>
                  {eventLocations.map((location) => (
                    <option key={location.value} value={location.value}>
                      {getLocationOptionDisplay(location)}
                    </option>
                  ))}
                </select>
                <span className="form-help">
                  Choose Other only if the event is somewhere else.
                </span>
              </label>

              {form.locationPreset === 'other' ? (
                <label className="nested-fields">
                  <span>{eventLabel} Other Location *</span>
                  <input
                    className={fieldErrors.location ? 'field-invalid' : ''}
                    disabled={!eventTypeSelected}
                    value={form.location}
                    onChange={(event) => updateField('location', event.target.value)}
                    onBlur={(event) =>
                      updateField('location', toTitleCase(event.target.value))
                    }
                  />
                </label>
              ) : null}
            </div>
            ) : null}

            {showPresenterField ? (
              <label>
                <span>{eventLabel} Presenter/Instructor Name</span>
                <input
                  value={form.presenter}
                  onChange={(event) => updateField('presenter', event.target.value)}
                  onBlur={(event) =>
                    updateField('presenter', toTitleCase(event.target.value))
                  }
                />
              </label>
            ) : null}

            {showCapacityField ? (
              <div className="form-stack-group">
                <div className="capacity-row">
                  <div className="capacity-checkbox-field">
                    <span className="field-label-spacer" aria-hidden="true">
                      Capacity Option
                    </span>
                    <label className="checkbox-label">
                      <input
                        checked={form.capacityUnlimited}
                        disabled={!eventTypeSelected}
                        type="checkbox"
                        onChange={(event) =>
                          updateField('capacityUnlimited', event.target.checked)
                        }
                      />
                      <span>Unlimited Capacity</span>
                    </label>
                  </div>
                  <label>
                    <span>{eventLabel} Maximum Capacity</span>
                    <input
                      className={fieldErrors.capacity ? 'field-invalid' : ''}
                      disabled={!eventTypeSelected || form.capacityUnlimited}
                      min="0"
                      step="1"
                      type="number"
                      value={form.capacity}
                      onChange={(event) => updateField('capacity', event.target.value)}
                    />
                  </label>
                  <span className="form-help">
                    Check Unlimited Capacity if there is no registration limit.
                  </span>
                </div>
                {/* Only shown where seats can run out - an unlimited event has
                    no full state for a waitlist to answer. Default on, which
                    is what every event saved before this switch existed does
                    anyway: isWaitlistEnabled reads an absent value as on, so
                    adding the field cannot quietly take the waitlist away from
                    anything already configured. */}
                {showWaitlistField ? (
                  <label className="checkbox-label registration-exception-checkbox">
                    <input
                      checked={form.waitlistEnabled !== false}
                      disabled={!eventTypeSelected}
                      type="checkbox"
                      onChange={(event) =>
                        updateField('waitlistEnabled', event.target.checked)
                      }
                    />
                    <span className="checkbox-label-copy">
                      <strong>Allow a waitlist once this is full</strong>
                      <small>
                        On, people who arrive after the last seat goes join a
                        waitlist and are offered a place if one frees up. Off,
                        they are told it is full and cannot register.
                      </small>
                    </span>
                  </label>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        <label className="form-span">
          <span>{eventLabel} Description *</span>
          <textarea
            className={fieldErrors.description ? 'field-invalid' : ''}
            rows="5"
            value={form.description}
            onChange={(event) => updateField('description', event.target.value)}
          />
        </label>
            </div>
          </div>
        ) : null}
      </div>

      <div className="form-subsection">
        <h3>Images And Documents (Optional)</h3>
        <p className="form-help">
          Upload up to {MAX_EVENT_IMAGES} photos. Members browsing the listing can flip between them.
        </p>
        <div className="form-grid">
          {showImageUpload ? Array.from({ length: MAX_EVENT_IMAGES }, (_, index) => index).map((index) => (
            <div className="image-upload-field" key={index}>
              <span className="field-label">Photo {index + 1} Of {MAX_EVENT_IMAGES}</span>
              <input
                accept="image/*"
                className="visually-hidden-file"
                disabled={!eventTypeSelected || Boolean(uploadingField)}
                ref={(element) => {
                  imageInputRefs.current[index] = element;
                }}
                type="file"
                onChange={async (event) => {
                  await handleFileUpload(`image-${index}`, event.target.files?.[0], {
                    imageIndex: index
                  });
                  event.target.value = '';
                }}
              />
              <div className="upload-preview-layout">
                <div className="upload-control-panel">
                  <div className="file-action-row">
                    <button
                      className="button-link button-reset"
                      disabled={!eventTypeSelected || Boolean(uploadingField)}
                      type="button"
                      onClick={() => imageInputRefs.current[index]?.click()}
                    >
                      {form.imageUrls[index] ? 'Change Image' : 'Choose Image'}
                    </button>
                    {form.imageUrls[index] ? (
                      <button
                        className="text-button"
                        type="button"
                        onClick={() =>
                          setPreviewFile({
                            title: 'Uploaded Image',
                            type: 'image',
                            url: form.imageUrls[index]
                          })
                        }
                      >
                        View Full Size
                      </button>
                    ) : null}
                    {form.imageUrls[index] ? (
                      <button
                        className="danger-button"
                        disabled={!eventTypeSelected || Boolean(uploadingField)}
                        type="button"
                        onClick={() => handleRemoveImage(index)}
                      >
                        Remove Image
                      </button>
                    ) : null}
                  </div>
                  {uploadingField === `image-${index}` ? (
                    <span className="form-help">Uploading image...</span>
                  ) : null}
                  {uploadingField === `remove-image-${index}` ? (
                    <span className="form-help">Removing image...</span>
                  ) : null}
                  {uploadMessage.includes('Image') ? (
                    <span className="upload-inline-success">{uploadMessage}</span>
                  ) : null}
                </div>
                {form.imageUrls[index] ? (
                  <img
                    alt="Uploaded event preview"
                    className="uploaded-image-preview"
                    src={form.imageUrls[index]}
                  />
                ) : (
                  <div className="uploaded-image-placeholder">
                    No Image Selected
                  </div>
                )}
              </div>
              <span className="form-help upload-wide-help">
                Choose an image from your device. The app resizes it before saving.
              </span>
            </div>
          )) : null}
          {showDocumentUpload ? (
            <div className="document-upload-field form-span">
              <span className="field-label">Challenge PDF Upload</span>
              <input
                accept="application/pdf"
                className="visually-hidden-file"
                disabled={!eventTypeSelected || Boolean(uploadingField)}
                ref={documentInputRef}
                type="file"
                onChange={async (event) => {
                  await handleFileUpload('documentUrl', event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              <div className="upload-preview-layout">
                <div className="upload-control-panel">
                  <div className="file-action-row">
                    <button
                      className="button-link button-reset"
                      disabled={!eventTypeSelected || Boolean(uploadingField)}
                      type="button"
                      onClick={() => documentInputRef.current?.click()}
                    >
                      {form.documentUrl ? 'Change PDF' : 'Choose PDF'}
                    </button>
                    {form.documentUrl ? (
                      <>
                        <button
                          className="text-button"
                          type="button"
                          onClick={() =>
                            setPreviewFile({
                              title: form.documentTitle || 'Challenge PDF',
                              type: 'pdf',
                              url: form.documentUrl
                            })
                          }
                        >
                          View PDF
                        </button>
                        <button
                          className="danger-button"
                          disabled={!eventTypeSelected || Boolean(uploadingField)}
                          type="button"
                          onClick={handleRemoveChallengeDocument}
                        >
                          Remove PDF
                        </button>
                      </>
                    ) : null}
                  </div>
                  {form.documentUrl ? (
                    <label>
                      <span>PDF Display Title *</span>
                      <input
                        className={fieldErrors.documentTitle ? 'field-invalid' : ''}
                        disabled={!eventTypeSelected}
                        value={form.documentTitle}
                        onChange={(event) =>
                          updateField('documentTitle', event.target.value)
                        }
                        onBlur={(event) =>
                          updateField('documentTitle', toTitleCase(event.target.value))
                        }
                      />
                      {fieldErrors.documentTitle ? (
                        <small>{fieldErrors.documentTitle}</small>
                      ) : null}
                    </label>
                  ) : null}
                  {uploadingField === 'documentUrl' ? (
                    <span className="form-help">Uploading PDF...</span>
                  ) : null}
                  {uploadingField === 'remove-documentUrl' ? (
                    <span className="form-help">Removing PDF...</span>
                  ) : null}
                  {uploadMessage.includes('Document') ? (
                    <span className="upload-inline-success">{uploadMessage}</span>
                  ) : null}
                </div>
                <div className="upload-preview-panel">
                  {form.documentUrl ? (
                    <div className="uploaded-document-card">
                      <span className="document-file-icon">PDF</span>
                      <span>
                        <strong>{form.documentTitle || 'PDF Title Required'}</strong>
                        <small>{form.documentFileName || getFileNameFromUrl(form.documentUrl)}</small>
                      </span>
                    </div>
                  ) : (
                    <div className="uploaded-document-placeholder">
                      No PDF Selected
                    </div>
                  )}
                </div>
              </div>
              <span className="form-help upload-wide-help">
                Choose one PDF file for the challenge details.
              </span>
            </div>
          ) : null}
          {showSupplyListUpload ? (
            <div className="document-upload-field form-span">
              <span className="field-label">
                Supply List Upload
              </span>
              <input
                accept="application/pdf"
                className="visually-hidden-file"
                disabled={!eventTypeSelected || Boolean(uploadingField)}
                ref={pdfInputRef}
                type="file"
                onChange={async (event) => {
                  await handleFileUpload('supplyListUrl', event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              <div className="upload-preview-layout">
                <div className="upload-control-panel">
                  <div className="file-action-row">
                    <button
                      className="button-link button-reset"
                      disabled={!eventTypeSelected || Boolean(uploadingField)}
                      type="button"
                      onClick={() => pdfInputRef.current?.click()}
                    >
                      {form.supplyListUrl ? 'Change Document' : 'Choose Document'}
                    </button>
                    {form.supplyListUrl ? (
                      <>
                        <button
                          className="text-button"
                          type="button"
                          onClick={() =>
                            setPreviewFile({
                              title: form.supplyListTitle || 'Supporting Document',
                              type: 'pdf',
                              url: form.supplyListUrl
                            })
                          }
                        >
                          View PDF
                        </button>
                        <button
                          className="danger-button"
                          disabled={!eventTypeSelected || Boolean(uploadingField)}
                          type="button"
                          onClick={handleRemoveDocument}
                        >
                          Remove Document
                        </button>
                      </>
                    ) : null}
                  </div>
                  {form.supplyListUrl ? (
                    <label>
                      <span>Document Display Title *</span>
                      <input
                        className={fieldErrors.supplyListTitle ? 'field-invalid' : ''}
                        disabled={!eventTypeSelected}
                        value={form.supplyListTitle}
                        onChange={(event) =>
                          updateField('supplyListTitle', event.target.value)
                        }
                        onBlur={(event) =>
                          updateField('supplyListTitle', toTitleCase(event.target.value))
                        }
                      />
                      {fieldErrors.supplyListTitle ? (
                        <small>{fieldErrors.supplyListTitle}</small>
                      ) : null}
                    </label>
                  ) : null}
                  {uploadingField === 'supplyListUrl' ? (
                    <span className="form-help">Uploading PDF...</span>
                  ) : null}
                  {uploadingField === 'remove-supplyListUrl' ? (
                    <span className="form-help">Removing PDF...</span>
                  ) : null}
                  {uploadMessage.includes('Document') ? (
                    <span className="upload-inline-success">{uploadMessage}</span>
                  ) : null}
                </div>
                <div className="upload-preview-panel">
                  {form.supplyListUrl ? (
                    <div className="uploaded-document-card">
                      <span className="document-file-icon">PDF</span>
                      <span>
                        <strong>{form.supplyListTitle || 'Document Title Required'}</strong>
                        <small>{form.supplyListFileName || getFileNameFromUrl(form.supplyListUrl)}</small>
                      </span>
                    </div>
                  ) : (
                    <div className="uploaded-document-placeholder">
                      No Document Selected
                    </div>
                  )}
                </div>
              </div>
              <span className="form-help upload-wide-help">
                Choose one PDF file. The app saves the member link.
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {previewFile ? (
        <div className="file-preview-panel">
          <div className="file-preview-header">
            <h3>{previewFile.title}</h3>
            <button
              className="text-button"
              type="button"
              onClick={() => setPreviewFile(null)}
            >
              Close Preview
            </button>
          </div>
          {previewFile.type === 'image' ? (
            <img
              alt="Full size uploaded preview"
              className="file-preview-image"
              src={previewFile.url}
            />
          ) : (
            <iframe
              className="file-preview-frame"
              src={previewFile.url}
              title={previewFile.title}
            />
          )}
        </div>
      ) : null}

      {showMembershipDuesSection ? (
        <div className="form-subsection">
          <h3>Membership Dues</h3>
          <p className="form-help">
            {describeDuesSchedule({
              earlyFee: form.membershipEarlyFee,
              earlyStart: form.membershipEarlyStart,
              regularFee: form.membershipRegularFee,
              regularStart: form.membershipRegularStart
            })}
          </p>
          <p className="form-help">
            The member is charged whichever rate covers the day they sign up.
            Change the amounts or the dates in Configuration &gt; Payment
            Settings, then save this event again to pick them up.
          </p>
          {fieldErrors.membershipEarlyFee ? (
            <p className="form-error">{fieldErrors.membershipEarlyFee}</p>
          ) : null}
          {fieldErrors.membershipEarlyStart ? (
            <p className="form-error">{fieldErrors.membershipEarlyStart}</p>
          ) : null}
          <div className="form-grid compact">
            <label>
              <span>Membership Year *</span>
              <input
                className={fieldErrors.membershipYear ? 'field-invalid' : ''}
                max="2100"
                min="2000"
                step="1"
                type="number"
                value={form.membershipYear}
                onChange={(event) => updateField('membershipYear', event.target.value)}
              />
              <span className="form-help">
                The year this signup sells. A member who pays is a member for
                this year, and the signup page tells them so. Dues paid from
                the full-rate date onwards are for the following year, which is
                why this is set here rather than read off the calendar.
              </span>
            </label>
            <label>
              <span>Service Fee</span>
              <input
                min="0"
                step="0.01"
                type="number"
                value={form.serviceFee}
                onFocus={() => handleMoneyFieldFocus('serviceFee')}
                onChange={(event) => updateField('serviceFee', event.target.value)}
              />
              <span className="form-help">
                Added on top of the dues, the same as a paid class. Set it to 0
                to charge the dues alone.
              </span>
            </label>
          </div>
        </div>
      ) : null}
      {showFeesSection ? (
        <div className="form-subsection">
        <h3>Event/Activity Fees</h3>
        <div className="form-grid compact">
          <div className={`radio-field ${fieldErrors.isPaid ? 'field-invalid' : ''}`}>
            <span>Payment Type *</span>
            <span className="form-help">
              Choose how this event or activity is paid for.
            </span>
            <div className="radio-options">
              <label className="checkbox-label">
                <input
                  checked={form.isPaid === true && !form.cashCheckOnly}
                  disabled={!eventTypeSelected}
                  type="checkbox"
                  onChange={() => handlePaymentTypeSelection('online')}
                />
                <span>Online (Credit Card)</span>
              </label>
              <label className="checkbox-label">
                <input
                  checked={form.isPaid === true && Boolean(form.cashCheckOnly)}
                  disabled={!eventTypeSelected}
                  type="checkbox"
                  onChange={() => handlePaymentTypeSelection('cashCheckOnly')}
                />
                <span>Cash/Check Only</span>
              </label>
              <label className="checkbox-label">
                <input
                  checked={form.isPaid === false}
                  disabled={!eventTypeSelected}
                  type="checkbox"
                  onChange={() => handlePaymentTypeSelection('free')}
                />
                <span>Free</span>
              </label>
            </div>
          </div>
          {form.isPaid === true ? (
            <>
              <label>
                <span>Cost</span>
                <input
                  className={fieldErrors.cost ? 'field-invalid' : ''}
                  min="0.01"
                  step="0.01"
                  type="number"
                  value={form.cost}
                  onFocus={() => handleMoneyFieldFocus('cost')}
                  onChange={(event) => updateField('cost', event.target.value)}
                />
                <span className="form-help">
                  Enter the event price before any service fee.
                </span>
              </label>
              {!form.cashCheckOnly ? (
                <label>
                  <span>Service Fee</span>
                  <input
                    min="0"
                    step="0.01"
                    type="number"
                    value={form.serviceFee}
                    onFocus={() => handleMoneyFieldFocus('serviceFee')}
                    onChange={(event) =>
                      updateField('serviceFee', event.target.value)
                    }
                  />
                  <span className="form-help">
                    Leave the default unless the fee changes.
                  </span>
                </label>
              ) : (
                <p className="form-help">
                  Cash/Check Only events have no service fee - it only covers online card processing.
                </p>
              )}
              {!form.cashCheckOnly ? (
                <label className="checkbox-label registration-exception-checkbox">
                  <input
                    checked={Boolean(form.allowCashCheckPayment)}
                    type="checkbox"
                    onChange={(event) =>
                      updateField('allowCashCheckPayment', event.target.checked)
                    }
                  />
                  <span className="checkbox-label-copy">
                    <strong>Allow cash/check payment later</strong>
                    <small>
                      Use only when registrants may reserve a spot now and pay by cash or check later.
                    </small>
                  </span>
                </label>
              ) : (
                <label className="checkbox-label registration-exception-checkbox">
                  <input
                    checked={Boolean(form.assumePaidAtEvent)}
                    type="checkbox"
                    onChange={(event) =>
                      updateField('assumePaidAtEvent', event.target.checked)
                    }
                  />
                  <span className="checkbox-label-copy">
                    <strong>Assume the fee is collected at the event</strong>
                    <small>
                      A registration is recorded as paid by cash at the event, so
                      nothing shows as a pending payment and Payment Review stays
                      quiet. The cost is still shown to the registrant. Switch
                      this off to track who has paid, and each registration waits
                      as unpaid until you record it.
                    </small>
                  </span>
                </label>
              )}
            </>
          ) : null}
        </div>
      </div>
      ) : null}

      <div className="form-subsection">
        <h3>Website Listing and Event Registration</h3>
        <div className="form-grid stacked">
          <div className="form-stack-group">
            <label>
              {/* A membership signup is in no public list, so "List On
                  Website" would promise something that never happens. These
                  dates still decide whether the registration LINK works -
                  isEventVisible() gates registration as well as listing, on
                  the server as well as in the browser - so the control
                  matters, it just does something else here. */}
              <span>{isMembership ? 'Open The Signup Link' : 'List On Website'}</span>
              <select
                className={fieldErrors.listingMode ? 'field-invalid' : ''}
                disabled={!eventTypeSelected}
                value={form.listingMode}
                onChange={(event) => handleListingMode(event.target.value)}
              >
                <option value="">Select One</option>
                <option value="now">Now</option>
                <option value="future">In The Future</option>
              </select>
              <span className="form-help">
                {isMembership
                  ? 'Membership never appears in a list on the website. These dates control whether the registration link works - after the Remove Listing date it stops accepting signups.'
                  : 'Choose Now to show the listing as soon as it is saved. It will come down at '
                    + '9:00 A.M. on the day of the event unless you change Remove Listing.'}
              </span>
            </label>
            {/* Rendered for Now as well as In The Future. Remove Listing was
                hidden for Now, so a listing told to appear immediately had no
                stated end at all - and now that Now seeds it with 9 a.m. on
                the day of the event, the field has to be on screen for that
                to be a default rather than a decision made for the admin. */}
            {['future', 'now'].includes(form.listingMode) || isChallenge ? (
              <div className="form-row-pair nested-fields">
                {form.listingMode === 'future' ? (
                  <label>
                    <span>Post Listing</span>
                    <input
                      className={fieldErrors.visibleFrom ? 'field-invalid' : ''}
                      disabled={!eventTypeSelected}
                      type="datetime-local"
                      value={form.visibleFrom}
                      onChange={(event) => updateListingStart(event.target.value)}
                    />
                  </label>
                ) : null}
                {!isForSale ? (
                  <label>
                    <span>Remove Listing{form.listingMode === 'future' || isChallenge ? ' *' : ''}</span>
                    <input
                      className={fieldErrors.visibleUntil ? 'field-invalid' : ''}
                      disabled={!eventTypeSelected}
                      type={isChallenge ? 'date' : 'datetime-local'}
                      value={isChallenge ? getDateInputValue(form.visibleUntil) : form.visibleUntil}
                      onChange={(event) =>
                        updateField(
                          'visibleUntil',
                          isChallenge ? toMidnightDateTimeValue(event.target.value) : event.target.value
                        )
                      }
                    />
                  </label>
                ) : null}
              </div>
            ) : null}
          </div>
          {showRegistrationSection ? (
            <div className="form-stack-group">
            <label>
              <span>Enable Event Registration</span>
              <select
                className={fieldErrors.registrationMode ? 'field-invalid' : ''}
                disabled={!eventTypeSelected}
                value={form.registrationMode}
                onChange={(event) =>
                  handleRegistrationMode(event.target.value)
                }
              >
                <option value="">Select One</option>
                <option value="now">Now</option>
                <option value="future">In The Future</option>
                {supportsNoRegistration ? (
                  <option value="none">None</option>
                ) : null}
              </select>
              <span className="form-help">
                Choose Now to let members register as soon as it is saved.
                {supportsNoRegistration
                  ? ' Choose None for an event that takes no registrations at all.'
                  : ''}
              </span>
            </label>
            {showRegistrationDateFields ? (
              <div className="form-row-pair nested-fields">
                <span className="form-help form-span">
                  Members can only register between these two times.
                </span>
                <label>
                  <span>Registration Starts</span>
                  <input
                    className={
                      fieldErrors.registrationOpenAt ? 'field-invalid' : ''
                    }
                    disabled={!eventTypeSelected}
                    type={isChallenge ? 'date' : 'datetime-local'}
                    value={isChallenge ? getDateInputValue(form.registrationOpenAt) : form.registrationOpenAt}
                    onChange={(event) =>
                      updateField(
                        'registrationOpenAt',
                        isChallenge ? toMidnightDateTimeValue(event.target.value) : event.target.value
                      )
                    }
                  />
                  {fieldErrors.registrationOpenAt ? (
                    <small>{fieldErrors.registrationOpenAt}</small>
                  ) : null}
                </label>
                <label>
                  <span>Registration Ends</span>
                  <input
                    className={
                      fieldErrors.registrationCloseAt ? 'field-invalid' : ''
                    }
                    disabled={!eventTypeSelected}
                    type={isChallenge ? 'date' : 'datetime-local'}
                    value={isChallenge ? getDateInputValue(form.registrationCloseAt) : form.registrationCloseAt}
                    onChange={(event) =>
                      updateField(
                        'registrationCloseAt',
                        isChallenge ? toMidnightDateTimeValue(event.target.value) : event.target.value
                      )
                    }
                  />
                  {fieldErrors.registrationCloseAt ? (
                    <small>{fieldErrors.registrationCloseAt}</small>
                  ) : null}
                </label>
              </div>
            ) : null}
            {/*
              Go-live transition only. Delete this field, its validation and
              getExternalRegistrationUrl() once the last event still run by the
              previous system has passed.
            */}
            <label>
              <span>Use Previous Registration System (URL)</span>
              <input
                className={fieldErrors.externalRegistrationUrl ? 'field-invalid' : ''}
                disabled={!eventTypeSelected}
                placeholder="https://..."
                type="url"
                value={form.externalRegistrationUrl || ''}
                onChange={(event) => updateField('externalRegistrationUrl', event.target.value)}
              />
              {fieldErrors.externalRegistrationUrl ? (
                <small>{fieldErrors.externalRegistrationUrl}</small>
              ) : (
                <span className="form-help">
                  Temporary. Fill this in and the Register button sends members to
                  that address instead of registering them here. Leave it empty for
                  everything else.
                </span>
              )}
            </label>
            {showNonMemberField ? (
              <label className="checkbox-label registration-exception-checkbox">
                <input
                  checked={Boolean(form.allowNonMemberRegistration)}
                  disabled={!eventTypeSelected}
                  type="checkbox"
                  onChange={(event) =>
                    handleAllowNonMemberRegistration(event.target.checked)
                  }
                />
                <span className="checkbox-label-copy">
                  <span>Allow Non-Members To Register</span>
                  <span className="form-help">
                    Use only for rare events where Guild membership is not required.
                  </span>
                </span>
              </label>
            ) : null}
            {isMembership ? (
              <p className="form-help">
                Anyone can use this signup, member or not - that is what it is
                for, so there is no members-only option on it.
              </p>
            ) : null}
          </div>
          ) : null}
        </div>
      </div>

      {error ? <p className="form-error">{error}</p> : null}
      {successMessage ? <p className="form-success">{successMessage}</p> : null}
      <div className="form-actions">
        <button
          className="button-link button-reset"
          disabled={saving || Boolean(uploadingField)}
          type="submit"
        >
          {saving && savingAction === 'submit' ? 'Saving...' : 'Submit/Save'}
        </button>
        <button
          className="button-link button-reset secondary-action"
          disabled={saving || Boolean(uploadingField)}
          type="button"
          onClick={handleSaveDraft}
        >
          {saving && savingAction === 'draft' ? 'Saving Draft...' : 'Save As Draft'}
        </button>
        <button
          className="button-link button-reset secondary-action"
          disabled={saving}
          type="button"
          onClick={resetForm}
        >
          Reset Form
        </button>
        {/* Offered when creating as well as editing. Reset Form only clears
            the fields and leaves you sitting on the form, so without this
            there was no way out of a new record except saving it. The handler
            already falls back to the draft event type, so it knows which list
            to return to when there is nothing being edited. */}
        <button
          className="button-link button-reset secondary-action"
          disabled={saving || Boolean(uploadingField)}
          type="button"
          onClick={onCancelEdit}
        >
          {isEditing ? 'Cancel Edit' : 'Cancel'}
        </button>
      </div>
      </form>
      <ConfirmDialog
        cancelLabel="Keep Members Only"
        confirmLabel="Allow Non-Members"
        description="Confirm NON member registration allowed"
        open={confirmNonMemberRegistrationOpen}
        title="Allow Non-Member Registration"
        tone="danger"
        onCancel={() => setConfirmNonMemberRegistrationOpen(false)}
        onConfirm={handleConfirmNonMemberRegistration}
      />
    </>
  );
}

export function validateEventForm(form) {
  const errors = {};
  const isBusinessListing = form.eventType === 'Business Listing';
  const isForSale = form.eventType === 'For Sale';
  const isChallenge = form.eventType === 'Challenges';
  const isRetreat = form.eventType === 'Retreat';
  const isLecture = form.eventType === 'Lecture';
  const isMembership = form.eventType === 'Membership';
  const requiresSchedule = form.eventType && !isBusinessListing && !isForSale;
  // Every one of these must agree with what the form actually SHOWS for the
  // type. A requirement on a field the type does not render cannot be
  // satisfied and cannot be seen: the save fails with "Please fix the
  // highlighted fields" and nothing is highlighted, because the field is not
  // on screen to highlight. Membership collects no location, date, time,
  // capacity or payment type, so it requires none of them.
  const requiresLocation = requiresSchedule && !isMembership;
  const requiresDate = requiresSchedule && !isChallenge && !isMembership;
  const requiresEndDate = requiresDate && isRetreat;
  const requiresTime = requiresSchedule && !isChallenge && !isMembership;
  const requiresTimePreset = requiresTime && !isRetreat;
  const requiresDirectTime = requiresTime && isRetreat;
  const requiresCapacity = requiresSchedule && !isLecture && !isChallenge && !isMembership;
  const requiresRegistration = form.eventType && !isBusinessListing && !isForSale && !isLecture;
  const requiresFees = requiresSchedule && !isLecture && !isChallenge && !isMembership;

  if (!form.eventType) {
    errors.eventType = 'Event type is required.';
  }

  // Go-live transition. Rejected rather than silently ignored: the field is
  // dropped by getExternalRegistrationUrl() unless it is http(s), so a typo
  // would leave the event registering here while the admin believed otherwise.
  if (
    String(form.externalRegistrationUrl || '').trim()
    && !/^https?:\/\/\S+$/i.test(String(form.externalRegistrationUrl).trim())
  ) {
    errors.externalRegistrationUrl = 'Enter a full address starting with http:// or https://';
  }

  if (requiresDate && !form.date) {
    errors.date = 'Event date is required.';
  }

  if (requiresEndDate && !form.endDate) {
    errors.endDate = 'End date is required.';
  }

  // Caught here rather than left to the date input's `min`, which a browser
  // enforces on the picker but not on a typed or pasted value.
  if (requiresEndDate && form.date && form.endDate && form.endDate < form.date) {
    errors.endDate = 'End date cannot be before the start date.';
  }

  if (requiresTimePreset && !form.timePreset) {
    errors.timePreset = 'Event time is required.';
  }

  if (
    ((requiresTimePreset && form.timePreset === 'other') || requiresDirectTime)
    && !form.startTime
  ) {
    errors.startTime = 'Start time is required.';
  }

  if (
    ((requiresTimePreset && form.timePreset === 'other') || requiresDirectTime)
    && !form.endTime
  ) {
    errors.endTime = 'End time is required.';
  }

  if (
    (((requiresTimePreset && form.timePreset === 'other') || requiresDirectTime)
      && form.startTime
      && form.endTime
      && isInvalidTimeRange(form.startTime, form.endTime))
  ) {
    errors.endTime = 'End time must be after the start time.';
  }

  if (requiresLocation && !form.locationPreset) {
    errors.locationPreset = 'Location is required.';
  }

  if (requiresLocation && !form.location.trim()) {
    errors.location = 'Location is required.';
  }

  if (!isBusinessListing && !form.title.trim()) {
    errors.title = 'Event title is required.';
  }

  // A business listing is a directory entry - the contact details are the
  // payload, and plenty of members have nothing to write beyond them. Every
  // other type still needs a description to be worth publishing.
  if (!isBusinessListing && !form.description.trim()) {
    errors.description = 'Event description is required.';
  }

  if (isBusinessListing) {
    if (!form.ownerName.trim()) {
      errors.ownerName = 'Owner name is required.';
    }

    if (!form.businessName.trim()) {
      errors.businessName = 'Business name is required.';
    }

    // Specialty and website are optional; not every member has one.
    if (form.website.trim() && !isPlausibleWebsite(form.website)) {
      errors.website = 'Enter a website like villagequilters.com';
    }

    if (!form.contactEmail.trim()) {
      errors.contactEmail = 'Email is required.';
    }

    if (!form.contactPhone.trim()) {
      errors.contactPhone = 'Phone is required.';
    }

    if (!form.address.trim()) {
      errors.address = 'Address is required.';
    }
  }

  if (isForSale) {
    if (Number(form.askingPrice) < 0 || form.askingPrice === '') {
      errors.askingPrice = 'Asking price is required.';
    }

    if (!form.contactName.trim()) {
      errors.contactName = 'Contact name is required.';
    }

    if (!form.contactPhone.trim()) {
      errors.contactPhone = 'Contact phone is required.';
    }
  }

  if (form.documentUrl && !form.documentTitle.trim()) {
    errors.documentTitle = 'PDF display title is required.';
  }

  if (form.supplyListUrl && !form.supplyListTitle.trim()) {
    errors.supplyListTitle = 'Document display title is required.';
  }

  if (requiresFees && form.isPaid === null) {
    errors.isPaid = 'Select whether this event has a fee.';
  }

  // A paid event (Online or Cash/Check Only) with a $0 cost is what Free is
  // for - letting it through here is how an event ends up charging nothing
  // while still creating payment seat holds and Square config for the
  // registrant to see, and how a mismatched-price hold can end up orphaned
  // (see the seat-hold reservation matching, which is keyed on this amount).
  if (requiresFees && form.isPaid === true && !(Number(form.cost) > 0)) {
    errors.cost = 'Enter a cost greater than $0, or choose Free instead.';
  }

  if (form.eventType === 'Membership') {
    if (!(Number(form.membershipEarlyFee) > 0) || !(Number(form.membershipRegularFee) > 0)) {
      errors.membershipEarlyFee = 'Both membership rates must be greater than $0. Set them in Configuration > Payment Settings.';
    }

    // Identical starts leave the year with one arc and no way to read which
    // rate a day falls under; getMembershipRateName charges the regular rate
    // rather than guess, which is not something to save on purpose.
    if (form.membershipEarlyStart === form.membershipRegularStart) {
      errors.membershipEarlyStart = 'The two rates cannot start on the same day. Change one in Configuration > Payment Settings.';
    }

    // A four-digit year, because this is what the member is told they bought.
    // Bounded rather than free: a typo here sells the wrong year quietly.
    const membershipYear = Number(form.membershipYear);

    if (!Number.isInteger(membershipYear) || membershipYear < 2000 || membershipYear > 2100) {
      errors.membershipYear = 'Enter the four-digit year this membership covers.';
    }
  }

  if (requiresCapacity && !form.capacityUnlimited && !Number.isInteger(Number(form.capacity))) {
    errors.capacity = 'Maximum capacity must be a whole number.';
  } else if (requiresCapacity && !form.capacityUnlimited && Number(form.capacity) < 1) {
    // Capacity 0 waitlists every registrant while listings still advertise
    // open seats, so require a real seat count or the unlimited option.
    errors.capacity = 'Maximum capacity must be at least 1, or select unlimited capacity.';
  }

  if (!form.listingMode) {
    errors.listingMode = 'Select when to list this event.';
  }

  if (form.listingMode === 'future') {
    if (!form.visibleFrom) {
      errors.visibleFrom = 'Post listing date/time is required.';
    }

    if (!isForSale && !form.visibleUntil) {
      errors.visibleUntil = 'Remove listing date/time is required.';
    }
  }

  if (isChallenge && !form.visibleUntil) {
    errors.visibleUntil = 'Remove listing date is required.';
  }

  if (requiresRegistration && !form.registrationMode) {
    errors.registrationMode = 'Select when to enable registration.';
  }

  if (requiresRegistration && ['future', 'now'].includes(form.registrationMode)) {
    if (!form.registrationOpenAt) {
      errors.registrationOpenAt = 'Registration start date is required.';
    }

    if (!form.registrationCloseAt) {
      errors.registrationCloseAt = 'Registration end date is required.';
    }

    // Without this an inverted range saves cleanly and members are shown
    // "Opens 07/19/2026 - Closes 07/13/2026", a window that never opens.
    if (
      form.registrationOpenAt
      && form.registrationCloseAt
      && isRegistrationWindowInverted(form)
    ) {
      errors.registrationCloseAt = 'Registration must end after it starts.';
    }

    // Registration has to sit inside the window the listing exists in, because
    // visibility gates registration: dates outside it produce a stretch where
    // the window reads open and every attempt is refused. Ending earlier than
    // the listing is removed is fine and common, so only the two ways out of
    // the window are rejected.
    getRegistrationListingConflicts(form).forEach((conflict) => {
      if (conflict.kind === 'opens-before-listing') {
        errors.registrationOpenAt =
          `Registration cannot open before the listing appears on ${formatDateOnly(form.visibleFrom)}.`;
      }

      if (conflict.kind === 'closes-after-listing') {
        errors.registrationCloseAt =
          `Registration cannot still be open after the listing is removed on ${formatDateOnly(form.visibleUntil)}.`;
      }
    });
  }

  return errors;
}

// Registration cannot open before the listing appears, so the open date
// follows the listing date whenever it would otherwise be earlier. This is
// what makes "List in the future + Register now" mean "registration opens when
// it is listed", which is what an admin picking those two actually wants -
// instead of today's timestamp, which the save would then reject.
//
// Only applied where one of the two fields changes. A date the admin types in
// by hand afterwards is left alone and met by the validation, so a deliberate
// choice is refused rather than silently rewritten.
// "Now" on either axis means this moment, so it writes the moment down rather
// than leaving the field to whatever it held. Without this, switching List On
// Website from In The Future back to Now kept the old future date - the Post
// Listing input is not rendered for Now, so nothing cleared it, and the event
// saved as "listed now" stayed invisible until that date arrived. The same
// stale value then held the registration-open date hostage through the
// alignment below.
export function stampNowDates(form, { defaultCloseAt = '' } = {}) {
  // The guild's clock, not the admin's laptop's. These fields are read back
  // through parseGuildDateTime, so a browser in another zone used to stamp a
  // date the rest of the system disagreed with - see
  // getGuildDateTimeLocalValue in shared/registrationWindow.js.
  const now = getGuildDateTimeLocalValue();
  const next = { ...form };

  if (next.listingMode === 'now') {
    next.visibleFrom = now;

    // Only fills a blank. Switching In The Future -> Now keeps a Remove
    // Listing date the admin typed under the other mode, the same way the
    // registration dates are left alone once they hold a deliberate value.
    if (!next.visibleUntil) {
      next.visibleUntil = getListingEndDefault(next);
    }
  }

  if (next.registrationMode === 'now') {
    next.registrationOpenAt = now;
  }

  return alignRegistrationOpenAt(
    alignRegistrationCloseToListingEnd(next, defaultCloseAt)
  );
}

// 9 a.m. on the day of the event, which is where nearly every guild listing
// should come down: members sign up right up to the day, and a listing left
// up afterwards advertises something that has already happened. Only a
// default - the Remove Listing field is on screen for Now as well as for In
// The Future, so an admin who wants a different day types one.
//
// Returns '' for the types that have no event date to count back from
// (Challenges and Membership collect none) and for the two listing types,
// which carry their own expiry: For Sale is six months from the posting date
// and a Business Listing is open-ended.
export function getListingEndDefault(form) {
  if (
    !form?.date
    || form.eventType === 'Challenges'
    || form.eventType === 'Membership'
    || isListingEventType(form.eventType)
  ) {
    return '';
  }

  return `${form.date}T${LISTING_END_DEFAULT_TIME}`;
}

// Registration is gated by the listing window as well as by its own dates -
// isEventVisible() refuses a registration once visibleUntil has passed, on the
// server as well as in the browser - so validateEventForm refuses a close date
// later than the listing end. The two defaults have to agree or the form
// refuses its own suggestion: a full-day class's close date defaults to its
// 9:30 start, which is after the 9 a.m. listing end above.
//
// Only ever pulls the close date EARLIER, and only while it still holds the
// default it was given. A close date the admin typed is left to the
// validation, which is the existing rule: a deliberate choice is refused
// rather than silently rewritten.
function alignRegistrationCloseToListingEnd(form, previousDefaultCloseAt) {
  if (
    !['future', 'now'].includes(form.registrationMode)
    || !form.visibleUntil
    || !form.registrationCloseAt
    || form.registrationCloseAt <= form.visibleUntil
  ) {
    return form;
  }

  const isAtDefault = form.registrationCloseAt === previousDefaultCloseAt;

  return isAtDefault ? { ...form, registrationCloseAt: form.visibleUntil } : form;
}

function alignRegistrationOpenAt(form) {
  if (!['future', 'now'].includes(form.registrationMode) || !form.visibleFrom) {
    return form;
  }

  // Both are 'YYYY-MM-DDTHH:mm', so a string compare is a date compare.
  if (!form.registrationOpenAt || form.registrationOpenAt < form.visibleFrom) {
    return { ...form, registrationOpenAt: form.visibleFrom };
  }

  return form;
}

function validateDraftEventForm(form) {
  const errors = {};

  if (!form.eventType) {
    errors.eventType = 'Event type is required for a draft.';
  }

  if (form.eventType === 'Business Listing' && !form.businessName.trim()) {
    errors.businessName = 'Business name is required for a draft.';
  } else if (!form.title.trim()) {
    errors.title = 'Event title is required for a draft.';
  }

  return errors;
}

// The schedule read back as the two windows it means, so an admin sees
// "Jul 1 - Sep 30: $25.00" rather than four values they have to combine in
// their head.
export function describeDuesSchedule(schedule) {
  const normalized = normalizeMembershipFeeSchedule(schedule);
  const early = `${formatMonthDay(normalized.earlyStart)} - ${formatMonthDay(getDayBefore(normalized.regularStart))}`;
  const regular = `${formatMonthDay(normalized.regularStart)} - ${formatMonthDay(getDayBefore(normalized.earlyStart))}`;

  return `${early}: $${normalized.earlyFee.toFixed(2)}. ${regular}: $${normalized.regularFee.toFixed(2)}.`;
}

export function buildEventPayload(form, showSupplyListUpload, asDraft) {
  const isBusinessListing = form.eventType === 'Business Listing';
  const isForSale = form.eventType === 'For Sale';
  const isChallenge = form.eventType === 'Challenges';
  const isRetreat = form.eventType === 'Retreat';
  const isLecture = form.eventType === 'Lecture';
  const isMembership = form.eventType === 'Membership';
  const isListingOnly = isBusinessListing || isForSale;
  const hasSchedule = !isListingOnly;
  const hasTime = hasSchedule && !isChallenge && !isMembership;
  const hasCapacity = hasSchedule && !isLecture && !isChallenge && !isMembership;
  const hasFees = hasSchedule && !isLecture && !isChallenge && !isMembership;
  const membershipFeeSchedule = normalizeMembershipFeeSchedule({
    earlyFee: form.membershipEarlyFee,
    earlyStart: form.membershipEarlyStart,
    regularFee: form.membershipRegularFee,
    regularStart: form.membershipRegularStart
  });
  const hasRegistration = !isListingOnly && !isLecture && form.registrationMode !== 'none';
  const hasRegistrationWindow = hasRegistration && ['future', 'now'].includes(form.registrationMode);
  const title = isBusinessListing ? form.businessName : form.title;
  const visibleFrom = form.visibleFrom;
  const visibleUntil = isForSale
    ? getDefaultForSaleExpiration(visibleFrom)
    : isChallenge
      ? toMidnightDateTimeValue(getDateInputValue(form.visibleUntil))
      : form.visibleUntil;

  return {
    additionalNotes: form.additionalNotes.trim(),
    allowCashCheckPayment: hasFees && form.isPaid === true
      ? Boolean(form.allowCashCheckPayment) || Boolean(form.cashCheckOnly)
      : false,
    // Forced for Membership rather than read from the form: the field is not
    // on screen for it, and a stored false would make the signup unusable by
    // exactly the people it exists for.
    allowNonMemberRegistration: isMembership
      || (!isListingOnly && Boolean(form.allowNonMemberRegistration)),
    address: toTitleCase(form.address.trim()),
    askingPrice: isForSale ? Number(form.askingPrice || 0) : 0,
    businessName: toTitleCase(form.businessName.trim()),
    capacity: !hasCapacity || form.capacityUnlimited ? 0 : Number(form.capacity || 0),
    capacityUnlimited: hasCapacity ? Boolean(form.capacityUnlimited) : true,
    cashCheckOnly: hasFees && form.isPaid === true ? Boolean(form.cashCheckOnly) : false,
    // Only meaningful for a Cash/Check Only event: nothing else can assume a
    // payment it never asked for. Stored false everywhere else so the server
    // never has to ask what kind of event it is before trusting the flag.
    assumePaidAtEvent: hasFees && form.isPaid === true && Boolean(form.cashCheckOnly)
      ? Boolean(form.assumePaidAtEvent)
      : false,
    contactEmail: form.contactEmail.trim(),
    contactName: toTitleCase(form.contactName.trim()),
    contactPhone: form.contactPhone.trim(),
    // Membership prices itself from the schedule, so `cost` is the regular
    // rate rather than the price of the day. It is a fallback, not the answer:
    // every surface that shows or charges a membership price goes through
    // getEventCostOn(). Storing the HIGHER of the two means a reader that
    // somehow misses the helper quotes too much rather than too little, which
    // is the error that gets reported instead of the one that loses money.
    cost: isMembership
      ? membershipFeeSchedule.regularFee
      : form.isPaid && hasFees ? Number(form.cost || 0) : 0,
    // Written as '' rather than omitted: the public feed orders by date, and
    // Firestore drops documents missing the ordered field entirely.
    date: hasSchedule && !isChallenge && !isMembership ? form.date : '',
    endDate: hasSchedule && isRetreat ? form.endDate : '',
    description: form.description.trim(),
    documentFileName: isChallenge ? form.documentFileName.trim() : '',
    documentTitle: isChallenge ? form.documentTitle.trim() : '',
    documentUrl: isChallenge ? form.documentUrl.trim() : '',
    endTime: isChallenge || isMembership ? '00:00' : hasTime ? form.endTime : '',
    eventType: form.eventType,
    // Go-live transition, remove with the field in EventForm.
    externalRegistrationUrl: isListingOnly ? '' : String(form.externalRegistrationUrl || '').trim(),
    imageUrls: form.imageUrls.map((url) => url.trim()).filter(Boolean).slice(0, MAX_EVENT_IMAGES),
    isPaid: isMembership ? true : form.isPaid === true && hasFees,
    membershipFeeSchedule: isMembership ? membershipFeeSchedule : null,
    membershipYear: isMembership ? Number(form.membershipYear) : 0,
    listingMode: form.listingMode,
    location: hasSchedule && !isMembership ? toTitleCase(form.location.trim()) : '',
    locationPreset: hasSchedule && !isMembership ? form.locationPreset : '',
    ownerName: toTitleCase(form.ownerName.trim()),
    presenter: hasSchedule && !isRetreat && !isChallenge && !isMembership ? toTitleCase(form.presenter.trim()) : '',
    registrationCloseAt: hasRegistrationWindow ? form.registrationCloseAt : '',
    registrationMode: isListingOnly || isLecture ? 'none' : form.registrationMode,
    registrationOpen: hasRegistration && form.registrationMode === 'now',
    registrationOpenAt: hasRegistrationWindow ? form.registrationOpenAt : '',
    // Membership keeps the per-event service fee the Payment Settings default
    // supplies, the same as any other online-paid event.
    serviceFee: isMembership
      ? Number(form.serviceFee || 0)
      : form.isPaid && hasFees && !form.cashCheckOnly ? Number(form.serviceFee || 0) : 0,
    specialty: toTitleCase(form.specialty.trim()),
    // Only meaningful where seats can run out. An unlimited event never fills,
    // so the flag is stored true rather than whatever the hidden box held.
    waitlistEnabled: hasCapacity && !form.capacityUnlimited
      ? Boolean(form.waitlistEnabled)
      : true,
    // Both halves are stored. businessTypeDefaults is admin-read-only, so the
    // public listing page and the GoDaddy feed have no way to resolve a value
    // into a label - they read businessTypeLabel directly. The consequence is
    // snapshot semantics: renaming a type in Configuration does not relabel
    // listings already saved under the old name.
    businessType: isBusinessListing ? form.businessType.trim() : '',
    businessTypeLabel: isBusinessListing ? (form.businessTypeLabel || '').trim() : '',
    // Stored as typed; normalizeWebsiteUrl adds the scheme where it is linked.
    website: isBusinessListing ? form.website.trim() : '',
    startTime: isChallenge || isMembership ? '00:00' : hasTime ? form.startTime : '',
    status: asDraft ? 'Draft' : 'Published',
    supplyListFileName: showSupplyListUpload ? form.supplyListFileName.trim() : '',
    supplyListTitle: showSupplyListUpload ? form.supplyListTitle.trim() : '',
    supplyListUrl: showSupplyListUpload ? form.supplyListUrl.trim() : '',
    timePreset: isChallenge || isMembership ? 'other' : hasTime ? (isRetreat ? 'other' : form.timePreset) : '',
    title: toTitleCase(title.trim()),
    type: form.eventType,
    visibleFrom,
    visibleUntil
  };
}

// Every event type can carry a PDF except the two listing types, which nobody
// registers for and which have no supplies to list. Expressed as "not a
// listing" rather than an allow-list of types on purpose: the allow-list
// version silently omitted each type as it was added - Other had to be added
// to it after the fact, and Challenges only ever got an upload through a
// separate `|| isChallenge` escape hatch at each call site.
// Deliberately loose: this only catches a value that could never be a web
// address, so a typed host, a full URL, or a path all pass. Rejecting valid
// but unusual addresses would be worse than letting one through - the link
// is visible on the card either way.
export function isPlausibleWebsite(value) {
  const withoutScheme = String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '');

  return /^[^\s./]+(\.[^\s./]+)+(\/\S*)?$/.test(withoutScheme);
}

export function supportsSupplyList(eventType) {
  return Boolean(eventType) && !isListingEventType(eventType);
}

// When the event itself begins, as a datetime-local string. Used as the
// default registration close time: registration runs up to the start of the
// thing being registered for.
//
// A type that collects no start time (or has not been given one yet) falls
// back to the same 9 a.m. the listing comes down at, so "registration ends on
// the day of the event" holds for every type with a date rather than only the
// ones with a time preset.
function getEventStartDateTime(event) {
  if (!event?.date) {
    return '';
  }

  return `${event.date}T${event.startTime || LISTING_END_DEFAULT_TIME}`;
}

function getEventTypeCardTitle(eventType) {
  if (eventType?.startsWith('Class') || eventType === 'Workshop') {
    return 'Class/Workshop Details';
  }

  if (eventType === 'Challenges') {
    return 'Challenge Details';
  }

  if (eventType === 'Retreat') {
    return 'Retreat Details';
  }

  if (eventType === 'Lecture') {
    return 'Lecture Details';
  }

  if (eventType === 'Business Listing') {
    return 'Business Listing Details';
  }

  if (eventType === 'For Sale') {
    return 'For Sale Listing Details';
  }

  return 'General Event/Activity Details';
}

function mergeOptionLists(configuredOptions, fallbackOptions) {
  const options = configuredOptions.length ? configuredOptions : [];
  const configuredValues = new Set(options.map((option) => option.value));

  return [
    ...options,
    ...fallbackOptions.filter((option) => !configuredValues.has(option.value))
  ];
}

function getLocationOptionDisplay(location) {
  if (!location) {
    return '';
  }

  return [location.label, location.address].filter(Boolean).join(' - ');
}

function getLocationSelectionValue(location) {
  return getLocationOptionDisplay(location);
}

function getDefaultLocationForEventType(eventType, locations) {
  if (!eventType || !locations.length) {
    return null;
  }

  return locations.find((location) =>
    Array.isArray(location.defaultEventTypes)
    && location.defaultEventTypes.includes(eventType)
  ) || locations[0];
}

function getTimeOptionDisplay(option) {
  if (!option) {
    return '';
  }

  const timeRange = option.startTime && option.endTime
    ? formatTimeRange(option.startTime, option.endTime)
    : '';

  return timeRange ? `${option.label} (${timeRange})` : option.label;
}

export function getInitialForm(editingEvent, initialEventType = '') {
  if (!editingEvent) {
    const eventType = initialEventType || DEFAULT_EVENT_FORM.eventType;

    return {
      ...DEFAULT_EVENT_FORM,
      eventType,
      imageUrls: [...DEFAULT_EVENT_FORM.imageUrls],
      // The Membership module opens this card with the type already chosen,
      // so the type-change handler never runs and the year would arrive
      // blank - validation would then refuse the save on a field the admin
      // had no default for.
      membershipYear: eventType === 'Membership'
        ? String(getPaidMembershipYear(Date.now()))
        : DEFAULT_EVENT_FORM.membershipYear
    };
  }

  const form = {
    ...DEFAULT_EVENT_FORM,
    ...editingEvent,
    capacity: String(editingEvent.capacity ?? 0),
    capacityUnlimited: Boolean(editingEvent.capacityUnlimited),
    cost: String(editingEvent.cost ?? 0),
    contactPhone: formatPhoneNumber(editingEvent.contactPhone || ''),
    imageUrls: Array.from({ length: MAX_EVENT_IMAGES }, (_, index) => editingEvent.imageUrls?.[index] || ''),
    // A Membership event saved before the year was collected carries none, so
    // it opens with the year today's dues would buy rather than with a blank
    // the new validation refuses to save. Same treatment as the listing end
    // date below: fill the suggestion in, where the admin can accept it or
    // type over it.
    membershipYear: editingEvent.membershipYear
      ? String(editingEvent.membershipYear)
      : (editingEvent.eventType === 'Membership' ? String(getPaidMembershipYear(Date.now())) : ''),
    serviceFee: String(editingEvent.serviceFee ?? '1.00')
  };

  // Seed the two end dates an older event can be missing entirely.
  //
  // Until Remove Listing was rendered for "list now" it was neither shown nor
  // required in that mode, so every event saved that way carries no
  // visibleUntil at all. The defaults applied when the admin PICKS Now, and
  // an event already set to Now is never picked again - so opening one showed
  // a blank box that nothing would ever fill, which is what "it doesn't
  // default" turned out to mean. Filling it here puts the suggestion on
  // screen, where the admin can accept it by saving or type over it.
  //
  // Only ever fills a blank; a date already on the event is left alone.
  if (form.listingMode === 'now' && !form.visibleUntil) {
    form.visibleUntil = getListingEndDefault(form);
  }

  if (['future', 'now'].includes(form.registrationMode) && !form.registrationCloseAt) {
    form.registrationCloseAt = getEventStartDateTime(form);
  }

  return form;
}

function formatServiceFeeDefault(value) {
  const numericValue = Number(value);

  if (!Number.isFinite(numericValue) || numericValue < 0) {
    return '1.00';
  }

  return numericValue.toFixed(2);
}

function toTitleCase(value) {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b([a-z])/g, (letter) => letter.toUpperCase())
    .replace(/\bTn\b/g, 'TN')
    .replace(/\bP\.m\./g, 'P.M.')
    .replace(/\bA\.m\./g, 'A.M.');
}

function getFileNameFromUrl(fileUrl) {
  try {
    const decodedPath = decodeURIComponent(new URL(fileUrl).pathname);
    return decodedPath.split('/').pop() || 'Uploaded PDF';
  } catch {
    return 'Uploaded PDF';
  }
}

function getDefaultForSaleExpiration(visibleFrom) {
  const startDate = visibleFrom ? new Date(visibleFrom) : new Date();

  if (Number.isNaN(startDate.getTime())) {
    return '';
  }

  startDate.setMonth(startDate.getMonth() + 6);

  return toDateTimeLocalValue(startDate);
}

function toDateTimeLocalValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');

  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function getDateInputValue(value) {
  return String(value || '').split('T')[0];
}

function toMidnightDateTimeValue(dateValue) {
  return dateValue ? `${dateValue}T00:00` : '';
}

export default EventForm;
