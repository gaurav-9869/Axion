/**
 * Pure Exam-Date-Aware Spaced Repetition Policy & Name Normalization Utilities
 * Zero circular dependencies so it can be imported safely across types, engines, and services.
 *
 * Every parameter in SpacedRepetitionPolicy is actively executed by `computeDynamicNextReview`
 * and the revision engine (`revisionEngine.ts`, `revisionService.ts`, `trackerService.ts`).
 */

export interface IntervalStep {
  cycle: number;
  label: string;
  days: number;
}

export interface SpacedRepetitionPolicy {
  policyVersion?: number;
  targetExamDate: string; // YYYY-MM-DD (default: 2028-05-01)
  stages: number[]; // Variable-length stages (1+ stages, strictly increasing positive integer days)
  masteryRetentionThreshold: number; // Score >= this triggers mastery skip (+masteryStageSkip, default: 9)
  advanceRetentionThreshold: number; // Score >= this advances 1 stage (default: 8)
  holdRetentionThreshold: number; // Score >= this holds current stage; below drops stages (default: 6)
  fragileRetentionThreshold: number; // Score >= this (and < hold) drops weakRetentionDropStages; score < this resets to lowRetentionResetStage (default: 4)
  masteryStageSkip: number; // Stages advanced on mastery recall (1 to 3, default: 2)
  weakRetentionDropStages: number; // Stages dropped on weak recall (fragile <= score < hold, default: 1)
  lowRetentionResetStage: number; // 0-indexed stage to reset to on very weak recall (< fragile, default: 0)
  preExamCompressionDays: number; // Days before exam when final-stretch window activates (default: 90)
  preExamMaxInterval: number; // Max interval days allowed inside final-stretch window / crossing boundary (default: 14)
  geminiRationale?: string; // Explanation returned by Gemini for the generated schedule
  lastGeneratedAt?: number; // Timestamp when Gemini generated this policy
  updatedAt?: number;
}

export interface IntervalSettings extends SpacedRepetitionPolicy {
  cycles: number[]; // Alias synced with `stages` for backwards compatibility
}

export const POLICY_STORAGE_KEY = 'axion_revision_policy_v3';
export const LEGACY_INTERVALS_STORAGE_KEY = 'axion_revision_intervals_v2';
export const POLICY_SCHEMA_VERSION = 2;

export const MIN_POLICY_STAGES = 1;
export const MAX_POLICY_STAGES = 100;
export const MAX_STAGE_INTERVAL_DAYS = 730;

export const DEFAULT_TARGET_EXAM_DATE = '2028-05-01';
export const LEGACY_DEFAULT_STAGES: number[] = [1, 3, 7, 15, 30, 60, 120, 180];
export const DEFAULT_STAGES: number[] = [
  1, 3, 7, 14, 21, 30, 42, 56, 75, 100, 130, 165, 205, 250, 300
];
export const DEFAULT_MASTERY_RETENTION_THRESHOLD = 9;
export const DEFAULT_ADVANCE_RETENTION_THRESHOLD = 8;
export const DEFAULT_HOLD_RETENTION_THRESHOLD = 6;
export const DEFAULT_FRAGILE_RETENTION_THRESHOLD = 4;
export const DEFAULT_MASTERY_STAGE_SKIP = 2;
export const DEFAULT_WEAK_RETENTION_DROP_STAGES = 1;
export const DEFAULT_LOW_RETENTION_RESET_STAGE = 0;
export const DEFAULT_PRE_EXAM_COMPRESSION_DAYS = 90;
export const DEFAULT_PRE_EXAM_MAX_INTERVAL = 14;

