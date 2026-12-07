// Fail closed: a missing document, a missing field, or a malformed value all
// behave like the setting is on. This mirrors current production behaviour -
// membership status has always been enforced - so wiring this read in changes
// nothing unless an admin explicitly turns it off.
const DEFAULT_REQUIRE_MEMBERSHIP_CHECK = true;

export function resolveRequireMembershipCheck(settingsData) {
  const value = settingsData?.requireMembershipCheck;
  return typeof value === 'boolean' ? value : DEFAULT_REQUIRE_MEMBERSHIP_CHECK;
}

export async function getRequireMembershipCheck(db) {
  const snapshot = await db.collection('appSettings').doc('membership').get();
  return resolveRequireMembershipCheck(snapshot.exists ? snapshot.data() : null);
}

// The terms version a membership is sold under. The member-facing signup reads
// the same field from the same document and shows that version beside its
// checkbox, then sends it back on the registration.
//
// Read here so an ADMIN-attested membership records the version actually in
// force. The admin panel does not subscribe to app settings, and the old
// fallback wrote the generic string 'Membership Terms' - a dues record that
// cannot name what was agreed is not evidence of anything, which is the whole
// reason these fields exist.
export const DEFAULT_MEMBERSHIP_TERMS_VERSION = '2026-07-16';

export function resolveMembershipTermsVersion(settingsData) {
  const value = settingsData?.termsVersion;

  return typeof value === 'string' && value.trim()
    ? value.trim()
    : DEFAULT_MEMBERSHIP_TERMS_VERSION;
}

// Both settings from one document read, because createRegistration needs both
// and they live side by side.
export async function getMembershipSettings(db) {
  const snapshot = await db.collection('appSettings').doc('membership').get();
  const data = snapshot.exists ? snapshot.data() : null;

  return {
    requireMembershipCheck: resolveRequireMembershipCheck(data),
    termsVersion: resolveMembershipTermsVersion(data)
  };
}
