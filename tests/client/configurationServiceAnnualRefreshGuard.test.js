import { describe, expect, it, vi } from 'vitest';

// configurationService.js builds Firestore refs at module scope, so firebase.js
// needs mocking even though this file only exercises a pure function.
vi.mock('../../src/lib/firebase.js', () => ({ auth: {}, db: {} }));

const { shouldRecordCsvMembershipPayment } = await import(
  '../../src/services/configurationService.js'
);

// Firestore hands timestamps back as objects with toDate(), not as Date.
const timestamp = (isoString) => ({ toDate: () => new Date(isoString) });

const activeImportedMember = (recordedAtIso) => ({
  membershipPaymentStatus: 'Imported',
  membershipPaymentUpdatedDate: timestamp(recordedAtIso),
  membershipStatus: 'Active'
});

const now = new Date('2026-07-29T19:36:00.000Z');

describe('Annual Refresh records one membership receipt per member per year', () => {
  it('skips a member who already has this year\'s imported receipt', () => {
    // The July 2026 case exactly: a second pass the same afternoon.
    const member = activeImportedMember('2026-07-29T19:17:10.939Z');

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(false);
  });

  it('still records when the last receipt was a previous year', () => {
    const member = activeImportedMember('2025-08-02T14:00:00.000Z');

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(true);
  });

  it('records for a member whose receipt year is later than the run', () => {
    // Clock skew or a backdated run must not silently suppress a receipt.
    const member = activeImportedMember('2027-01-04T10:00:00.000Z');

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(true);
  });

  it('leaves a manually recorded Paid member alone - the guard is only for its own writes', () => {
    const member = {
      membershipPaymentStatus: 'Paid',
      membershipPaymentUpdatedDate: timestamp('2026-07-01T12:00:00.000Z'),
      membershipStatus: 'Active'
    };

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(true);
  });

  it('falls open when the receipt date is missing', () => {
    const member = { membershipPaymentStatus: 'Imported', membershipStatus: 'Active' };

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(true);
  });

  it('falls open on an unresolved serverTimestamp sentinel', () => {
    const member = {
      membershipPaymentStatus: 'Imported',
      membershipPaymentUpdatedDate: { _methodName: 'serverTimestamp' },
      membershipStatus: 'Active'
    };

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(true);
  });

  it('reads an ISO string date as well as a Timestamp', () => {
    const member = {
      membershipPaymentStatus: 'Imported',
      membershipPaymentUpdatedDate: '2026-07-29T19:17:10.939Z',
      membershipStatus: 'Active'
    };

    expect(shouldRecordCsvMembershipPayment(member, 'Active', true, now)).toBe(false);
  });
});

describe('the other import paths are unchanged', () => {
  it('Add/Update Only records a member who was not already Active', () => {
    const member = { membershipStatus: 'Pending' };

    expect(shouldRecordCsvMembershipPayment(member, 'Active', false, now)).toBe(true);
  });

  it('Add/Update Only skips a member who was already Active', () => {
    const member = activeImportedMember('2026-07-29T19:17:10.939Z');

    expect(shouldRecordCsvMembershipPayment(member, 'Active', false, now)).toBe(false);
  });

  it('Add/Update Only ignores the receipt year entirely', () => {
    // Already Active from a prior year still records nothing on this path,
    // because nothing about the membership changed.
    const member = activeImportedMember('2025-08-02T14:00:00.000Z');

    expect(shouldRecordCsvMembershipPayment(member, 'Active', false, now)).toBe(false);
  });

  it('never records when the imported row is not Active', () => {
    const member = { membershipStatus: 'Pending' };

    expect(shouldRecordCsvMembershipPayment(member, 'Pending', true, now)).toBe(false);
    expect(shouldRecordCsvMembershipPayment(member, 'Pending', false, now)).toBe(false);
  });
});
