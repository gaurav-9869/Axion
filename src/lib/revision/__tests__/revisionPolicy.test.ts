import assert from 'node:assert/strict';
import {
  DEFAULT_POLICY,
  DEFAULT_STAGES,
  LEGACY_DEFAULT_STAGES,
  POLICY_SCHEMA_VERSION,
  SpacedRepetitionPolicy,
  computeDynamicNextReview,
  normalizePolicy,
  validateStagesDraft
} from '../policy';
import { buildTopicHistories, calculateAdaptiveInterval } from '../revisionEngine';
import type { LogItem } from '../../../types';

function makePolicy(overrides: Partial<SpacedRepetitionPolicy> = {}) {
  return normalizePolicy({
    ...DEFAULT_POLICY,
    ...overrides
  });
}

function makeLog(partial: Partial<LogItem> & { id: string; dateKey: string }): LogItem {
  return {
    id: partial.id,
    dateKey: partial.dateKey,
    timestamp: partial.timestamp ?? new Date(`${partial.dateKey}T10:00:00Z`).getTime(),
    subject: partial.subject ?? 'phys',
    topic: partial.topic ?? 'Rotational Dynamics',
    chapter: partial.chapter ?? 'Mechanics',
    sessionType: partial.sessionType ?? 'Revise',
    activeMins: partial.activeMins ?? 35,
    distractionMins: 0,
    recoveryMins: 0,
    retentionScore: partial.retentionScore ?? 8,
    majorConceptualError: partial.majorConceptualError,
    isMissed: partial.isMissed,
    notes: ''
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
}

// 0. Default stage ladder & legacy migration
test('Default stage ladder matches 15-stage configuration and migrates legacy untouched defaults safely', () => {
  assert.deepEqual(DEFAULT_STAGES, [1, 3, 7, 14, 21, 30, 42, 56, 75, 100, 130, 165, 205, 250, 300]);

  const migratedDefault = normalizePolicy({
    stages: [...LEGACY_DEFAULT_STAGES],
    advanceRetentionThreshold: 7.5,
    fragileRetentionThreshold: 3.5,
    preExamCompressionDays: 60
  });
  assert.equal(migratedDefault.policyVersion, POLICY_SCHEMA_VERSION);
  assert.deepEqual(migratedDefault.stages, DEFAULT_STAGES);
  assert.equal(migratedDefault.advanceRetentionThreshold, 8);
  assert.equal(migratedDefault.fragileRetentionThreshold, 4);
  assert.equal(migratedDefault.preExamCompressionDays, 90);

  // Custom user ladder must be preserved, even with 2 stages
  const preservedCustom = normalizePolicy({
    stages: [2, 10]
  });
  assert.deepEqual(preservedCustom.stages, [2, 10]);
});

// 1. Adding stages
test('Adding stages freely without automatic unwanted insertions', () => {
  const drafts = [...DEFAULT_STAGES.map(String), '360'];
  const result = validateStagesDraft(drafts);
  assert.equal(result.valid, true);
  assert.equal(result.stages.length, 16);
  assert.equal(result.stages[15], 360);
});

// 2. Deleting stages (including below old 3-stage limit)
test('Deleting stages freely down to 2 or 1 stages without snapping back to defaults', () => {
  const twoStageDraft = ['3', '14'];
  const res2 = validateStagesDraft(twoStageDraft);
  assert.equal(res2.valid, true);
  assert.deepEqual(res2.stages, [3, 14]);
  assert.deepEqual(normalizePolicy({ stages: res2.stages }).stages, [3, 14]);

  const oneStageDraft = ['5'];
  const res1 = validateStagesDraft(oneStageDraft);
  assert.equal(res1.valid, true);
  assert.deepEqual(res1.stages, [5]);
  assert.deepEqual(normalizePolicy({ stages: res1.stages }).stages, [5]);

  const emptyDraft = validateStagesDraft([]);
  assert.equal(emptyDraft.valid, false);
});

// 3. Editing individual stage intervals & 4. Temporarily clearing an input while editing
test('Temporarily clearing an input is detected on save without mutating neighbors', () => {
  const draftsWithBlank = ['1', '', '7', '14'];
  const invalidOnBlank = validateStagesDraft(draftsWithBlank);
  assert.equal(invalidOnBlank.valid, false);
  assert.equal(invalidOnBlank.stageErrors[1], 'Required');

  // Completing edit on stage 2 produces exact expected stage array
  const fixedDrafts = ['1', '4', '7', '14'];
  const validFixed = validateStagesDraft(fixedDrafts);
  assert.equal(validFixed.valid, true);
  assert.deepEqual(validFixed.stages, [1, 4, 7, 14]);
});

// 5. Rejecting invalid stage configurations (zero, negative, non-numeric, duplicate, non-increasing)
test('Rejecting invalid stage configurations on save', () => {
  assert.equal(validateStagesDraft(['0', '3', '7']).valid, false);
  assert.equal(validateStagesDraft(['-2', '3', '7']).valid, false);
  assert.equal(validateStagesDraft(['1', 'abc', '7']).valid, false);
  assert.equal(validateStagesDraft(['1', '7', '7']).valid, false);
  assert.equal(validateStagesDraft(['1', '10', '7']).valid, false);
  assert.equal(validateStagesDraft(['1.5', '7']).valid, false);
  assert.equal(validateStagesDraft(['1', '800']).valid, false);
});

// 6. Advancing stages with scores 8 and 9-10 (plus High Bonus removed & final stage clamping)
test('Advancing stages with scores 8 (+1) and 9-10 (+2) with no High Bonus multiplier and clamped max stage', () => {
  const policy = makePolicy({ targetExamDate: '2030-05-01' });

  // Score 9-10 from S1 (idx 0) -> S3 (idx 2, 7 days exact, NOT multiplied by 1.35)
  const mastery = computeDynamicNextReview(0, 9, policy, '2027-01-01');
  assert.equal(mastery.nextStageIndex, 2);
  assert.equal(mastery.nextIntervalDays, 7);

  // Score 10 from S2 (idx 1) -> S4 (idx 3, 14 days exact)
  const mastery2 = computeDynamicNextReview(1, 10, policy, '2027-01-01');
  assert.equal(mastery2.nextStageIndex, 3);
  assert.equal(mastery2.nextIntervalDays, 14);

  // Score 8 from S3 (idx 2) -> S4 (idx 3, 14 days)
  const advance = computeDynamicNextReview(2, 8, policy, '2027-01-01');
  assert.equal(advance.nextStageIndex, 3);
  assert.equal(advance.nextIntervalDays, 14);

  // Score 6-7 holds current stage
  const hold = computeDynamicNextReview(3, 7, policy, '2027-01-01');
  assert.equal(hold.nextStageIndex, 3);
  assert.equal(hold.nextIntervalDays, 14);

  // Advancing +2 from penultimate or final stage clamps safely within stages.length - 1
  const lastIdx = policy.stages.length - 1;
  const atFinal = computeDynamicNextReview(lastIdx, 10, policy, '2027-01-01');
  assert.equal(atFinal.nextStageIndex, lastIdx);
  assert.equal(atFinal.nextIntervalDays, policy.stages[lastIdx]);
});

// 7. Dropping stages and resetting on low scores (4-5 drop 1, 1-3 reset to S1)
test('Dropping by 1 on scores 4-5 and resetting to S1 on scores 1-3', () => {
  const policy = makePolicy({ targetExamDate: '2030-05-01' });

  const dropAt5 = computeDynamicNextReview(4, 5, policy, '2027-01-01');
  assert.equal(dropAt5.nextStageIndex, 3);
  assert.equal(dropAt5.nextIntervalDays, policy.stages[3]);

  const dropAt4 = computeDynamicNextReview(4, 4, policy, '2027-01-01');
  assert.equal(dropAt4.nextStageIndex, 3);
  assert.equal(dropAt4.nextIntervalDays, policy.stages[3]);

  const resetAt3 = computeDynamicNextReview(5, 3, policy, '2027-01-01');
  assert.equal(resetAt3.nextStageIndex, 0);
  assert.equal(resetAt3.nextIntervalDays, policy.stages[0]);

  const resetAt1 = computeDynamicNextReview(8, 1, policy, '2027-01-01');
  assert.equal(resetAt1.nextStageIndex, 0);
  assert.equal(resetAt1.nextIntervalDays, policy.stages[0]);

  // Dropping from S1 stays cleanly at S1 (index 0)
  const dropAtZero = computeDynamicNextReview(0, 4, policy, '2027-01-01');
  assert.equal(dropAtZero.nextStageIndex, 0);
});

// 8. Major conceptual error behavior (blocks mastery skip, holds stage instead of resetting to S1, requires corrective review & verification)
test('Major conceptual error prevents mastery jump without S1 reset and requires corrective verification', () => {
  const policy = makePolicy({ targetExamDate: '2030-05-01' });

  // Build up to Stage 5 (index 4 = 21d) via Study + Revise(10) + Revise(10)
  const baseLogs: LogItem[] = [
    makeLog({ id: 'l1', dateKey: '2027-01-01', sessionType: 'Study', retentionScore: 8 }), // S1 (0)
    makeLog({ id: 'l2', dateKey: '2027-01-02', sessionType: 'Revise', retentionScore: 10 }), // S3 (2)
    makeLog({ id: 'l3', dateKey: '2027-01-09', sessionType: 'Revise', retentionScore: 10 }) // S5 (4)
  ];

  // Next Revise discovers major conceptual error even with score 9
  const withErrorLogs: LogItem[] = [
    ...baseLogs,
    makeLog({
      id: 'l4',
      dateKey: '2027-01-30',
      sessionType: 'Revise',
      retentionScore: 9,
      majorConceptualError: true
    })
  ];

  const histories1 = buildTopicHistories(withErrorLogs, policy);
  const summary1 = Array.from(histories1.values())[0];
  const res1 = calculateAdaptiveInterval(summary1, undefined, policy);
  assert.equal(res1.stageIndex, 4, 'Should NOT reset to S1 and should NOT mastery-advance');
  assert.equal(res1.hasPendingErrorCorrection, true);
  assert.ok(res1.intervalDays <= 3, 'Should schedule prompt corrective review');

  // Corrective verification review with score 9 clears pending error & verifies (capped at +1, no +2 mastery jump on verification itself)
  const verifiedLogs: LogItem[] = [
    ...withErrorLogs,
    makeLog({
      id: 'l5',
      dateKey: '2027-02-02',
      sessionType: 'Revise',
      retentionScore: 9,
      majorConceptualError: false
    })
  ];
  const histories2 = buildTopicHistories(verifiedLogs, policy);
  const summary2 = Array.from(histories2.values())[0];
  const res2 = calculateAdaptiveInterval(summary2, undefined, policy);
  assert.equal(res2.hasPendingErrorCorrection, false);
  assert.equal(res2.stageIndex, 5, 'Verification allows max +1 advance, not +2 mastery skip');

  // Subsequent mastery review now resumes +2 skip cleanly (5 -> 7)
  const postVerificationMastery: LogItem[] = [
    ...verifiedLogs,
    makeLog({
      id: 'l6',
      dateKey: '2027-03-04',
      sessionType: 'Revise',
      retentionScore: 10,
      majorConceptualError: false
    })
  ];
  const histories3 = buildTopicHistories(postVerificationMastery, policy);
  const summary3 = Array.from(histories3.values())[0];
  const res3 = calculateAdaptiveInterval(summary3, undefined, policy);
  assert.equal(res3.stageIndex, 7);
});

// 9. Final-stretch boundary crossing (normal outside, <=14d gap crossing/entering final stretch, <=14d inside)
test('Final-stretch boundary crossing keeps normal outside and enforces <=14d gap on boundary/inside', () => {
  const policy = makePolicy({
    targetExamDate: '2027-05-01',
    preExamCompressionDays: 90,
    preExamMaxInterval: 14
  });

  // 200 days before exam, stage interval 30d lands well outside final stretch -> keeps 30d
  const farOutside = computeDynamicNextReview(3, 9, policy, '2026-10-13'); // idx 3 + 2 = idx 5 (30d), 200d to exam
  assert.equal(farOutside.nextIntervalDays, 30);
  assert.equal(farOutside.isCompressed, false);

  // 95 days before exam (5 days outside final stretch), stage interval 30d crosses into final stretch
  // Cap guarantees gap does not exceed 14d crossing into final stretch
  const ref95 = '2027-01-26'; // 95 days before 2027-05-01
  const boundaryCross = computeDynamicNextReview(3, 9, policy, ref95);
  assert.ok(boundaryCross.nextIntervalDays <= 14, `Expected <= 14d gap, got ${boundaryCross.nextIntervalDays}`);
  assert.equal(boundaryCross.isCompressed, true);

  // 120 days before exam (30 days outside final stretch), stage interval 75d (idx 8) caps at entry to final stretch (30d)
  const ref120 = '2027-01-01'; // 120 days before 2027-05-01
  const entryAligned = computeDynamicNextReview(6, 9, policy, ref120); // idx 6 + 2 = idx 8 (75d)
  assert.equal(entryAligned.nextIntervalDays, 30);
  assert.equal(entryAligned.isCompressed, true);

  // Inside final stretch (60 days before exam), stage interval 30d caps to 14d
  const inside = computeDynamicNextReview(3, 9, policy, '2027-03-02');
  assert.equal(inside.nextIntervalDays, 14);
  assert.equal(inside.isCompressed, true);
});

// 10. Preventing scheduling beyond the target exam date
test('Never schedules reviews beyond targetExamDate', () => {
  const policy = makePolicy({
    targetExamDate: '2027-05-01',
    preExamCompressionDays: 90,
    preExamMaxInterval: 14
  });

  // 5 days before exam with high stage interval -> never beyond 2027-05-01
  const nearExam = computeDynamicNextReview(5, 9, policy, '2027-04-26');
  assert.ok(nearExam.dueDate <= '2027-05-01', `Got ${nearExam.dueDate}`);
  assert.equal(nearExam.dueDate < '2027-05-01', true);

  // On exam day -> clamped to targetExamDate
  const onExamDay = computeDynamicNextReview(2, 8, policy, '2027-05-01');
  assert.equal(onExamDay.dueDate, '2027-05-01');

  // Past exam date -> clamped to targetExamDate (never beyond targetExamDate)
  const afterExam = computeDynamicNextReview(2, 8, policy, '2027-05-10');
  assert.equal(afterExam.dueDate, '2027-05-01');
});

console.log(`\nAll ${passed} revision policy & scheduling tests passed.`);