export const DEFAULT_POLICY: SpacedRepetitionPolicy = {
  policyVersion: POLICY_SCHEMA_VERSION,
  targetExamDate: DEFAULT_TARGET_EXAM_DATE,
  stages: [...DEFAULT_STAGES],
  masteryRetentionThreshold: DEFAULT_MASTERY_RETENTION_THRESHOLD,
  advanceRetentionThreshold: DEFAULT_ADVANCE_RETENTION_THRESHOLD,
  holdRetentionThreshold: DEFAULT_HOLD_RETENTION_THRESHOLD,
  fragileRetentionThreshold: DEFAULT_FRAGILE_RETENTION_THRESHOLD,
  masteryStageSkip: DEFAULT_MASTERY_STAGE_SKIP,
  weakRetentionDropStages: DEFAULT_WEAK_RETENTION_DROP_STAGES,
  lowRetentionResetStage: DEFAULT_LOW_RETENTION_RESET_STAGE,
  preExamCompressionDays: DEFAULT_PRE_EXAM_COMPRESSION_DAYS,
  preExamMaxInterval: DEFAULT_PRE_EXAM_MAX_INTERVAL
};

/**
 * Strict whitespace-collapsing trimmer for chapter/topic names.
 */
export function normalizeChapterText(value?: string | null): string {
  if (!value || typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * Case-insensitive normalized key segment.
 */
export function normalizeChapterKey(value?: string | null): string {
  return normalizeChapterText(value).toLowerCase();
}

/**
 * Computes local YYYY-MM-DD string without importing from types.ts.
 */
export function getLocalDateStr(offsetDays = 0, baseDate?: Date): string {
  const d = baseDate && !isNaN(baseDate.getTime()) ? new Date(baseDate.getTime()) : new Date();
  if (offsetDays !== 0) {
    d.setDate(d.getDate() + offsetDays);
  }
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function addDaysToDateStr(baseDateStr: string, daysToAdd: number): string {
  try {
    const [year, month, day] = baseDateStr.split('-').map(Number);
    if (!year || !month || !day) return getLocalDateStr(daysToAdd);
    const d = new Date(year, month - 1, day);
    d.setDate(d.getDate() + daysToAdd);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  } catch {
    return getLocalDateStr(daysToAdd);
  }
}

/**
 * Computes exact calendar days remaining from `fromDateStr` (default today) to `targetExamDate`.
 */
export function getDaysUntilExam(
  targetExamDate: string = DEFAULT_TARGET_EXAM_DATE,
  fromDateStr: string = getLocalDateStr(0)
): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetExamDate) || !/^\d{4}-\d{2}-\d{2}$/.test(fromDateStr)) {
    return 500;
  }
  const [ey, em, ed] = targetExamDate.split('-').map(Number);
  const [fy, fm, fd] = fromDateStr.split('-').map(Number);
  const examUtc = Date.UTC(ey, em - 1, ed);
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  return Math.round((examUtc - fromUtc) / (1000 * 60 * 60 * 24));
}

function roundTenth(val: number): number {
  return Math.round(val * 10) / 10;
}

