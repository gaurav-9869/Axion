import { LogItem, getLocalDateString } from '../../types';
import {
  IntervalSettings,
  addDaysToDateStr,
  computeDynamicNextReview,
  loadLocalRevisionPolicy,
  normalizeChapterKey,
  normalizeChapterText
} from './policy';

export type RetentionBand = 'Very Weak' | 'Weak' | 'Moderate' | 'Strong' | 'Mastered';

export interface SpacedRepetitionConfig {
  initialStudyIntervalDays: number;
  initialStudyStrongIntervalDays: number;
  minIntervalDays: number;
  maxIntervalDays: number;
  failedRetrievalIntervalDays: number;
  weakRetrievalIntervalDays: number;
  retentionThresholds: {
    failedMax: number;
    weakMax: number;
    moderateMax: number;
    strongMin: number;
    masteredMin: number;
  };
  progressionMultipliers: {
    strong: number;
    moderate: number;
    weak: number;
    failed: number;
  };
  accuracyThresholds: {
    highAccuracy: number;
    lowAccuracy: number;
  };
  modifiers: {
    highAccuracyBonusDays: number;
    lowAccuracyPenaltyDays: number;
    frictionPenaltyDays: number;
    lowFocusPenaltyFactor: number;
    missedRevisionPenaltyDays: number;
  };
}

export const SPACED_REPETITION_CONFIG: SpacedRepetitionConfig = {
  initialStudyIntervalDays: 1,
  initialStudyStrongIntervalDays: 3,
  minIntervalDays: 1,
  maxIntervalDays: 365,
  failedRetrievalIntervalDays: 1,
  weakRetrievalIntervalDays: 1,
  retentionThresholds: {
    failedMax: 3.9,
    weakMax: 5.9,
    moderateMax: 7.9,
    strongMin: 8.0,
    masteredMin: 9.0,
  },
  progressionMultipliers: {
    strong: 1.0,
    moderate: 1.0,
    weak: 0.5,
    failed: 0.0,
  },
  accuracyThresholds: {
    highAccuracy: 85,
    lowAccuracy: 50,
  },
  modifiers: {
    highAccuracyBonusDays: 1,
    lowAccuracyPenaltyDays: 2,
    frictionPenaltyDays: 1,
    lowFocusPenaltyFactor: 0.85,
    missedRevisionPenaltyDays: 1,
  }
};

export interface TopicEvidenceSummary {
  topicKey: string;
  subject: string;
  topicName: string;
  subTopicName?: string;
  totalSessions: number;
  studyCount: number;
  reviseCount: number;
  exerciseCount: number;
  firstStudiedAt?: number;
  lastStudiedAt?: number;
  latestSessionType?: string;
  latestRetentionScore?: number;
  averageRetentionScore: number;
  averageFocusScore: number;
  totalActiveMinutes: number;
  totalQuestionsSolved: number;
  totalErrors: number;
  accuracyRate?: number;
  retentionBand: RetentionBand;
  retrievalStreak: number;
  currentStageIndex: number;
  totalStages: number;
  isCompressed?: boolean;
  daysUntilExam?: number;
  failedRetrievalCount: number;
  hasPendingErrorCorrection?: boolean;
  lastCalculatedIntervalDays?: number;
  slippedToTomorrow?: boolean;
  history: LogItem[];
}

export interface RevisionRecommendation {
  topicKey: string;
  subject: string;
  topic: string;
  chapter?: string;
  recommendedIntervalDays: number;
  targetReviewDate: string;
  stageIndex: number;
  totalStages: number;
  isCompressed?: boolean;
  hasPendingErrorCorrection?: boolean;
  retentionBand: RetentionBand;
  confidenceScore: number;
  urgency: 'overdue' | 'due_today' | 'upcoming' | 'stable';
  daysOverdueOrUntil: number;
  retrievalStreak: number;
  latestRetentionScore: number;
  totalQuestionsSolved: number;
  logIds: string[];
  explanation: {
    primaryReason: string;
    factors: string[];
    evidenceSummary: string;
  };
}

