import { getStudyLogs, saveSubjectPreferences, cleanUndefined } from './dbService';
import { generateWithGemini } from '../lib/gemini';
import { db, auth, doc, getDoc, setDoc } from '../firebase';
import { SubjectPreference, getLocalDateString, getFocusScore } from '../types';
import {
  IntervalStep,
  IntervalSettings,
  SpacedRepetitionPolicy,
  DEFAULT_POLICY,
  DEFAULT_STAGES,
  DEFAULT_TARGET_EXAM_DATE,
  MAX_STAGE_INTERVAL_DAYS,
  getDaysUntilExam,
  normalizePolicy,
  calibratePolicyToHorizon,
  stagesToIntervalSteps,
  loadLocalRevisionPolicy,
  persistLocalRevisionPolicy
} from '../lib/revision/policy';

export type { IntervalStep, IntervalSettings, SpacedRepetitionPolicy };
export {
  DEFAULT_POLICY,
  DEFAULT_STAGES,
  DEFAULT_TARGET_EXAM_DATE,
  getDaysUntilExam,
  normalizePolicy,
  stagesToIntervalSteps
};

export const DEFAULT_INTERVAL_DAYS: number[] = [...DEFAULT_STAGES];

export function loadRevisionPolicy(): IntervalSettings {
  return loadLocalRevisionPolicy();
}

export function loadRevisionIntervals(): IntervalStep[] {
  return stagesToIntervalSteps(loadLocalRevisionPolicy().stages);
}

export function getIntervalSettings(): IntervalSettings {
  return loadLocalRevisionPolicy();
}

/**
 * Fetches the user's dynamic spaced repetition policy from Firestore
 * (`users/{uid}/settings/revisionIntervals`, falling back to `users/{uid}/settings/default`).
 */
export async function fetchRevisionPolicyFromFirestore(): Promise<IntervalSettings> {
  const uid = auth.currentUser?.uid;
  if (!uid) return loadLocalRevisionPolicy();

  try {
    const intervalsRef = doc(db, 'users', uid, 'settings', 'revisionIntervals');
    const snap = await getDoc(intervalsRef);
    if (snap.exists()) {
      const data = snap.data() as Partial<SpacedRepetitionPolicy & { cycles?: number[] }>;
      const normalized = normalizePolicy(data);
      persistLocalRevisionPolicy(normalized);
      window.dispatchEvent(new CustomEvent('axion-intervals-updated', { detail: normalized }));
      return normalized;
    }

    // Fallback check inside users/{uid}/settings/default
    const defaultRef = doc(db, 'users', uid, 'settings', 'default');
    const defaultSnap = await getDoc(defaultRef);
    if (defaultSnap.exists()) {
      const d = defaultSnap.data() as any;
      if (d?.spacedRepetitionPolicy) {
        const normalized = normalizePolicy(d.spacedRepetitionPolicy);
        persistLocalRevisionPolicy(normalized);
        window.dispatchEvent(new CustomEvent('axion-intervals-updated', { detail: normalized }));
        return normalized;
      }
    }
  } catch (err) {
    console.warn('fetchRevisionPolicyFromFirestore notice:', err);
  }

  return loadLocalRevisionPolicy();
}

export async function fetchRevisionIntervalsFromFirestore(): Promise<IntervalStep[]> {
  const policy = await fetchRevisionPolicyFromFirestore();
  return stagesToIntervalSteps(policy.stages);
}

/**
 * Persists ALL dynamic spaced repetition JSON policy data points locally and to Firestore
 * (`users/{uid}/settings/revisionIntervals` and merged into `users/{uid}/settings/default`).
 */
