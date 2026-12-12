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
  targetExamDate: string; // YYYY-MM-DD (default: 2028-05-01)
  stages: number[]; // Variable-length stages (3 to 50+ stages, strictly increasing days)
  highRetentionMultiplier: number; // Applied on mastery recall (>= masteryRetentionThreshold), e.g. 1.35
  masteryRetentionThreshold: number; // Score >= this triggers mastery skip + highRetentionMultiplier (default: 9.0)
  advanceRetentionThreshold: number; // Score >= this advances 1 stage (default: 7.5)
  holdRetentionThreshold: number; // Score >= this holds current stage; below drops stages (default: 6.0)
  fragileRetentionThreshold: number; // Score <= this resets directly to lowRetentionResetStage (default: 3.5)
  masteryStageSkip: number; // Stages advanced on mastery recall (1 to 3, default: 2)
  weakRetentionDropStages: number; // Stages dropped on weak recall (fragile < score < hold, default: 1)
  lowRetentionResetStage: number; // 0-indexed stage to reset to on fragile recall (default: 0)
  preExamCompressionDays: number; // Days before exam when final-stretch compression activates (default: 60)
  preExamMaxInterval: number; // Max interval days allowed inside final-stretch window (default: 14)
  geminiRationale?: string; // Explanation returned by Gemini for the generated schedule
  lastGeneratedAt?: number; // Timestamp when Gemini generated this policy
  updatedAt?: number;
}

export interface IntervalSettings extends SpacedRepetitionPolicy {
  cycles: number[]; // Alias synced with `stages` for backwards compatibility
}

export const POLICY_STORAGE_KEY = 'axion_revision_policy_v3';
export const LEGACY_INTERVALS_STORAGE_KEY = 'axion_revision_intervals_v2';

export const MAX_POLICY_STAGES = 50;
export const MAX_STAGE_INTERVAL_DAYS = 730;

export const DEFAULT_TARGET_EXAM_DATE = '2028-05-01';
export const DEFAULT_STAGES: number[] = [1, 3, 7, 15, 30, 60, 120, 180];
export const DEFAULT_HIGH_RETENTION_MULTIPLIER = 1.35;
export const DEFAULT_MASTERY_RETENTION_THRESHOLD = 9.0;
export const DEFAULT_ADVANCE_RETENTION_THRESHOLD = 7.5;
export const DEFAULT_HOLD_RETENTION_THRESHOLD = 6.0;
export const DEFAULT_FRAGILE_RETENTION_THRESHOLD = 3.5;
export const DEFAULT_MASTERY_STAGE_SKIP = 2;
export const DEFAULT_WEAK_RETENTION_DROP_STAGES = 1;
export const DEFAULT_LOW_RETENTION_RESET_STAGE = 0;
export const DEFAULT_PRE_EXAM_COMPRESSION_DAYS = 60;
export const DEFAULT_PRE_EXAM_MAX_INTERVAL = 14;