/**
 * Strictly normalized, case-insensitive, whitespace-collapsed topic/chapter key.
 * - Eliminates duplicate entries caused by trailing spaces, casing differences, or
 *   when chapter === topic vs chapter omitted.
 * - Returns empty string if both topic and chapter are blank so nameless entries are never created.
 */
export function generateTopicKey(subject: string, topic?: string, chapter?: string): string {
  const sub = normalizeChapterKey(subject);
  const top = normalizeChapterKey(topic);
  const chap = normalizeChapterKey(chapter);

  if (!top && !chap) return '';
  const primary = top || chap;
  const secondary = chap && chap !== primary ? chap : '';
  return `${sub}::${primary}${secondary ? `::${secondary}` : ''}`;
}

export function calculateRetentionBand(
  avgRetention: number,
  latestRetention?: number,
  accuracyRate?: number,
  retrievalStreak = 0,
  totalSessions = 1,
  policy: IntervalSettings = loadLocalRevisionPolicy()
): RetentionBand {
  const latest = latestRetention !== undefined && latestRetention > 0 ? latestRetention : avgRetention;

  if (latest > 0 && latest < policy.fragileRetentionThreshold) return 'Very Weak';
  if (latest >= policy.masteryRetentionThreshold && retrievalStreak >= 3) return 'Mastered';
  if (latest >= policy.advanceRetentionThreshold || (avgRetention >= policy.advanceRetentionThreshold && retrievalStreak >= 1)) return 'Strong';
  if (latest >= policy.holdRetentionThreshold || avgRetention >= Math.max(4.5, policy.holdRetentionThreshold - 0.5)) return 'Moderate';
  if (latest >= policy.fragileRetentionThreshold || avgRetention >= policy.fragileRetentionThreshold) return 'Weak';
  return 'Very Weak';
}