function arraysEqual(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

export interface StageValidationResult {
  valid: boolean;
  stages: number[];
  stageErrors: Record<number, string>;
  summaryError: string | null;
}

/**
 * Pure validation helper for editable stage drafts.
 * Called explicitly when saving stages — never mutates inputs mid-edit.
 */
export function validateStagesDraft(drafts: Array<string | number>): StageValidationResult {
  const stageErrors: Record<number, string> = {};

  if (!Array.isArray(drafts) || drafts.length < MIN_POLICY_STAGES) {
    return {
      valid: false,
      stages: [],
      stageErrors,
      summaryError: `At least ${MIN_POLICY_STAGES} stage is required.`
    };
  }

  if (drafts.length > MAX_POLICY_STAGES) {
    return {
      valid: false,
      stages: [],
      stageErrors,
      summaryError: `A maximum of ${MAX_POLICY_STAGES} stages is supported.`
    };
  }

  const parsed: number[] = [];
  const seen = new Map<number, number>();

  for (let i = 0; i < drafts.length; i++) {
    const raw = String(drafts[i] ?? '').trim();
    if (!raw) {
      stageErrors[i] = 'Required';
      continue;
    }
    if (!/^-?\d+(\.\d+)?$/.test(raw)) {
      stageErrors[i] = 'Numbers only';
      continue;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
      stageErrors[i] = 'Whole days only';
      continue;
    }
    if (num <= 0) {
      stageErrors[i] = 'Must be > 0';
      continue;
    }
    if (num > MAX_STAGE_INTERVAL_DAYS) {
      stageErrors[i] = `Max ${MAX_STAGE_INTERVAL_DAYS}d`;
      continue;
    }

    if (seen.has(num)) {
      stageErrors[i] = 'Duplicate';
      const firstIdx = seen.get(num)!;
      if (!stageErrors[firstIdx]) stageErrors[firstIdx] = 'Duplicate';
      parsed.push(num);
      continue;
    }
    seen.set(num, i);

    if (parsed.length > 0 && i === parsed.length && num <= parsed[parsed.length - 1]) {
      stageErrors[i] = `Must be > ${parsed[parsed.length - 1]}d`;
    }
    parsed.push(num);
  }

  // Secondary ordering check against the previous valid stage in case an earlier error skipped exact adjacency
  if (Object.keys(stageErrors).length === 0) {
    for (let i = 1; i < parsed.length; i++) {
      if (parsed[i] <= parsed[i - 1]) {
        stageErrors[i] = `Must be > ${parsed[i - 1]}d`;
      }
    }
  }

  const errorIndices = Object.keys(stageErrors).map(Number).sort((a, b) => a - b);
  if (errorIndices.length > 0) {
    const firstIdx = errorIndices[0];
    return {
      valid: false,
      stages: [],
      stageErrors,
      summaryError: `Stage ${firstIdx + 1}: ${stageErrors[firstIdx]}. Intervals must be positive, unique, and strictly increasing.`
    };
  }

  return {
    valid: true,
    stages: parsed,
    stageErrors: {},
    summaryError: null
  };
}

/**
 * Sanitizes and clamps any partial policy payload into a valid SpacedRepetitionPolicy.
 * Supports 1..MAX_POLICY_STAGES stages without forcing a 3-stage minimum or overwriting valid custom ladders.
 * Safely migrates untouched legacy v1 defaults to v2 defaults on first load.
 */
export function normalizePolicy(
  raw?: Partial<SpacedRepetitionPolicy & { cycles?: number[]; highRetentionMultiplier?: number }> | null
): IntervalSettings {
  const isLegacyVersion =
    raw !== null &&
    raw !== undefined &&
    (typeof raw.policyVersion !== 'number' || raw.policyVersion < POLICY_SCHEMA_VERSION);

  let rawStages =
    Array.isArray(raw?.stages) && raw.stages.length > 0
      ? raw.stages
      : Array.isArray(raw?.cycles) && raw.cycles.length > 0
      ? raw.cycles
      : DEFAULT_STAGES;

  if (
    isLegacyVersion &&
    Array.isArray(rawStages) &&
    arraysEqual(
      rawStages.map(v => Math.round(Number(v) || 0)),
      LEGACY_DEFAULT_STAGES
    )
  ) {
    rawStages = DEFAULT_STAGES;
  }

  const cleanedStages = rawStages
    .map(v => Math.round(Number(v)))
    .filter(v => Number.isFinite(v) && v >= 1 && v <= MAX_STAGE_INTERVAL_DAYS);

  // Ensure strictly increasing sequence while preserving 1+ stage ladders
  const sortedStages: number[] = [];
  for (const val of cleanedStages.slice(0, MAX_POLICY_STAGES)) {
    const prev = sortedStages.length > 0 ? sortedStages[sortedStages.length - 1] : 0;
    const nextVal = Math.max(prev + 1, val);
    if (nextVal <= MAX_STAGE_INTERVAL_DAYS) {
      sortedStages.push(nextVal);
    }
  }
  const finalStages =
    sortedStages.length >= MIN_POLICY_STAGES ? sortedStages : [...DEFAULT_STAGES];

  const targetExamDate =
    typeof raw?.targetExamDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.targetExamDate)
      ? raw.targetExamDate
      : DEFAULT_TARGET_EXAM_DATE;

  const rawFragile =
    isLegacyVersion && raw?.fragileRetentionThreshold === 3.5
      ? DEFAULT_FRAGILE_RETENTION_THRESHOLD
      : raw?.fragileRetentionThreshold;

  const rawAdvance =
    isLegacyVersion && raw?.advanceRetentionThreshold === 7.5
      ? DEFAULT_ADVANCE_RETENTION_THRESHOLD
      : raw?.advanceRetentionThreshold;

  const rawCompressionDays =
    isLegacyVersion && raw?.preExamCompressionDays === 60
      ? DEFAULT_PRE_EXAM_COMPRESSION_DAYS
      : raw?.preExamCompressionDays;

  // Enforce ordered retention thresholds: 1 <= fragile < hold < advance < mastery <= 10
  let fragileRetentionThreshold = Number.isFinite(Number(rawFragile))
    ? roundTenth(Math.min(5.5, Math.max(1.0, Number(rawFragile))))
    : DEFAULT_FRAGILE_RETENTION_THRESHOLD;

  let holdRetentionThreshold = Number.isFinite(Number(raw?.holdRetentionThreshold))
    ? roundTenth(Math.min(7.5, Math.max(3.0, Number(raw!.holdRetentionThreshold))))
    : DEFAULT_HOLD_RETENTION_THRESHOLD;
  if (holdRetentionThreshold <= fragileRetentionThreshold + 0.4) {
    holdRetentionThreshold = roundTenth(Math.min(7.5, fragileRetentionThreshold + 1.0));
  }

  let advanceRetentionThreshold = Number.isFinite(Number(rawAdvance))
    ? roundTenth(Math.min(9.0, Math.max(5.0, Number(rawAdvance))))
    : DEFAULT_ADVANCE_RETENTION_THRESHOLD;
  if (advanceRetentionThreshold <= holdRetentionThreshold + 0.4) {
    advanceRetentionThreshold = roundTenth(Math.min(9.0, holdRetentionThreshold + 1.0));
  }

  let masteryRetentionThreshold = Number.isFinite(Number(raw?.masteryRetentionThreshold))
    ? roundTenth(Math.min(10.0, Math.max(7.5, Number(raw!.masteryRetentionThreshold))))
    : DEFAULT_MASTERY_RETENTION_THRESHOLD;
  if (masteryRetentionThreshold <= advanceRetentionThreshold + 0.4) {
    masteryRetentionThreshold = roundTenth(Math.min(10.0, advanceRetentionThreshold + 0.5));
  }

  const masteryStageSkip = Number.isFinite(Number(raw?.masteryStageSkip))
    ? Math.min(3, Math.max(1, Math.round(Number(raw!.masteryStageSkip))))
    : DEFAULT_MASTERY_STAGE_SKIP;

  const weakRetentionDropStages = Number.isFinite(Number(raw?.weakRetentionDropStages))
    ? Math.min(4, Math.max(1, Math.round(Number(raw!.weakRetentionDropStages))))
    : DEFAULT_WEAK_RETENTION_DROP_STAGES;

  const lowRetentionResetStage = Number.isFinite(Number(raw?.lowRetentionResetStage))
    ? Math.min(
        Math.max(0, Math.round(Number(raw!.lowRetentionResetStage))),
        Math.max(0, finalStages.length - 1)
      )
    : DEFAULT_LOW_RETENTION_RESET_STAGE;

  const preExamCompressionDays = Number.isFinite(Number(rawCompressionDays))
    ? Math.min(365, Math.max(1, Math.round(Number(rawCompressionDays))))
    : DEFAULT_PRE_EXAM_COMPRESSION_DAYS;

  const preExamMaxInterval = Number.isFinite(Number(raw?.preExamMaxInterval))
    ? Math.min(90, Math.max(1, Math.round(Number(raw!.preExamMaxInterval))))
    : DEFAULT_PRE_EXAM_MAX_INTERVAL;

  const geminiRationale =
    typeof raw?.geminiRationale === 'string' && raw.geminiRationale.trim()
      ? raw.geminiRationale.trim().slice(0, 1200)
      : undefined;

  return {
    policyVersion: POLICY_SCHEMA_VERSION,
    targetExamDate,
    stages: finalStages,
    cycles: [...finalStages],
    masteryRetentionThreshold,
    advanceRetentionThreshold,
    holdRetentionThreshold,
    fragileRetentionThreshold,
    masteryStageSkip,
    weakRetentionDropStages,
    lowRetentionResetStage,
    preExamCompressionDays,
    preExamMaxInterval,
    geminiRationale,
    lastGeneratedAt: typeof raw?.lastGeneratedAt === 'number' ? raw.lastGeneratedAt : undefined,
    updatedAt: typeof raw?.updatedAt === 'number' ? raw.updatedAt : undefined
  };
}