export function saveRevisionPolicy(input: Partial<SpacedRepetitionPolicy>): IntervalSettings {
  const current = loadLocalRevisionPolicy();
  const normalized = normalizePolicy({
    ...current,
    ...input,
    updatedAt: Date.now()
  });

  persistLocalRevisionPolicy(normalized);

  const uid = auth.currentUser?.uid;
  if (uid) {
    const coreFields = {
      targetExamDate: normalized.targetExamDate,
      stages: normalized.stages,
      highRetentionMultiplier: normalized.highRetentionMultiplier,
      masteryRetentionThreshold: normalized.masteryRetentionThreshold,
      advanceRetentionThreshold: normalized.advanceRetentionThreshold,
      holdRetentionThreshold: normalized.holdRetentionThreshold,
      fragileRetentionThreshold: normalized.fragileRetentionThreshold,
      masteryStageSkip: normalized.masteryStageSkip,
      weakRetentionDropStages: normalized.weakRetentionDropStages,
      lowRetentionResetStage: normalized.lowRetentionResetStage,
      preExamCompressionDays: normalized.preExamCompressionDays,
      preExamMaxInterval: normalized.preExamMaxInterval,
      geminiRationale: normalized.geminiRationale,
      lastGeneratedAt: normalized.lastGeneratedAt
    };

    const payload = cleanUndefined({
      ...coreFields,
      cycles: normalized.stages,
      steps: stagesToIntervalSteps(normalized.stages),
      updatedAt: normalized.updatedAt || Date.now()
    });

    const intervalsRef = doc(db, 'users', uid, 'settings', 'revisionIntervals');
    setDoc(intervalsRef, payload, { merge: true }).catch(err => {
      console.warn('Firestore saveRevisionPolicy notice:', err);
    });

    const defaultSettingsRef = doc(db, 'users', uid, 'settings', 'default');
    setDoc(
      defaultSettingsRef,
      cleanUndefined({
        targetExamDate: normalized.targetExamDate,
        spacedRepetitionPolicy: cleanUndefined(coreFields),
        updatedAt: Date.now()
      }),
      { merge: true }
    ).catch(err => {
      console.warn('Firestore default settings policy mirror notice:', err);
    });
  }

  window.dispatchEvent(new CustomEvent('axion-intervals-updated', { detail: normalized }));
  return normalized;
}

export function saveRevisionIntervals(steps: IntervalStep[]): IntervalStep[] {
  const stages = steps.map(s =>
    Math.max(1, Math.min(MAX_STAGE_INTERVAL_DAYS, Math.round(Number(s.days) || 1)))
  );
  const saved = saveRevisionPolicy({ stages });
  return stagesToIntervalSteps(saved.stages);
}

export function resetRevisionPolicy(): IntervalSettings {
  return saveRevisionPolicy({
    ...DEFAULT_POLICY,
    geminiRationale: undefined,
    lastGeneratedAt: undefined
  });
}

export function resetRevisionIntervals(): IntervalStep[] {
  const saved = resetRevisionPolicy();
  return stagesToIntervalSteps(saved.stages);
}

/**
 * Syncs custom subjects directly to Firestore (`users/{uid}/settings/subjects`)
 * and global subject preferences.
 */
export async function syncSubjectsToFirestore(subjects: SubjectPreference[]): Promise<void> {
  await saveSubjectPreferences(subjects);
  const uid = auth.currentUser?.uid;
  if (uid) {
    try {
      const ref = doc(db, 'users', uid, 'settings', 'subjects');
      await setDoc(ref, { subjects, updatedAt: Date.now() }, { merge: true });
    } catch (err) {
      console.warn('Firestore syncSubjectsToFirestore notice:', err);
    }
  }
}

/**
 * Sends a clear, richly grounded prompt with `daysUntilExam` and real student retention/focus/accuracy
 * data to Gemini, receives all 12 linked spaced repetition engine parameters + rationale (supporting
 * any optimal number of stages — including 15, 20, or more), calibrates strictly to the exam horizon,
 * and persists every data point to Firestore.
 */