export function buildTopicHistories(
  logs: LogItem[],
  policy: IntervalSettings = loadLocalRevisionPolicy()
): Map<string, TopicEvidenceSummary> {
  const map = new Map<string, TopicEvidenceSummary>();

  const seenIds = new Set<string>();
  const seenPlanIds = new Map<string, number>();
  const uniqueLogs: LogItem[] = [];

  for (const log of logs) {
    if (!log) continue;
    // Exercise and missed placeholder logs do not schedule or advance subsequent revisions
    if (log.isMissed || log.sessionType === 'Exercise') continue;
    const cleanTopic = normalizeChapterText(log.topic);
    const cleanChapter = normalizeChapterText(log.chapter);
    // Reject completely nameless records so they never spawn duplicate ghost entries
    if (!cleanTopic && !cleanChapter) continue;

    if (log.planId) {
      if (seenPlanIds.has(log.planId)) {
        const existingIdx = seenPlanIds.get(log.planId)!;
        const existing = uniqueLogs[existingIdx];
        const existingTime = (existing.activeMins || 0) + (existing.practiceMins || 0) + (existing.checkingMins || 0);
        const logTime = (log.activeMins || 0) + (log.practiceMins || 0) + (log.checkingMins || 0);
        const shouldReplace =
          (existing.isMissed && !log.isMissed) ||
          (!existing.isMissed && !log.isMissed && logTime >= existingTime) ||
          (existing.isMissed && log.isMissed && (log.timestamp || 0) >= (existing.timestamp || 0));

        if (shouldReplace) {
          uniqueLogs[existingIdx] = log;
          if (existing.id) seenIds.delete(existing.id);
          if (log.id) seenIds.add(log.id);
        }
        continue;
      }
    }

    if (log.id) {
      if (seenIds.has(log.id)) continue;
      seenIds.add(log.id);
    }

    const idx = uniqueLogs.length;
    uniqueLogs.push(log);
    if (log.planId) {
      seenPlanIds.set(log.planId, idx);
    }
  }

  const validLogs = uniqueLogs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  // Secondary topic-level index so a revision logged without a separate chapter name attaches
  // cleanly to an existing matching topic without merging distinct topics that share a chapter.
  const subjectTopicToKey = new Map<string, string>();

  for (const log of validLogs) {
    const cleanSubject = normalizeChapterText(log.subject) || 'bio';
    const cleanTopic = normalizeChapterText(log.topic) || normalizeChapterText(log.chapter);
    const cleanChapter = normalizeChapterText(log.chapter) || undefined;

    let key = generateTopicKey(cleanSubject, cleanTopic, cleanChapter);
    if (!key) continue;

    const subKey = normalizeChapterKey(cleanSubject);
    const chapKey = normalizeChapterKey(cleanChapter);
    const topKey = normalizeChapterKey(cleanTopic);

    if (!map.has(key)) {
      // Only attach when chapter is omitted or equal to topic, and an existing topic matches topKey
      if (!cleanChapter || chapKey === topKey) {
        const existingByTopic = subjectTopicToKey.get(`${subKey}::${topKey}`);
        if (existingByTopic && map.has(existingByTopic)) {
          key = existingByTopic;
        }
      }
    }

    let summary = map.get(key);

    const questionsInLog = (log.mcqCount || 0) + (log.vsaCount || 0) + (log.saCount || 0) + (log.laCount || 0);
    const errorsInLog = log.errors || 0;
    const focusTotal = (log.activeMins || 0) + (log.distractionMins || 0) + (log.recoveryMins || 0);
    const focusScore = focusTotal > 0 ? Math.round(((log.activeMins || 0) / focusTotal) * 100) : 100;

    if (!summary) {
      summary = {
        topicKey: key,
        subject: cleanSubject,
        topicName: cleanTopic,
        subTopicName: cleanChapter && normalizeChapterKey(cleanChapter) !== topKey ? cleanChapter : cleanChapter,
        totalSessions: 0,
        studyCount: 0,
        reviseCount: 0,
        exerciseCount: 0,
        firstStudiedAt: log.timestamp || Date.now(),
        lastStudiedAt: log.timestamp || Date.now(),
        latestSessionType: log.sessionType,
        latestRetentionScore: log.retentionScore,
        averageRetentionScore: log.retentionScore || 0,
        averageFocusScore: focusScore,
        totalActiveMinutes: 0,
        totalQuestionsSolved: 0,
        totalErrors: 0,
        retentionBand: 'Moderate',
        retrievalStreak: 0,
        currentStageIndex: 0,
        totalStages: policy.stages.length,
        failedRetrievalCount: 0,
        history: []
      };
      map.set(key, summary);

      if (topKey) {
        const idxKey = `${subKey}::${topKey}`;
        if (!subjectTopicToKey.has(idxKey)) {
          subjectTopicToKey.set(idxKey, key);
        }
      }
    }

    summary.totalSessions += 1;
    if (log.sessionType === 'Study') summary.studyCount += 1;
    else if (log.sessionType === 'Revise') summary.reviseCount += 1;
    else if (log.sessionType === 'Exercise') summary.exerciseCount += 1;

    summary.lastStudiedAt = log.timestamp || summary.lastStudiedAt;
    summary.latestSessionType = log.sessionType;
    if (!log.isMissed && log.retentionScore !== undefined && log.retentionScore > 0) {
      summary.latestRetentionScore = log.retentionScore;
    }

    if (!log.isMissed) {
      summary.totalActiveMinutes += (log.activeMins || 0) + (log.practiceMins || 0) + (log.checkingMins || 0);
      summary.totalQuestionsSolved += questionsInLog;
      summary.totalErrors += errorsInLog;
    }
    summary.history.push(log);
  }

  for (const summary of map.values()) {
    const scoresWithValues = summary.history
      .filter(h => !h.isMissed)
      .map(h => h.retentionScore)
      .filter((s): s is number => s !== undefined && s > 0);

    summary.averageRetentionScore =
      scoresWithValues.length > 0
        ? scoresWithValues.reduce((a, b) => a + b, 0) / scoresWithValues.length
        : summary.latestRetentionScore || 7;

    const focusScores = summary.history
      .filter(h => !h.isMissed)
      .map(h => {
        const tot = (h.activeMins || 0) + (h.distractionMins || 0) + (h.recoveryMins || 0);
        return tot > 0 ? Math.round(((h.activeMins || 0) / tot) * 100) : 100;
      });
    summary.averageFocusScore =
      focusScores.length > 0
        ? Math.round(focusScores.reduce((a, b) => a + b, 0) / focusScores.length)
        : 100;

    if (summary.totalQuestionsSolved > 0) {
      const correct = Math.max(0, summary.totalQuestionsSolved - summary.totalErrors);
      summary.accuracyRate = Math.round((correct / summary.totalQuestionsSolved) * 100);
    }

    const adaptiveResult = calculateAdaptiveInterval(summary, SPACED_REPETITION_CONFIG, policy);
    summary.retrievalStreak = adaptiveResult.retrievalStreak;
    summary.currentStageIndex = adaptiveResult.stageIndex;
    summary.totalStages = policy.stages.length;
    summary.isCompressed = adaptiveResult.isCompressed;
    summary.daysUntilExam = adaptiveResult.daysUntilExam;
    summary.hasPendingErrorCorrection = adaptiveResult.hasPendingErrorCorrection;
    summary.lastCalculatedIntervalDays = adaptiveResult.intervalDays;
    summary.slippedToTomorrow = adaptiveResult.slippedToTomorrow;

    summary.retentionBand = calculateRetentionBand(
      summary.averageRetentionScore,
      summary.latestRetentionScore,
      summary.accuracyRate,
      summary.retrievalStreak,
      summary.totalSessions,
      policy
    );
  }

  return map;
}