/**
 * Calibrates a raw/AI-generated policy strictly to the remaining daysUntilExam horizon
 * while preserving variable stage counts cleanly.
 */
export function calibratePolicyToHorizon(
  raw: Partial<SpacedRepetitionPolicy & { cycles?: number[] }> | null | undefined,
  daysUntilExam: number
): IntervalSettings {
  const normalized = normalizePolicy(raw);
  const horizon = Math.max(2, Math.round(daysUntilExam));

  let preExamCompressionDays = normalized.preExamCompressionDays;
  if (horizon <= 20) {
    preExamCompressionDays = Math.max(1, Math.min(preExamCompressionDays, horizon - 1));
  } else {
    preExamCompressionDays = Math.max(
      2,
      Math.min(preExamCompressionDays, Math.max(7, Math.floor(horizon * 0.45)))
    );
  }

  const preExamMaxInterval = Math.max(
    1,
    Math.min(normalized.preExamMaxInterval, preExamCompressionDays, Math.max(1, horizon - 1))
  );

  const maxAllowedStage = Math.max(1, Math.min(MAX_STAGE_INTERVAL_DAYS, horizon - 1));
  const rawMax = normalized.stages[normalized.stages.length - 1] || 1;
  let adjustedStages = [...normalized.stages];

  if (rawMax > maxAllowedStage) {
    const scale = maxAllowedStage / rawMax;
    const scaled: number[] = [];
    for (let i = 0; i < adjustedStages.length; i++) {
      const candidate = i === 0 ? 1 : Math.max(1, Math.round(adjustedStages[i] * scale));
      const prev = scaled.length > 0 ? scaled[scaled.length - 1] : 0;
      const clamped = Math.min(maxAllowedStage, Math.max(prev + 1, candidate));
      if (clamped > prev && clamped <= maxAllowedStage) {
        scaled.push(clamped);
      }
    }
    if (scaled.length >= MIN_POLICY_STAGES) {
      adjustedStages = scaled;
    } else {
      adjustedStages = [Math.min(1, maxAllowedStage)];
    }
  }

  return normalizePolicy({
    ...normalized,
    policyVersion: POLICY_SCHEMA_VERSION,
    stages: adjustedStages,
    preExamCompressionDays,
    preExamMaxInterval,
    lowRetentionResetStage: Math.min(
      normalized.lowRetentionResetStage,
      Math.max(0, adjustedStages.length - 1)
    )
  });
}