export async function suggestPolicyWithGemini(
  targetExamDateOverride?: string
): Promise<IntervalSettings> {
  const currentPolicy = loadLocalRevisionPolicy();
  const targetExamDate = targetExamDateOverride || currentPolicy.targetExamDate;
  const todayStr = getLocalDateString(0);
  const daysUntilExam = Math.max(2, getDaysUntilExam(targetExamDate, todayStr));

  let avgRetention = 7.5;
  let sessionCount = 0;
  let missedCount = 0;
  let fragilePercent = 0;
  let moderatePercent = 0;
  let strongPercent = 0;
  let masteryPercent = 0;
  let avgFocus = 85;
  let avgAccuracy: number | null = null;
  let distinctTopics = 0;
  const perSubjectSummary: string[] = [];

  try {
    const logs = await getStudyLogs(1000);
    const revEligible = logs.filter(l => l.sessionType !== 'Exercise');
    missedCount = revEligible.filter(l => l.isMissed).length;
    const validLogs = revEligible.filter(l => !l.isMissed);
    sessionCount = validLogs.length;

    if (validLogs.length > 0) {
      const scores = validLogs.map(l => l.retentionScore ?? 7.5);
      avgRetention = scores.reduce((acc, s) => acc + s, 0) / scores.length;
      fragilePercent = Math.round((scores.filter(s => s < 6).length / scores.length) * 100);
      moderatePercent = Math.round(
        (scores.filter(s => s >= 6 && s < 7.5).length / scores.length) * 100
      );
      strongPercent = Math.round(
        (scores.filter(s => s >= 7.5 && s < 9).length / scores.length) * 100
      );
      masteryPercent = Math.round((scores.filter(s => s >= 9).length / scores.length) * 100);

      const focusVals = validLogs.map(l => getFocusScore(l)).filter(f => f > 0);
      if (focusVals.length > 0) {
        avgFocus = Math.round(focusVals.reduce((a, b) => a + b, 0) / focusVals.length);
      }

      let totalQs = 0;
      let totalErrs = 0;
      const bySub = new Map<string, { count: number; rSum: number }>();

      for (const l of validLogs) {
        const qs =
          (l.mcqCount || 0) + (l.vsaCount || 0) + (l.saCount || 0) + (l.laCount || 0) ||
          (l.questionsAttempted || 0);
        totalQs += qs;
        totalErrs += l.errors || 0;

        const sub = (l.subject || 'other').toUpperCase();
        const entry = bySub.get(sub) || { count: 0, rSum: 0 };
        entry.count += 1;
        entry.rSum += l.retentionScore ?? 7.5;
        bySub.set(sub, entry);
      }

      if (totalQs > 0) {
        avgAccuracy = Math.max(0, Math.min(100, Math.round(((totalQs - totalErrs) / totalQs) * 100)));
      }

      bySub.forEach((v, sub) => {
        perSubjectSummary.push(`${sub}: ${v.count} sessions, avg ${(v.rSum / v.count).toFixed(1)}/10`);
      });

      distinctTopics = new Set(
        validLogs.map(
          l => `${(l.subject || '').toLowerCase()}::${(l.topic || l.chapter || '').trim().toLowerCase()}`
        )
      ).size;
    }
  } catch {}

  const horizonBracket =
    daysUntilExam <= 45
      ? 'FINAL_SPRINT (<= 45d)'
      : daysUntilExam <= 120
      ? 'INTENSIVE_BUILD (46-120d)'
      : daysUntilExam <= 300
      ? 'LONG_CAMPAIGN (121-300d)'
      : 'MULTI_YEAR_MARATHON (> 300d)';

  const maxAllowedStage = Math.max(4, Math.min(MAX_STAGE_INTERVAL_DAYS, daysUntilExam - 1));

  const prompt = `You are designing an exact, mathematically grounded spaced repetition policy for Axion's Revision Engine.
Every single JSON field you return is directly executed by Axion's scheduling engine whenever a student logs a Study or Revise session (Exercise sessions are excluded).

=== 1. EXAM HORIZON ===
- Today's Date: ${todayStr}
- Target Exam Date: ${targetExamDate}
- Exact Days Remaining (daysUntilExam): ${daysUntilExam} days
- Horizon Bracket: ${horizonBracket}

=== 2. STUDENT RETENTION & PERFORMANCE DATA ===
- Logged Study & Revise Sessions: ${sessionCount} (${missedCount} missed)
- Distinct Chapters/Topics Tracked: ${distinctTopics}
- Historical Average Retention: ${sessionCount > 0 ? `${avgRetention.toFixed(2)} / 10` : 'No Study/Revise history yet (use 7.5/10 baseline)'}
- Retention Distribution: Fragile (<6): ${fragilePercent}% | Moderate (6-7.4): ${moderatePercent}% | Strong (7.5-8.9): ${strongPercent}% | Mastery (>=9): ${masteryPercent}%
- Average Focus Score: ${avgFocus}%
- Average Question Accuracy: ${avgAccuracy !== null ? `${avgAccuracy}%` : 'N/A'}
- Per-Subject Breakdown: ${perSubjectSummary.length > 0 ? perSubjectSummary.join(' | ') : 'None yet'}
- Current Active Policy: stages=[${currentPolicy.stages.join(', ')}] (${currentPolicy.stages.length} stages), highMult=${currentPolicy.highRetentionMultiplier}x, thresholds=(fragile<=${currentPolicy.fragileRetentionThreshold}, hold>=${currentPolicy.holdRetentionThreshold}, advance>=${currentPolicy.advanceRetentionThreshold}, mastery>=${currentPolicy.masteryRetentionThreshold}), skip=+${currentPolicy.masteryStageSkip}, drop=-${currentPolicy.weakRetentionDropStages}, reset=Stage ${currentPolicy.lowRetentionResetStage + 1}, finalStretch=${currentPolicy.preExamCompressionDays}d (max ${currentPolicy.preExamMaxInterval}d)

=== 3. HOW AXION'S REVISION ENGINE EXECUTES YOUR OUTPUT ===
When a student completes a Study or Revise session with retention score R (1..10) at current stage index S:
1. If R >= masteryRetentionThreshold:
   - nextStage = min(S + masteryStageSkip, stages.length - 1)
   - nextInterval = round(stages[nextStage] * highRetentionMultiplier)
2. Else if R >= advanceRetentionThreshold:
   - nextStage = min(S + 1, stages.length - 1)
   - nextInterval = stages[nextStage]
3. Else if R >= holdRetentionThreshold:
   - nextStage = S
   - nextInterval = stages[S]
4. Else if R <= fragileRetentionThreshold:
   - nextStage = lowRetentionResetStage
   - nextInterval = stages[lowRetentionResetStage]
5. Else (weak recall: fragileRetentionThreshold < R < holdRetentionThreshold):
   - nextStage = max(lowRetentionResetStage, S - weakRetentionDropStages)
   - nextInterval = stages[nextStage]
6. Exam Compression:
   - When daysUntilExam <= preExamCompressionDays, nextInterval is capped at min(preExamMaxInterval, daysUntilExam - 1).
   - Outside compression window, nextInterval is still capped so every chapter gets at least one review before ${targetExamDate}.

=== 4. DESIGN REQUIREMENTS ===
- "stages": Choose the mathematically optimal number of strictly increasing positive integer intervals (days) for ${daysUntilExam} days remaining—whether 5 stages for a tight sprint, 10–14 stages for a medium campaign, or 16–22+ stages for a multi-year exam. There is NO fixed 6-stage or 12-stage cap; every single stage you output will be displayed and executed. Every stage MUST be strictly <= ${maxAllowedStage} days.
- Thresholds MUST be strictly ordered: fragileRetentionThreshold < holdRetentionThreshold < advanceRetentionThreshold < masteryRetentionThreshold (all on a 1–10 scale).
- Tune "highRetentionMultiplier" (1.05–2.0), "masteryStageSkip" (1–3), "weakRetentionDropStages" (1–3), and "lowRetentionResetStage" (0-indexed) directly to the student's fragile/mastery ratios and horizon length.
- Tune "preExamCompressionDays" (strictly < ${daysUntilExam}) and "preExamMaxInterval" (<= preExamCompressionDays) proportionally to ${daysUntilExam}.
- "rationale": Clearly explain in 2–4 concise sentences why you chose this exact stage count, interval progression, thresholds, multiplier, and pre-exam compression for ${targetExamDate} (${daysUntilExam} days left) and this student's metrics.

Return ONLY valid JSON matching the schema.`;

  const rawText = await generateWithGemini(prompt, {
    schemaType: 'spaced_repetition_policy',
    thinkingLevel: 'MEDIUM'
  });

  if (!rawText || !rawText.trim()) {
    throw new Error('Gemini returned an empty response. Please try again.');
  }

  let parsed: any = null;
  const trimmed = rawText.trim();
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const jsonBlock = trimmed.match(/\{[\s\S]*\}/);
    if (jsonBlock) {
      parsed = JSON.parse(jsonBlock[0]);
    }
  }

  if (!parsed || !Array.isArray(parsed.stages) || parsed.stages.length < 3) {
    throw new Error('Gemini returned an invalid schedule format. Please try again.');
  }

  const calibrated = calibratePolicyToHorizon(
    {
      targetExamDate,
      stages: parsed.stages,
      highRetentionMultiplier: parsed.highRetentionMultiplier,
      masteryRetentionThreshold: parsed.masteryRetentionThreshold,
      advanceRetentionThreshold: parsed.advanceRetentionThreshold,
      holdRetentionThreshold: parsed.holdRetentionThreshold,
      fragileRetentionThreshold: parsed.fragileRetentionThreshold,
      masteryStageSkip: parsed.masteryStageSkip,
      weakRetentionDropStages: parsed.weakRetentionDropStages,
      lowRetentionResetStage: parsed.lowRetentionResetStage,
      preExamCompressionDays: parsed.preExamCompressionDays,
      preExamMaxInterval: parsed.preExamMaxInterval,
      geminiRationale: typeof parsed.rationale === 'string' ? parsed.rationale : undefined,
      lastGeneratedAt: Date.now()
    },
    daysUntilExam
  );

  return saveRevisionPolicy({
    targetExamDate: calibrated.targetExamDate,
    stages: calibrated.stages,
    highRetentionMultiplier: calibrated.highRetentionMultiplier,
    masteryRetentionThreshold: calibrated.masteryRetentionThreshold,
    advanceRetentionThreshold: calibrated.advanceRetentionThreshold,
    holdRetentionThreshold: calibrated.holdRetentionThreshold,
    fragileRetentionThreshold: calibrated.fragileRetentionThreshold,
    masteryStageSkip: calibrated.masteryStageSkip,
    weakRetentionDropStages: calibrated.weakRetentionDropStages,
    lowRetentionResetStage: calibrated.lowRetentionResetStage,
    preExamCompressionDays: calibrated.preExamCompressionDays,
    preExamMaxInterval: calibrated.preExamMaxInterval,
    geminiRationale: calibrated.geminiRationale,
    lastGeneratedAt: calibrated.lastGeneratedAt
  });
}