/**
 * Exam-Date-Aware Dynamic Spaced Repetition Engine:
 * Replays a topic's chronological Study/Revise session history against ALL fields of the
 * user's active Settings policy:
 * - `stages`, `masteryStageSkip`, `weakRetentionDropStages`, `lowRetentionResetStage`,
 *   `masteryRetentionThreshold`, `advanceRetentionThreshold`, `holdRetentionThreshold`,
 *   `fragileRetentionThreshold`, `targetExamDate`, `preExamCompressionDays`, `preExamMaxInterval`,
 *   plus `majorConceptualError` corrective review & verification.
 */
export function calculateAdaptiveInterval(
  summary: TopicEvidenceSummary,
  config: SpacedRepetitionConfig = SPACED_REPETITION_CONFIG,
  policy: IntervalSettings = loadLocalRevisionPolicy()
): {
  intervalDays: number;
  stageIndex: number;
  totalStages: number;
  dueDate: string;
  isCompressed: boolean;
  daysUntilExam: number;
  confidenceScore: number;
  retrievalStreak: number;
  hasPendingErrorCorrection: boolean;
  slippedToTomorrow?: boolean;
  factors: string[];
  primaryReason: string;
} {
  const factors: string[] = [];
  const history = summary.history || [];
  const totalStages = policy.stages.length;

  if (history.length === 0) {
    const initial = computeDynamicNextReview(0, policy.holdRetentionThreshold, policy, getLocalDateString(0));
    return {
      intervalDays: initial.nextIntervalDays || policy.stages[0] || config.initialStudyIntervalDays,
      stageIndex: initial.nextStageIndex,
      totalStages,
      dueDate: initial.dueDate,
      isCompressed: initial.isCompressed,
      daysUntilExam: initial.daysUntilExam,
      confidenceScore: 40,
      retrievalStreak: 0,
      hasPendingErrorCorrection: false,
      factors: [`Stage 1/${totalStages}`],
      primaryReason: `Stage 1 • +${initial.nextIntervalDays || policy.stages[0] || 1}d`
    };
  }

  let stageIndex = 0;
  let currentInterval = policy.stages[0] || 1;
  let streak = 0;
  let lastValidScore = policy.advanceRetentionThreshold;
  let completedReviews = 0;
  let slippedToTomorrow = false;
  let pendingErrorVerification = false;
  let lastDueDate = getLocalDateString(1);
  let lastCompressed = false;
  let lastDaysUntilExam = 500;

  for (let i = 0; i < history.length; i++) {
    const log = history[i];
    const logDateStr =
      log.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(log.dateKey)
        ? log.dateKey
        : log.timestamp
        ? getLocalDateString(0, new Date(log.timestamp))
        : getLocalDateString(0);

    if (log.isMissed) {
      const isHighMomentum =
        completedReviews >= 3 || streak >= 3 || lastValidScore >= policy.advanceRetentionThreshold;
      if (isHighMomentum) {
        slippedToTomorrow = true;
        currentInterval = 1;
      } else {
        streak = Math.max(0, streak - 1);
        stageIndex = Math.max(
          policy.lowRetentionResetStage,
          stageIndex - policy.weakRetentionDropStages
        );
        slippedToTomorrow = true;
        currentInterval = 1;
      }
      const slippedDate = addDaysToDateStr(logDateStr, 1);
      lastDueDate =
        /^\d{4}-\d{2}-\d{2}$/.test(policy.targetExamDate) && slippedDate > policy.targetExamDate
          ? policy.targetExamDate
          : slippedDate;
      continue;
    }

    slippedToTomorrow = false;
    const score = log.retentionScore ?? policy.advanceRetentionThreshold;
    const hasMajorError = Boolean(log.majorConceptualError);
    lastValidScore = score;
    if (log.sessionType === 'Revise' || i > 0) {
      completedReviews += 1;
    }

    if (i === 0) {
      if (log.sessionType === 'Revise' || score >= policy.masteryRetentionThreshold) {
        const res = computeDynamicNextReview(0, score, policy, logDateStr, {
          majorConceptualError: hasMajorError,
          pendingErrorVerification
        });
        stageIndex = res.nextStageIndex;
        currentInterval = res.nextIntervalDays;
        lastCompressed = res.isCompressed;
        lastDaysUntilExam = res.daysUntilExam;
        lastDueDate = res.dueDate;
        pendingErrorVerification = res.pendingErrorVerification;
        streak = !hasMajorError && score >= policy.advanceRetentionThreshold ? 1 : 0;
      } else {
        const baseScore =
          score < policy.holdRetentionThreshold ? score : policy.holdRetentionThreshold;
        const res = computeDynamicNextReview(0, baseScore, policy, logDateStr, {
          majorConceptualError: hasMajorError,
          pendingErrorVerification
        });
        stageIndex = res.nextStageIndex;
        currentInterval = res.nextIntervalDays;
        lastCompressed = res.isCompressed;
        lastDaysUntilExam = res.daysUntilExam;
        lastDueDate = res.dueDate;
        pendingErrorVerification = res.pendingErrorVerification;
        streak = !hasMajorError && score >= policy.advanceRetentionThreshold ? 1 : 0;
      }
    } else {
      const res = computeDynamicNextReview(stageIndex, score, policy, logDateStr, {
        majorConceptualError: hasMajorError,
        pendingErrorVerification
      });
      stageIndex = res.nextStageIndex;
      currentInterval = res.nextIntervalDays;
      lastDueDate = res.dueDate;
      lastCompressed = res.isCompressed;
      lastDaysUntilExam = res.daysUntilExam;
      pendingErrorVerification = res.pendingErrorVerification;

      if (hasMajorError) {
        streak = 0;
      } else if (score >= policy.advanceRetentionThreshold) {
        streak += 1;
      } else if (score < policy.holdRetentionThreshold) {
        streak = score < policy.fragileRetentionThreshold ? 0 : Math.max(0, streak - 1);
      }
    }
  }

  const finalInterval = lastDaysUntilExam <= 0 ? Math.max(0, Math.round(currentInterval)) : Math.max(1, Math.round(currentInterval));
  const latestLog = history[history.length - 1];

  let primaryReason = `Stage ${stageIndex + 1}/${totalStages} • +${finalInterval}d`;
  if (latestLog.isMissed) {
    primaryReason = `Rescheduled • +1d`;
    factors.push('Missed session slipped to tomorrow.');
  } else if (pendingErrorVerification) {
    primaryReason = `Corrective Review • +${finalInterval}d`;
    factors.push('Major conceptual error flagged — corrective verification required before mastery advance.');
  } else if (lastCompressed) {
    factors.push(`Pre-exam window (${lastDaysUntilExam}d left)`);
  }

  let confidence = Math.min(85, 40 + history.length * 12);
  if (summary.totalQuestionsSolved >= 5) confidence = Math.min(100, confidence + 10);
  if (latestLog.retentionScore !== undefined) confidence = Math.min(100, confidence + 5);
  if (pendingErrorVerification) confidence = Math.min(confidence, 65);

  return {
    intervalDays: finalInterval,
    stageIndex,
    totalStages,
    dueDate: lastDueDate,
    isCompressed: lastCompressed,
    daysUntilExam: lastDaysUntilExam,
    confidenceScore: confidence,
    retrievalStreak: streak,
    hasPendingErrorCorrection: pendingErrorVerification,
    slippedToTomorrow,
    factors,
    primaryReason
  };
}