export function stagesToIntervalSteps(stages: number[]): IntervalStep[] {
  return stages.map((days, idx) => ({
    cycle: idx + 1,
    label: `Stage ${idx + 1}`,
    days
  }));
}

let inMemoryPolicyCache: IntervalSettings | null = null;

export function setInMemoryPolicyCache(policy: IntervalSettings): void {
  inMemoryPolicyCache = policy;
}

export function loadLocalRevisionPolicy(): IntervalSettings {
  if (inMemoryPolicyCache) return inMemoryPolicyCache;

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(POLICY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const normalized = normalizePolicy(parsed);
        inMemoryPolicyCache = normalized;
        return normalized;
      }

      const legacy = localStorage.getItem(LEGACY_INTERVALS_STORAGE_KEY);
      if (legacy) {
        const parsedLegacy = JSON.parse(legacy);
        if (Array.isArray(parsedLegacy) && parsedLegacy.length >= MIN_POLICY_STAGES) {
          const legacyDays = parsedLegacy.map((item: any) => Number(item?.days ?? item) || 1);
          const normalized = normalizePolicy({ stages: legacyDays });
          inMemoryPolicyCache = normalized;
          return normalized;
        }
      }
    }
  } catch {}

  const fallback = normalizePolicy(DEFAULT_POLICY);
  inMemoryPolicyCache = fallback;
  return fallback;
}

export function persistLocalRevisionPolicy(policy: IntervalSettings): void {
  inMemoryPolicyCache = policy;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(POLICY_STORAGE_KEY, JSON.stringify(policy));
      localStorage.setItem(LEGACY_INTERVALS_STORAGE_KEY, JSON.stringify(policy.stages));
    }
  } catch {}
}