export const DEFAULT_POLICY: SpacedRepetitionPolicy = {
  targetExamDate: DEFAULT_TARGET_EXAM_DATE,
  stages: [...DEFAULT_STAGES],
  highRetentionMultiplier: DEFAULT_HIGH_RETENTION_MULTIPLIER,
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

/**
 * Sanitizes and clamps any partial policy payload into a valid SpacedRepetitionPolicy.
 * Supports up to MAX_POLICY_STAGES (50) stages without arbitrary 12/16-stage truncation.
 */
export function normalizePolicy(
  raw?: Partial<SpacedRepetitionPolicy & { cycles?: number[] }> | null
): IntervalSettings {
  const rawStages =
    Array.isArray(raw?.stages) && raw.stages.length > 0
      ? raw.stages
      : Array.isArray(raw?.cycles) && raw.cycles.length > 0
      ? raw.cycles
      : DEFAULT_STAGES;

  const cleanedStages = rawStages
    .map(v => Math.max(1, Math.min(MAX_STAGE_INTERVAL_DAYS, Math.round(Number(v) || 1))))
    .filter((v, idx) => !isNaN(v) && (idx === 0 || v > 0));

  // Ensure strictly increasing sequence (allow 3..50 stages without truncating 20+ stage plans)
  const sortedStages: number[] = [];
  for (const val of cleanedStages.slice(0, MAX_POLICY_STAGES)) {
    const prev = sortedStages.length > 0 ? sortedStages[sortedStages.length - 1] : 0;
    const nextVal = Math.max(prev + 1, val);
    if (nextVal <= MAX_STAGE_INTERVAL_DAYS) {
      sortedStages.push(nextVal);
    }
  }
  const finalStages = sortedStages.length >= 3 ? sortedStages : [...DEFAULT_STAGES];

  const targetExamDate =
    typeof raw?.targetExamDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.targetExamDate)
      ? raw.targetExamDate
      : DEFAULT_TARGET_EXAM_DATE;

  const highRetentionMultiplier = Number.isFinite(Number(raw?.highRetentionMultiplier))
    ? Math.round(Math.min(2.5, Math.max(1.0, Number(raw!.highRetentionMultiplier))) * 100) / 100
    : DEFAULT_HIGH_RETENTION_MULTIPLIER;

  // Enforce ordered retention thresholds: fragile < hold < advance < mastery
  let fragileRetentionThreshold = Number.isFinite(Number(raw?.fragileRetentionThreshold))
    ? roundTenth(Math.min(5.5, Math.max(1.0, Number(raw!.fragileRetentionThreshold))))
    : DEFAULT_FRAGILE_RETENTION_THRESHOLD;

  let holdRetentionThreshold = Number.isFinite(Number(raw?.holdRetentionThreshold))
    ? roundTenth(Math.min(7.5, Math.max(3.0, Number(raw!.holdRetentionThreshold))))
    : DEFAULT_HOLD_RETENTION_THRESHOLD;
  if (holdRetentionThreshold <= fragileRetentionThreshold + 0.4) {
    holdRetentionThreshold = roundTenth(Math.min(7.5, fragileRetentionThreshold + 1.0));
  }

  let advanceRetentionThreshold = Number.isFinite(Number(raw?.advanceRetentionThreshold))
    ? roundTenth(Math.min(9.0, Math.max(5.0, Number(raw!.advanceRetentionThreshold))))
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

  const preExamCompressionDays = Number.isFinite(Number(raw?.preExamCompressionDays))
    ? Math.min(365, Math.max(1, Math.round(Number(raw!.preExamCompressionDays))))
    : DEFAULT_PRE_EXAM_COMPRESSION_DAYS;

  const preExamMaxInterval = Number.isFinite(Number(raw?.preExamMaxInterval))
    ? Math.min(90, Math.max(1, Math.round(Number(raw!.preExamMaxInterval))))
    : DEFAULT_PRE_EXAM_MAX_INTERVAL;

  const geminiRationale =
    typeof raw?.geminiRationale === 'string' && raw.geminiRationale.trim()
      ? raw.geminiRationale.trim().slice(0, 1200)
      : undefined;

  return {
    targetExamDate,
    stages: finalStages,
    cycles: [...finalStages],
    highRetentionMultiplier,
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
 * so max stage intervals, compression window, and max interval all fit cleanly before exam day
 * while preserving the full stage count returned by Gemini (whether 6, 12, 20, or more stages).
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

  const maxAllowedStage = Math.max(4, Math.min(MAX_STAGE_INTERVAL_DAYS, horizon - 1));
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
    if (scaled.length >= 3) {
      adjustedStages = scaled;
    } else {
      adjustedStages = [
        1,
        Math.max(2, Math.min(maxAllowedStage - 1, Math.round(maxAllowedStage * 0.45))),
        maxAllowedStage
      ];
    }
  }

  return normalizePolicy({
    ...normalized,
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

      // Legacy fallback migration from 6-card intervals
      const legacy = localStorage.getItem(LEGACY_INTERVALS_STORAGE_KEY);
      if (legacy) {
        const parsedLegacy = JSON.parse(legacy);
        if (Array.isArray(parsedLegacy) && parsedLegacy.length >= 3) {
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

/**
 * Core dynamic exam-date-aware stage transition & interval computation.
 * Executes ALL parameters configured in Settings > Intervals:
 * - `stages` (variable-length stage day ladder, 3..50 stages)
 * - `masteryRetentionThreshold`, `masteryStageSkip`, `highRetentionMultiplier`
 * - `advanceRetentionThreshold`
 * - `holdRetentionThreshold`
 * - `weakRetentionDropStages`
 * - `fragileRetentionThreshold`, `lowRetentionResetStage`
 * - `targetExamDate`, `preExamCompressionDays`, `preExamMaxInterval`
 */
export function computeDynamicNextReview(
  currentStageIndex: number,
  retentionScore: number,
  policy: IntervalSettings = loadLocalRevisionPolicy(),
  referenceDateStr: string = getLocalDateStr(0)
): {
  nextIntervalDays: number;
  nextStageIndex: number;
  nextCycleIndex: number;
  dueDate: string;
  daysUntilExam: number;
  isCompressed: boolean;
} {
  const normalized = normalizePolicy(policy);
  const stages = normalized.stages;
  const maxStage = stages.length - 1;
  const safeStage = Math.min(Math.max(0, Math.round(currentStageIndex)), maxStage);
  const resetStage = Math.min(Math.max(0, normalized.lowRetentionResetStage), maxStage);

  let nextStageIndex = safeStage;
  let nextIntervalDays = stages[safeStage];

  if (retentionScore >= normalized.masteryRetentionThreshold) {
    // Mastery recall: skip configured stages (+masteryStageSkip) and scale by highRetentionMultiplier
    nextStageIndex = Math.min(safeStage + normalized.masteryStageSkip, maxStage);
    nextIntervalDays = Math.max(
      1,
      Math.round(stages[nextStageIndex] * normalized.highRetentionMultiplier)
    );
  } else if (retentionScore >= normalized.advanceRetentionThreshold) {
    // Solid recall: advance 1 stage
    nextStageIndex = Math.min(safeStage + 1, maxStage);
    nextIntervalDays = Math.max(1, stages[nextStageIndex]);
  } else if (retentionScore >= normalized.holdRetentionThreshold) {
    // Moderate recall: hold current stage
    nextStageIndex = safeStage;
    nextIntervalDays = Math.max(1, stages[nextStageIndex]);
  } else if (retentionScore <= normalized.fragileRetentionThreshold) {
    // Fragile recall: reset directly to configured lowRetentionResetStage
    nextStageIndex = resetStage;
    nextIntervalDays = Math.max(1, stages[nextStageIndex]);
  } else {
    // Weak recall (between fragileRetentionThreshold and holdRetentionThreshold):
    // drop configured weakRetentionDropStages down toward resetStage
    nextStageIndex = Math.max(resetStage, safeStage - normalized.weakRetentionDropStages);
    nextIntervalDays = Math.max(1, stages[nextStageIndex]);
  }

  const daysUntilExam = getDaysUntilExam(normalized.targetExamDate, referenceDateStr);
  let isCompressed = false;

  if (daysUntilExam > 0) {
    if (daysUntilExam <= normalized.preExamCompressionDays) {
      // Final-stretch compression: cap interval to preExamMaxInterval and ensure review before exam day
      const maxAllowedBeforeExam = Math.max(1, daysUntilExam - 1);
      const compressedCap = Math.min(normalized.preExamMaxInterval, maxAllowedBeforeExam);
      if (nextIntervalDays > compressedCap) {
        nextIntervalDays = Math.max(1, compressedCap);
      }
      isCompressed = true;
    } else if (nextIntervalDays >= daysUntilExam) {
      // Outside compression window, still guarantee at least one final review window before exam day
      const preExamBuffer = Math.min(
        normalized.preExamMaxInterval,
        Math.max(2, Math.floor(daysUntilExam * 0.15))
      );
      nextIntervalDays = Math.max(1, daysUntilExam - preExamBuffer);
      isCompressed = true;
    }
  }

  const dueDate = addDaysToDateStr(referenceDateStr, nextIntervalDays);
  return {
    nextIntervalDays,
    nextStageIndex,
    nextCycleIndex: nextStageIndex,
    dueDate,
    daysUntilExam,
    isCompressed
  };
}