export function generateAdaptiveRecommendations(
  logs: LogItem[],
  referenceDateStr?: string,
  policy: IntervalSettings = loadLocalRevisionPolicy()
): RevisionRecommendation[] {
  const refDateStr = referenceDateStr || getLocalDateString(0);
  const refDate = new Date(`${refDateStr}T00:00:00`);
  const topicHistories = buildTopicHistories(logs, policy);
  const recommendations: RevisionRecommendation[] = [];

  for (const summary of topicHistories.values()) {
    const {
      intervalDays,
      stageIndex,
      totalStages,
      dueDate,
      isCompressed,
      hasPendingErrorCorrection,
      confidenceScore,
      retrievalStreak,
      factors,
      primaryReason
    } = calculateAdaptiveInterval(summary, SPACED_REPETITION_CONFIG, policy);

    const targetDate = new Date(`${dueDate}T00:00:00`);
    const diffTime = targetDate.getTime() - refDate.getTime();
    const daysOverdueOrUntil = Math.round(diffTime / (1000 * 60 * 60 * 24));

    let urgency: 'overdue' | 'due_today' | 'upcoming' | 'stable';
    if (daysOverdueOrUntil < 0) {
      urgency = 'overdue';
    } else if (daysOverdueOrUntil === 0) {
      urgency = 'due_today';
    } else if (daysOverdueOrUntil <= 2) {
      urgency = 'upcoming';
    } else {
      urgency = 'stable';
    }

    const evidenceSummary = `${summary.totalSessions} sessions • S${stageIndex + 1}/${totalStages} • R ${summary.averageRetentionScore.toFixed(1)}/10`;

    recommendations.push({
      topicKey: summary.topicKey,
      subject: summary.subject,
      topic: summary.topicName,
      chapter: summary.subTopicName,
      recommendedIntervalDays: intervalDays,
      targetReviewDate: dueDate,
      stageIndex,
      totalStages,
      isCompressed,
      hasPendingErrorCorrection,
      retentionBand: summary.retentionBand,
      confidenceScore,
      urgency,
      daysOverdueOrUntil,
      retrievalStreak,
      latestRetentionScore: summary.latestRetentionScore ?? Math.round(summary.averageRetentionScore),
      totalQuestionsSolved: summary.totalQuestionsSolved,
      logIds: summary.history.map(h => h.id).filter(Boolean),
      explanation: {
        primaryReason,
        factors,
        evidenceSummary
      }
    });
  }

  return recommendations.sort((a, b) => a.daysOverdueOrUntil - b.daysOverdueOrUntil);
}