export interface DynamicReviewOptions {
  majorConceptualError?: boolean;
  pendingErrorVerification?: boolean;
}

/**
 * Applies final-stretch boundary & exam-date capping without altering overdue items into forced exam-eve dumps.
 * Rules:
 * 1. Outside final stretch (> preExamCompressionDays): keep normal stage interval when landing before final stretch.
 * 2. Boundary crossing into final stretch: ensure no chapter crosses into final stretch carrying a review gap > preExamMaxInterval (14d),
 *    or caps cleanly at the entry of the final stretch when further than preExamMaxInterval out.
 * 3. Inside final stretch (1..preExamCompressionDays): cap interval at preExamMaxInterval (14d).
 * 4. Never schedule beyond targetExamDate.
 */
export function applyFinalStretchScheduling(
  rawIntervalDays: number,
  normalized: IntervalSettings,
  referenceDateStr: string
): {
  nextIntervalDays: number;
  dueDate: string;
  daysUntilExam: number;
  isCompressed: boolean;
} {
  let nextIntervalDays = Math.max(1, Math.round(rawIntervalDays));
  const daysUntilExam = getDaysUntilExam(normalized.targetExamDate, referenceDateStr);
  let isCompressed = false;

  if (daysUntilExam <= 0) {
    // Exam day or already past targetExamDate: clamp strictly so dueDate never exceeds targetExamDate
    return {
      nextIntervalDays: 0,
      dueDate: normalized.targetExamDate,
      daysUntilExam,
      isCompressed: true
    };
  }

  const finalStretchDays = normalized.preExamCompressionDays;
  const maxFinalGap = normalized.preExamMaxInterval;

  if (daysUntilExam <= finalStretchDays) {
    // Inside final stretch: cap at preExamMaxInterval (14d) and never beyond targetExamDate
    const maxBeforeExam = Math.max(1, daysUntilExam >= 2 ? daysUntilExam - 1 : 1);
    const cap = Math.min(maxFinalGap, maxBeforeExam);
    if (nextIntervalDays > cap) {
      nextIntervalDays = Math.max(1, cap);
      isCompressed = true;
    } else if (nextIntervalDays >= daysUntilExam) {
      nextIntervalDays = maxBeforeExam;
      isCompressed = true;
    }
  } else {
    // Outside final stretch: check whether interval crosses into final stretch
    const daysUntilFinalStretch = daysUntilExam - finalStretchDays;
    if (nextIntervalDays > daysUntilFinalStretch) {
      const boundaryCap = Math.max(daysUntilFinalStretch, maxFinalGap);
      if (nextIntervalDays > boundaryCap) {
        nextIntervalDays = Math.max(1, boundaryCap);
        isCompressed = true;
      }
    }
    if (nextIntervalDays >= daysUntilExam) {
      nextIntervalDays = daysUntilExam >= 2 ? daysUntilExam - 1 : 1;
      isCompressed = true;
    }
  }

  const computedDue = addDaysToDateStr(referenceDateStr, nextIntervalDays);
  const dueDate =
    /^\d{4}-\d{2}-\d{2}$/.test(normalized.targetExamDate) && computedDue > normalized.targetExamDate
      ? normalized.targetExamDate
      : computedDue;

  return {
    nextIntervalDays,
    dueDate,
    daysUntilExam,
    isCompressed
  };
}

/**
 * Core dynamic exam-date-aware stage transition & interval computation.
 * Recall bands:
 * - >= masteryRetentionThreshold (9–10): Advance by +masteryStageSkip (default +2)
 * - >= advanceRetentionThreshold (8): Advance by +1 stage
 * - >= holdRetentionThreshold (6–7): Hold current stage
 * - >= fragileRetentionThreshold (4–5): Drop by -weakRetentionDropStages (default -1)
 * - < fragileRetentionThreshold (1–3): Reset to lowRetentionResetStage (default S1 / index 0)
 * High Bonus multiplier is removed entirely.
 * Major conceptual error:
 * - Holds current stage (never resets automatically to S1, never advances on mastery), sets pendingErrorVerification = true,
 *   and schedules a prompt corrective review (<= 3 days).
 * - On corrective verification (pendingErrorVerification = true and no new error): if recall >= hold, clears verification
 *   and blocks the +2 mastery skip on the verification session itself (max +1 advance); subsequent sessions resume full mastery skip.
 */