export async function suggestIntervalsWithGemini(
  targetExamDateOverride?: string
): Promise<IntervalStep[]> {
  const policy = await suggestPolicyWithGemini(targetExamDateOverride);
  return stagesToIntervalSteps(policy.stages);
}

import {
  WallpaperPalette,
  extractPaletteFromWallpaper,
  applyWallpaperPaletteToCSS,
  buildFallbackPalette,
  saveLocalWallpaperCache,
  saveWallpaperSourceSignature,
  hasCachedPaletteForSource,
  loadStoredWallpaperPalette
} from '../utils/wallpaperPalette';

/**
 * Immediately binds a wallpaper image URL / Data URL or gradient preset to the Level 0 CSS variables,
 * caches it locally (localStorage + IndexedDB for large images), extracts dominant colors via offscreen <canvas>,
 * and caches the palette signature so subsequent boots skip re-extraction.
 */
export async function applyWallpaperToEnvironment(
  urlOrCss: string,
  fallbackAccentColor = '#10b981'
): Promise<WallpaperPalette> {
  const cleanSource = (urlOrCss || '').trim();
  const root = typeof document !== 'undefined' ? document.documentElement : null;

  const isCssFunction =
    cleanSource.startsWith('url(') ||
    cleanSource.startsWith('radial-gradient(') ||
    cleanSource.startsWith('linear-gradient(');

  const resolvedCss = isCssFunction ? cleanSource : `url("${cleanSource}")`;

  await saveLocalWallpaperCache(cleanSource);

  if (root) {
    root.style.setProperty('--wallpaper-url', resolvedCss);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('axion-wallpaper-change', { detail: cleanSource }));
  }

  // If this exact wallpaper already has a cached extracted palette, apply & return immediately
  if (hasCachedPaletteForSource(cleanSource)) {
    const cachedPalette = loadStoredWallpaperPalette();
    applyWallpaperPaletteToCSS(cachedPalette);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('axion-palette-change', { detail: cachedPalette }));
    }
    return cachedPalette;
  }

  const immediateFallback = buildFallbackPalette(fallbackAccentColor);
  applyWallpaperPaletteToCSS(immediateFallback);

  const extracted = await extractPaletteFromWallpaper(cleanSource, fallbackAccentColor);
  applyWallpaperPaletteToCSS(extracted);
  saveWallpaperSourceSignature(cleanSource);

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('axion-palette-change', { detail: extracted }));
  }

  return extracted;
}