export function computeDynamicNextReview(
  currentStageIndex: number,
  retentionScore: number,
  policy: IntervalSettings = loadLocalRevisionPolicy(),
  referenceDateStr: string = getLocalDateStr(0),
  options: DynamicReviewOptions = {}
): {
  nextIntervalDays: number;
  nextStageIndex: number;
  nextCycleIndex: number;
  dueDate: string;
  daysUntilExam: number;
  isCompressed: boolean;
  pendingErrorVerification: boolean;
  blockedMasteryByError: boolean;
} {
  const normalized = normalizePolicy(policy);
  const stages = normalized.stages;
  const maxStage = Math.max(0, stages.length - 1);
  const safeStage = Math.min(Math.max(0, Math.round(currentStageIndex)), maxStage);
  const resetStage = Math.min(Math.max(0, normalized.lowRetentionResetStage), maxStage);

  const hasNewMajorError = Boolean(options.majorConceptualError);
  const wasPendingVerification = Boolean(options.pendingErrorVerification);

  let nextStageIndex = safeStage;
  let nextIntervalDays = stages[safeStage] || 1;
  let pendingErrorVerification = wasPendingVerification;
  let blockedMasteryByError = false;

  if (hasNewMajorError) {
    // Major conceptual error discovered:
    // - Do NOT automatically reset to S1
    // - Do NOT allow mastery/stage advancement
    // - Require corrective review & verification before mastery progression resumes
    nextStageIndex = safeStage;
    nextIntervalDays = Math.max(1, Math.min(stages[safeStage] || 1, 3));
    pendingErrorVerification = true;
    if (retentionScore >= normalized.masteryRetentionThreshold) {
      blockedMasteryByError = true;
    }
  } else if (wasPendingVerification) {
    if (retentionScore < normalized.holdRetentionThreshold) {
      // Verification failed: drop or reset per normal recall thresholds, remain pending
      if (retentionScore < normalized.fragileRetentionThreshold) {
        nextStageIndex = resetStage;
      } else {
        nextStageIndex = Math.max(resetStage, safeStage - normalized.weakRetentionDropStages);
      }
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
      pendingErrorVerification = true;
    } else {
      // Corrective review verified: clear flag; cap verification step at +1 stage (no +2 mastery skip yet)
      pendingErrorVerification = false;
      if (retentionScore >= normalized.advanceRetentionThreshold) {
        nextStageIndex = Math.min(safeStage + 1, maxStage);
        if (retentionScore >= normalized.masteryRetentionThreshold) {
          blockedMasteryByError = true;
        }
      } else {
        nextStageIndex = safeStage;
      }
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
    }
  } else {
    if (retentionScore >= normalized.masteryRetentionThreshold) {
      nextStageIndex = Math.min(safeStage + normalized.masteryStageSkip, maxStage);
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
    } else if (retentionScore >= normalized.advanceRetentionThreshold) {
      nextStageIndex = Math.min(safeStage + 1, maxStage);
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
    } else if (retentionScore >= normalized.holdRetentionThreshold) {
      nextStageIndex = safeStage;
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
    } else if (retentionScore < normalized.fragileRetentionThreshold) {
      nextStageIndex = resetStage;
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
    } else {
      nextStageIndex = Math.max(resetStage, safeStage - normalized.weakRetentionDropStages);
      nextIntervalDays = Math.max(1, stages[nextStageIndex] || 1);
    }
  }

  const scheduled = applyFinalStretchScheduling(nextIntervalDays, normalized, referenceDateStr);

  return {
    nextIntervalDays: scheduled.nextIntervalDays,
    nextStageIndex,
    nextCycleIndex: nextStageIndex,
    dueDate: scheduled.dueDate,
    daysUntilExam: scheduled.daysUntilExam,
    isCompressed: scheduled.isCompressed,
    pendingErrorVerification,
    blockedMasteryByError
  };
}
