import { nanoid } from 'nanoid';
import {
  db,
  auth,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  deleteDoc,
  writeBatch,
  query,
  where,
  orderBy,
  limit as limitQuery,
  serverTimestamp
} from '../firebase';
import {
  DailyChatMessage,
  DailyChatThread,
  ChatOperationRecord,
  LogItem,
  PlanItem,
  getLocalDateString,
  getTotalStudyTime,
  deduplicateLogs,
  SessionMode
} from '../types';
import { cleanUndefined, handleFirestoreError, OperationType } from './dbService';
import {
  createStudySession,
  createPlannedSession,
  updateSession,
  updatePlannedSession,
  scheduleAdaptiveRevisionToPlan,
  normalizeSubjectKey,
  CreatePlanInput,
  CreateSessionInput
} from './axionActionService';
import { buildRevisionTopicGroups } from './revisionService';
import { getIntervalSettings, getDaysUntilExam } from './settingsService';
import { parseNaturalDate } from '../utils/dateParser';
import { generateWithGemini, sendChatMessage } from '../lib/gemini';
import { addDaysToDateStr } from '../lib/revision/policy';

export { generateWithGemini, sendChatMessage };

export type ChatContextMode = 'minimal' | 'overview' | 'filtered' | 'full';

export interface ChatDateRangeFilter {
  startDate: string; // YYYY-MM-DD inclusive
  endDate: string;   // YYYY-MM-DD inclusive
  label: string;
}

export interface ChatContextFilter {
  mode: ChatContextMode;
  dateRange: ChatDateRangeFilter | null;
  subjects: string[] | null;
  topicKeywords: string[] | null;
  includeRevisionQueue?: boolean;
}

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

function formatYMD(year: number, month1Based: number, day: number): string {
  return `${year}-${String(month1Based).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getLastDayOfMonth(year: number, month1Based: number): number {
  return new Date(year, month1Based, 0).getDate();
}

function getStartOfCalendarWeekMonday(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const day = dt.getDay(); // 0=Sun, 1=Mon, ...
  const diffToMonday = day === 0 ? -6 : 1 - day;
  return addDaysToDateStr(dateStr, diffToMonday);
}

/**
 * Extracts an exact calendar date range filter from natural language time expressions
 * (e.g., "this week", "last week", "week", "past 10 days", "this month", "yesterday", "in Nov").
 */
export function parseChatDateRangeFilter(
  text: string,
  todayStr: string = getLocalDateString(0)
): ChatDateRangeFilter | null {
  const lower = text.toLowerCase();

  // Explicit all-time cues bypass date filtering so full history is sent
  if (
    /\b(all[\s-]time|entire\s+history|complete\s+history|full\s+history|whole\s+history|lifetime|from\s+the\s+beginning|ever\s+(studied|logged|done|solved|revised))\b/i.test(
      lower
    )
  ) {
    return null;
  }

  const [currYear, currMonth] = todayStr.split('-').map(Number);

  // 1. Explicit ISO date(s) YYYY-MM-DD
  const isoMatches = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/g);
  if (isoMatches && isoMatches.length > 0) {
    const sorted = [...isoMatches].sort();
    const startDate = sorted[0];
    const endDate = sorted[sorted.length - 1];
    return {
      startDate,
      endDate,
      label: startDate === endDate ? startDate : `${startDate} to ${endDate}`
    };
  }

  // 2. "last/past N days" or "N days"
  const nDaysMatch = lower.match(/\b(?:last|past|previous|in\s+the\s+last|in\s+the\s+past)?\s*(\d{1,3})\s*days?\b/);
  if (nDaysMatch) {
    const n = Math.max(1, Math.min(365, parseInt(nDaysMatch[1], 10)));
    return {
      startDate: addDaysToDateStr(todayStr, -(n - 1)),
      endDate: todayStr,
      label: `Last ${n} days`
    };
  }

  if (/\b(past|last)\s+(few|several)\s+days\b/i.test(lower)) {
    return {
      startDate: addDaysToDateStr(todayStr, -4),
      endDate: todayStr,
      label: 'Last 5 days'
    };
  }

  if (/\b(couple\s+of\s+days|past\s+2\s+days|last\s+2\s+days)\b/i.test(lower)) {
    return {
      startDate: addDaysToDateStr(todayStr, -1),
      endDate: todayStr,
      label: 'Last 2 days'
    };
  }

  // 3. Multi-week / fortnight
  const nWeeksMatch = lower.match(/\b(?:last|past|previous)?\s*(\d{1,2})\s*weeks?\b/);
  if (nWeeksMatch) {
    const n = Math.max(1, Math.min(52, parseInt(nWeeksMatch[1], 10)));
    return {
      startDate: addDaysToDateStr(todayStr, -(n * 7 - 1)),
      endDate: todayStr,
      label: `Last ${n} week${n > 1 ? 's' : ''}`
    };
  }

  if (/\bfortnight\b/i.test(lower)) {
    return {
      startDate: addDaysToDateStr(todayStr, -13),
      endDate: todayStr,
      label: 'Last 14 days'
    };
  }

  // 4. Last week / previous week -> prior Mon..Sun
  if (/\b(last|previous|prev)\s+week\b/i.test(lower)) {
    const thisMon = getStartOfCalendarWeekMonday(todayStr);
    const prevMon = addDaysToDateStr(thisMon, -7);
    const prevSun = addDaysToDateStr(thisMon, -1);
    return {
      startDate: prevMon,
      endDate: prevSun,
      label: `Last week (${prevMon} to ${prevSun})`
    };
  }

  // 5. This week -> current Mon..today
  if (/\bthis\s+week\b/i.test(lower)) {
    const thisMon = getStartOfCalendarWeekMonday(todayStr);
    return {
      startDate: thisMon,
      endDate: todayStr,
      label: `This week (${thisMon} to ${todayStr})`
    };
  }

  // 6. General week / weekly / past week / a week -> rolling 7 days
  if (/\b(week|weekly|7d|past\s+week|a\s+week)\b/i.test(lower)) {
    return {
      startDate: addDaysToDateStr(todayStr, -6),
      endDate: todayStr,
      label: 'Last 7 days'
    };
  }

  // 7. Multi-month
  const nMonthsMatch = lower.match(/\b(?:last|past|previous)?\s*(\d{1,2})\s*months?\b/);
  if (nMonthsMatch) {
    const n = Math.max(1, Math.min(24, parseInt(nMonthsMatch[1], 10)));
    return {
      startDate: addDaysToDateStr(todayStr, -(n * 30 - 1)),
      endDate: todayStr,
      label: `Last ${n} month${n > 1 ? 's' : ''}`
    };
  }

  // 8. Last month / previous month
  if (/\b(last|previous|prev)\s+month\b/i.test(lower)) {
    const y = currMonth === 1 ? currYear - 1 : currYear;
    const m = currMonth === 1 ? 12 : currMonth - 1;
    const startDate = formatYMD(y, m, 1);
    const endDate = formatYMD(y, m, getLastDayOfMonth(y, m));
    return { startDate, endDate, label: `Last month (${startDate} to ${endDate})` };
  }

  // 9. This month
  if (/\bthis\s+month\b/i.test(lower)) {
    const startDate = formatYMD(currYear, currMonth, 1);
    return { startDate, endDate: todayStr, label: `This month (${startDate} to ${todayStr})` };
  }

  // 10. General month / monthly -> rolling 30 days
  if (/\b(month|monthly|30d|past\s+month|a\s+month)\b/i.test(lower)) {
    return {
      startDate: addDaysToDateStr(todayStr, -29),
      endDate: todayStr,
      label: 'Last 30 days'
    };
  }

  // 11. Yesterday / Today
  if (/\byesterday\b/i.test(lower)) {
    const yest = addDaysToDateStr(todayStr, -1);
    return { startDate: yest, endDate: yest, label: `Yesterday (${yest})` };
  }

  if (/\btoday(?:'s)?\b/i.test(lower)) {
    return { startDate: todayStr, endDate: todayStr, label: `Today (${todayStr})` };
  }

  // 12. Specific Month (+ optional Day or Year), e.g., "in November", "Dec 5", "5 Dec", "Oct 2026"
  const monthDayMatch = lower.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(20\d{2}))?\b/
  );
  if (monthDayMatch) {
    const m = MONTH_NAME_MAP[monthDayMatch[1]];
    const d = parseInt(monthDayMatch[2], 10);
    const y = monthDayMatch[3] ? parseInt(monthDayMatch[3], 10) : m > currMonth ? currYear - 1 : currYear;
    if (m && d >= 1 && d <= getLastDayOfMonth(y, m)) {
      const exact = formatYMD(y, m, d);
      return { startDate: exact, endDate: exact, label: exact };
    }
  }

  const dayMonthMatch = lower.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s*,?\s*(20\d{2}))?\b/
  );
  if (dayMonthMatch) {
    const d = parseInt(dayMonthMatch[1], 10);
    const m = MONTH_NAME_MAP[dayMonthMatch[2]];
    const y = dayMonthMatch[3] ? parseInt(dayMonthMatch[3], 10) : m > currMonth ? currYear - 1 : currYear;
    if (m && d >= 1 && d <= getLastDayOfMonth(y, m)) {
      const exact = formatYMD(y, m, d);
      return { startDate: exact, endDate: exact, label: exact };
    }
  }

  const namedMonthMatch = lower.match(
    /\b(?:in|during|for|from|of)?\s*(january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)(?:\s+(20\d{2}))?\b/
  );
  if (namedMonthMatch) {
    const m = MONTH_NAME_MAP[namedMonthMatch[1]];
    if (m) {
      const y = namedMonthMatch[2]
        ? parseInt(namedMonthMatch[2], 10)
        : m > currMonth
        ? currYear - 1
        : currYear;
      const startDate = formatYMD(y, m, 1);
      const endDate = formatYMD(y, m, getLastDayOfMonth(y, m));
      return { startDate, endDate, label: `${namedMonthMatch[1].toUpperCase()} ${y}` };
    }
  }

  // 13. This year / last year
  if (/\bthis\s+year\b/i.test(lower)) {
    return { startDate: `${currYear}-01-01`, endDate: todayStr, label: `This year (${currYear})` };
  }
  if (/\blast\s+year\b/i.test(lower)) {
    const py = currYear - 1;
    return { startDate: `${py}-01-01`, endDate: `${py}-12-31`, label: `Last year (${py})` };
  }

  return null;
}

function parseChatSubjectFilter(text: string, logs: LogItem[] = []): string[] | null {
  const lower = text.toLowerCase();
  if (/\b(all\s+subjects|every\s+subject|across\s+subjects)\b/i.test(lower)) return null;

  const matched = new Set<string>();
  if (/\b(physics|phys|phy)\b/i.test(lower)) matched.add('phys');
  if (/\b(chemistry|chem)\b/i.test(lower)) matched.add('chem');
  if (/\b(mathematics|maths|math)\b/i.test(lower)) matched.add('math');
  if (/\b(biology|bio)\b/i.test(lower)) matched.add('bio');

  // Detect any custom subject keys present in logs
  for (const l of logs) {
    const sub = (l.subject || '').trim().toLowerCase();
    if (sub && sub.length >= 3 && !['phys', 'chem', 'math', 'bio'].includes(sub)) {
      const escaped = sub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
        matched.add(sub);
      }
    }
  }

  return matched.size > 0 && matched.size <= 2 ? Array.from(matched) : null;
}

function parseChatTopicFilter(text: string, logs: LogItem[] = []): string[] | null {
  const lower = text.toLowerCase();
  if (/\b(all\s+chapters|all\s+topics|every\s+chapter|every\s+topic)\b/i.test(lower)) return null;

  const matched = new Set<string>();
  for (const l of logs) {
    const chap = (l.chapter || '').trim().toLowerCase();
    const top = (l.topic || '').trim().toLowerCase();
    if (chap.length >= 4 && lower.includes(chap)) matched.add(chap);
    if (top.length >= 4 && lower.includes(top)) matched.add(top);
  }
  return matched.size > 0 && matched.size <= 5 ? Array.from(matched) : null;
}

/**
 * Selects the minimum context tier AND exact data filters (date window, subject, chapter/topic)
 * needed for the user's message:
 * - 'minimal': Greetings, acknowledgments, or pure general concept Q&A (0 study logs sent).
 * - 'overview': Simple planning/logging commands without history lookup (today's plan + due revisions only).
 * - 'filtered': Queries mentioning a specific time window (e.g. "week", "yesterday", "this month"),
 *               subject, or chapter/topic -> sends ONLY matching study logs.
 * - 'full': All-time / complete history / broad analytics queries with no narrow scope.
 */
export function selectChatContextFilter(
  userMsg: string,
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [],
  logs: LogItem[] = [],
  todayStr: string = getLocalDateString(0)
): ChatContextFilter {
  const trimmed = userMsg.trim();
  if (!trimmed) {
    return { mode: 'minimal', dateRange: null, subjects: null, topicKeywords: null };
  }

  // 1. Pure greetings / thanks / quick acknowledgments -> always minimal (0 study logs)
  if (
    /^(hi+|hello+|hey+|yo+|hola|namaste|sup|good\s+(morning|afternoon|evening|night)|how\s+are\s+you|what'?s\s+up|thanks|thank\s+you|thx|ok(ay)?|cool|nice|great|awesome|got\s+it|sure|bye|goodbye)[!.,?\s]*$/i.test(
      trimmed
    )
  ) {
    return { mode: 'minimal', dateRange: null, subjects: null, topicKeywords: null };
  }

  const hasPersonalOrWorkspaceRef =
    /\b(my|me|i|i've|i'm|did\s+i|have\s+i|was\s+i|am\s+i|logged|log\s|plan\s|planned|schedule|scheduled|task|tasks|session|sessions|history|record|records|tracker|revision\s+queue|overdue|due\s+today|streak|mcq|mcqs|retention|focus|accuracy|progress|stats|statistics|report|summary|summarize|analyse|analyze|weak|strong|missed|yesterday|last\s+week|this\s+week|this\s+month|last\s+month|week|weekly|month|monthly|all[\s-]time|how\s+many|how\s+much|how\s+long|when\s+did|today's|today)\b/i.test(
      trimmed
    );

  // 2. Pure academic/concept question with no personal/workspace reference -> minimal
  const isPureConceptQuery =
    /^(explain|define|what\s+is|what\s+are|why\s+does|why\s+do|how\s+does|how\s+do|derive|formula\s+for|difference\s+between|diagram\s+of|draw\s+a\s+diagram|compare|solve)\b/i.test(
      trimmed
    );
  if (isPureConceptQuery && !hasPersonalOrWorkspaceRef) {
    return { mode: 'minimal', dateRange: null, subjects: null, topicKeywords: null };
  }

  const dateRange = parseChatDateRangeFilter(trimmed, todayStr);
  const subjects = parseChatSubjectFilter(trimmed, logs);
  const topicKeywords = parseChatTopicFilter(trimmed, logs);
  const mentionsRevision = /\b(revise|revision|revisions|due|overdue|spaced|interval|stage|queue)\b/i.test(trimmed);

  // Check if message is strictly a write/planning command (e.g. "add 45m physics optics today")
  const isPureCommand =
    /^(add|create|plan|schedule|log|record|put|set)\b/i.test(trimmed) &&
    !/\b(summary|summarize|report|how\s+many|how\s+much|how\s+long|show|list|what\s+did|did\s+i|have\s+i|analyze|analyse|stats|history|progress|weak|strong)\b/i.test(
      trimmed
    );
  if (isPureCommand) {
    return {
      mode: 'overview',
      dateRange: null,
      subjects,
      topicKeywords: null,
      includeRevisionQueue: mentionsRevision
    };
  }

  const wantsHistoryOrData =
    /\b(history|logged|logs|past|previous|last\s+time|when\s+did|have\s+i|did\s+i|how\s+many|how\s+much|how\s+long|total|all[\s-]time|ever|since|before|between|yesterday|week|weekly|month|monthly|year|mcq|mcqs|question|questions|retention|focus|accuracy|error|errors|mistake|mistakes|weak|strong|struggl|summary|summarize|analyse|analyze|report|stats|statistics|progress|streak|compare|trend|timeline|chapter|chapters|topic|topics|studied|revised|practiced|exercise|missed|show\s+me|what\s+did)\b/i.test(
      trimmed
    );

  // 3. Explicit narrow filter (date window like "week"/"this week"/"yesterday"/"this month", subject, or chapter/topic)
  if ((dateRange || topicKeywords || (subjects && hasPersonalOrWorkspaceRef)) && (wantsHistoryOrData || Boolean(dateRange) || Boolean(topicKeywords))) {
    // If the user only said "today" for planning/tasks without data/history cues, use overview
    if (
      dateRange &&
      dateRange.startDate === todayStr &&
      dateRange.endDate === todayStr &&
      !wantsHistoryOrData &&
      !topicKeywords
    ) {
      return {
        mode: 'overview',
        dateRange: null,
        subjects,
        topicKeywords: null,
        includeRevisionQueue: true
      };
    }

    return {
      mode: 'filtered',
      dateRange,
      subjects,
      topicKeywords,
      includeRevisionQueue: mentionsRevision || Boolean(topicKeywords)
    };
  }

  // 4. Explicit broad history/analytics query with no narrow filter -> full history
  if (wantsHistoryOrData) {
    return {
      mode: 'full',
      dateRange: null,
      subjects: null,
      topicKeywords: null,
      includeRevisionQueue: true
    };
  }

  // 5. Short follow-up inheriting previous turn's filter (e.g. "And chemistry?", "What about last week?")
  const isShortFollowUp =
    trimmed.length <= 65 &&
    /^(and|what\s+about|how\s+about|same\s+for|also|more\s+on|now\s+for)\b/i.test(trimmed);
  if (isShortFollowUp && recentMessages.length > 0) {
    const lastUserMsg = [...recentMessages].reverse().find(m => m.role === 'user');
    if (lastUserMsg) {
      const prevFilter = selectChatContextFilter(lastUserMsg.content, [], logs, todayStr);
      if (prevFilter.mode === 'filtered' || prevFilter.mode === 'full') {
        const mergedDate = dateRange ?? prevFilter.dateRange;
        const mergedSubjects = subjects ?? prevFilter.subjects;
        const mergedTopics = topicKeywords ?? prevFilter.topicKeywords;
        const nextMode: ChatContextMode =
          mergedDate || mergedSubjects || mergedTopics ? 'filtered' : 'full';
        return {
          mode: nextMode,
          dateRange: mergedDate,
          subjects: mergedSubjects,
          topicKeywords: mergedTopics,
          includeRevisionQueue: prevFilter.includeRevisionQueue || mentionsRevision
        };
      }
    }
  }

  // 6. Other workspace/planning mentions -> compact overview
  if (hasPersonalOrWorkspaceRef || mentionsRevision) {
    return {
      mode: 'overview',
      dateRange: null,
      subjects,
      topicKeywords: null,
      includeRevisionQueue: true
    };
  }

  return { mode: 'minimal', dateRange: null, subjects: null, topicKeywords: null };
}

export function selectChatContextMode(
  userMsg: string,
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [],
  logs: LogItem[] = []
): ChatContextMode {
  return selectChatContextFilter(userMsg, recentMessages, logs).mode;
}

/**
 * Compact overview context (~1-2 KB) for planning/logging/today queries without full session timeline.
 */
export function buildWorkspaceOverviewContext(
  logs: LogItem[],
  plan: PlanItem[],
  todayStr: string
): string {
  const deduped = deduplicateLogs(logs || []);
  const policy = getIntervalSettings();
  const daysUntilExam = getDaysUntilExam(policy.targetExamDate, todayStr);

  const planLines = (plan || []).map(
    p => `- [${p.subject.toUpperCase()}] ${p.topic} (${p.sessionType}, ${p.targetMins}m, ${p.status})`
  );
  const revGroups = buildRevisionTopicGroups(deduped, plan, todayStr).slice(0, 15);
  const dueRevLines = revGroups.map(
    g => `- [${g.urgency}] [${g.subject.toUpperCase()}] ${g.topic} (S${g.stageIndex + 1}/${g.totalStages}, due:${g.nextReviewDate})`
  );

  return `Active Exam Policy: Target=${policy.targetExamDate} (${daysUntilExam}d left) | ${policy.stages.length} stages [${policy.stages.join(',')}]
Today's Plan (${todayStr}):
${planLines.length > 0 ? planLines.join('\n') : 'None'}

Top Due Revisions (Study & Revise only; Exercise excluded):
${dueRevLines.length > 0 ? dueRevLines.join('\n') : 'None'}`;
}

function getLogDateKey(l: LogItem, fallbackDateStr: string): string {
  if (l.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(l.dateKey)) return l.dateKey;
  if (l.timestamp) return getLocalDateString(0, new Date(l.timestamp));
  return fallbackDateStr;
}

/**
 * Builds a filtered or complete session context snapshot.
 * When `filter` has a dateRange (e.g. "Last 7 days"), subject(s), or chapter/topic keywords,
 * ONLY logs matching those criteria are serialized and transmitted to Gemini.
 */
export function buildFilteredSessionContext(
  logs: LogItem[],
  plan: PlanItem[],
  todayStr: string,
  filter: ChatContextFilter
): string {
  const allDeduped = deduplicateLogs(logs || []).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  const policy = getIntervalSettings();
  const daysUntilExam = getDaysUntilExam(policy.targetExamDate, todayStr);

  // Apply exact date, subject, and chapter/topic filters BEFORE building any summary or timeline
  const matchedLogs = allDeduped.filter(l => {
    if (filter.dateRange) {
      const dk = getLogDateKey(l, todayStr);
      if (dk < filter.dateRange.startDate || dk > filter.dateRange.endDate) return false;
    }
    if (filter.subjects && filter.subjects.length > 0) {
      const sub = (l.subject || '').trim().toLowerCase();
      if (!filter.subjects.includes(sub)) return false;
    }
    if (filter.topicKeywords && filter.topicKeywords.length > 0) {
      const chap = (l.chapter || '').trim().toLowerCase();
      const top = (l.topic || '').trim().toLowerCase();
      const matchesTopic = filter.topicKeywords.some(
        kw => chap.includes(kw) || top.includes(kw) || kw.includes(chap) && chap.length >= 4
      );
      if (!matchesTopic) return false;
    }
    return true;
  });

  const activeLogs = matchedLogs.filter(l => !l.isMissed);

  let totalMins = 0;
  let totalQuestions = 0;
  let totalErrors = 0;
  let retentionSum = 0;
  let retentionCount = 0;

  const subjectMap = new Map<
    string,
    { sessions: number; mins: number; questions: number; errors: number; rSum: number; rCount: number }
  >();
  const chapterMap = new Map<
    string,
    {
      subject: string;
      topic: string;
      chapter?: string;
      sessions: number;
      modes: Set<string>;
      mins: number;
      questions: number;
      errors: number;
      rSum: number;
      rCount: number;
      lastDate: string;
      nextReviewDate?: string;
    }
  >();

  for (const l of activeLogs) {
    const mins = getTotalStudyTime(l);
    const qs =
      (l.mcqCount || 0) + (l.vsaCount || 0) + (l.saCount || 0) + (l.laCount || 0) ||
      (l.questionsAttempted || 0);
    const errs = l.errors || 0;
    const isEx = l.sessionType === 'Exercise';
    const rScore = !isEx && typeof l.retentionScore === 'number' && l.retentionScore > 0 ? l.retentionScore : undefined;
    const dateKey = getLogDateKey(l, todayStr);

    totalMins += mins;
    totalQuestions += qs;
    totalErrors += errs;
    if (rScore !== undefined) {
      retentionSum += rScore;
      retentionCount += 1;
    }

    const subKey = (l.subject || 'other').toLowerCase();
    const subStats = subjectMap.get(subKey) || {
      sessions: 0,
      mins: 0,
      questions: 0,
      errors: 0,
      rSum: 0,
      rCount: 0
    };
    subStats.sessions += 1;
    subStats.mins += mins;
    subStats.questions += qs;
    subStats.errors += errs;
    if (rScore !== undefined) {
      subStats.rSum += rScore;
      subStats.rCount += 1;
    }
    subjectMap.set(subKey, subStats);

    const cleanTopic = (l.topic || l.chapter || 'General').trim();
    const cleanChap = (l.chapter || '').trim();
    const cKey = `${subKey}::${cleanTopic.toLowerCase()}`;
    const existingChap = chapterMap.get(cKey);
    if (!existingChap) {
      chapterMap.set(cKey, {
        subject: subKey.toUpperCase(),
        topic: cleanTopic,
        chapter: cleanChap && cleanChap.toLowerCase() !== cleanTopic.toLowerCase() ? cleanChap : undefined,
        sessions: 1,
        modes: new Set([l.sessionType || 'Study']),
        mins,
        questions: qs,
        errors: errs,
        rSum: rScore ?? 0,
        rCount: rScore !== undefined ? 1 : 0,
        lastDate: dateKey,
        nextReviewDate: !isEx ? l.nextReviewDate : undefined
      });
    } else {
      existingChap.sessions += 1;
      existingChap.modes.add(l.sessionType || 'Study');
      existingChap.mins += mins;
      existingChap.questions += qs;
      existingChap.errors += errs;
      if (rScore !== undefined) {
        existingChap.rSum += rScore;
        existingChap.rCount += 1;
      }
      if (dateKey > existingChap.lastDate) existingChap.lastDate = dateKey;
      if (!existingChap.nextReviewDate && !isEx && l.nextReviewDate) {
        existingChap.nextReviewDate = l.nextReviewDate;
      }
    }
  }

  const subjectLines = Array.from(subjectMap.entries()).map(([sub, s]) => {
    const avgR = s.rCount > 0 ? ` | avgR:${(s.rSum / s.rCount).toFixed(1)}/10` : '';
    return `- ${sub.toUpperCase()}: ${s.sessions} sessions, ${s.mins}m, ${s.questions} Qs (${s.errors} err)${avgR}`;
  });

  const chapterLines = Array.from(chapterMap.values())
    .sort((a, b) => b.lastDate.localeCompare(a.lastDate))
    .map(c => {
      const chapLabel = c.chapter ? ` (${c.chapter})` : '';
      const avgR = c.rCount > 0 ? ` avgR:${(c.rSum / c.rCount).toFixed(1)}/10` : '';
      const due = c.nextReviewDate ? ` due:${c.nextReviewDate}` : '';
      return `- [${c.subject}] ${c.topic}${chapLabel}: ${c.sessions}x [${Array.from(c.modes).join('/')}], ${c.mins}m, ${c.questions}Q/${c.errors}E${avgR}, last:${c.lastDate}${due}`;
    });

  const MAX_TIMELINE_SESSIONS = 120;
  const timelinePool = matchedLogs.slice(0, MAX_TIMELINE_SESSIONS);
  const includeNotes = timelinePool.length <= 120;
  const timelineLines = timelinePool.map(l => {
    const dateKey = getLogDateKey(l, todayStr);
    const sub = (l.subject || 'other').toUpperCase();
    const mode = l.sessionType || 'Study';
    const title = (l.topic || l.chapter || 'General').trim();
    const chap = l.chapter && l.chapter.trim().toLowerCase() !== title.toLowerCase() ? ` (${l.chapter.trim()})` : '';
    if (l.isMissed) {
      return `${dateKey}|${sub}|${mode}|${title}${chap}|MISSED`;
    }
    const mins = getTotalStudyTime(l);
    const qs =
      (l.mcqCount || 0) + (l.vsaCount || 0) + (l.saCount || 0) + (l.laCount || 0) ||
      (l.questionsAttempted || 0);
    const errs = l.errors || 0;
    const parts = [dateKey, sub, mode, `${title}${chap}`, `${mins}m`];
    if (qs > 0 || errs > 0) parts.push(`${qs}Q/${errs}E`);
    if (mode !== 'Exercise' && l.retentionScore) parts.push(`R:${l.retentionScore}/10`);
    if (l.startPage && l.endPage) parts.push(`p.${l.startPage}-${l.endPage}`);
    if (includeNotes && l.notes && l.notes.trim()) parts.push(`"${l.notes.trim().slice(0, 48)}"`);
    if (includeNotes && l.frictionAnalysis && l.frictionAnalysis.trim()) {
      parts.push(`errNote:"${l.frictionAnalysis.trim().slice(0, 48)}"`);
    }
    return parts.join('|');
  });

  const scopeParts: string[] = [];
  if (filter.dateRange) {
    scopeParts.push(`Date=${filter.dateRange.label} (${filter.dateRange.startDate}..${filter.dateRange.endDate})`);
  } else {
    scopeParts.push('Date=All-Time');
  }
  if (filter.subjects && filter.subjects.length > 0) {
    scopeParts.push(`Subjects=${filter.subjects.map(s => s.toUpperCase()).join(',')}`);
  }
  if (filter.topicKeywords && filter.topicKeywords.length > 0) {
    scopeParts.push(`Topics=${filter.topicKeywords.join(', ')}`);
  }

  const sections: string[] = [
    `Data Scope: ${scopeParts.join(' | ')} (${matchedLogs.length} matching sessions out of ${allDeduped.length} total logged)`,
    `Active Policy: Exam=${policy.targetExamDate} (${daysUntilExam}d left) | ${policy.stages.length} Stages=[${policy.stages.join(',')}] | Mastery>=${policy.masteryRetentionThreshold} (+${policy.masteryStageSkip} stages, ${policy.highRetentionMultiplier}x) | Advance>=${policy.advanceRetentionThreshold} | Hold>=${policy.holdRetentionThreshold} | Fragile<=${policy.fragileRetentionThreshold} (reset S${policy.lowRetentionResetStage + 1}, weak drop -${policy.weakRetentionDropStages}) | FinalStretch=${policy.preExamCompressionDays}d (max ${policy.preExamMaxInterval}d)`
  ];

  if (!filter.dateRange || filter.dateRange.endDate >= todayStr) {
    const planLines = (plan || []).map(
      p => `- [${p.subject.toUpperCase()}] ${p.topic} (${p.sessionType}, ${p.targetMins}m, ${p.status})`
    );
    sections.push(`Today's Plan (${todayStr}):\n${planLines.length > 0 ? planLines.join('\n') : 'None'}`);
  }

  sections.push(
    `Scope Summary (${activeLogs.length} active, ${matchedLogs.length} total in scope):\n- Time: ${totalMins}m (${(totalMins / 60).toFixed(1)}h) | Qs: ${totalQuestions} (${totalErrors} err) | AvgR: ${retentionCount > 0 ? `${(retentionSum / retentionCount).toFixed(1)}/10` : 'N/A'}\n${subjectLines.length > 0 ? subjectLines.join('\n') : 'No sessions logged in this scope.'}`
  );

  if (filter.includeRevisionQueue !== false) {
    const revGroups = buildRevisionTopicGroups(allDeduped, plan, todayStr).filter(g => {
      if (filter.subjects && filter.subjects.length > 0 && !filter.subjects.includes(g.subject.toLowerCase())) {
        return false;
      }
      if (filter.topicKeywords && filter.topicKeywords.length > 0) {
        const t = g.topic.toLowerCase();
        const c = (g.chapter || '').toLowerCase();
        if (!filter.topicKeywords.some(kw => t.includes(kw) || c.includes(kw))) return false;
      }
      return true;
    });
    const dueRevLines = revGroups.slice(0, 25).map(
      g => `- [${g.urgency}] [${g.subject.toUpperCase()}] ${g.topic} (S${g.stageIndex + 1}/${g.totalStages}, +${g.intervalDays}d, due:${g.nextReviewDate})`
    );
    sections.push(
      `Revision Queue (Study & Revise only; Exercise excluded):\n${dueRevLines.length > 0 ? dueRevLines.join('\n') : 'None'}`
    );
  }

  if (chapterLines.length > 0) {
    sections.push(`Chapters in Scope (${chapterLines.length}):\n${chapterLines.join('\n')}`);
  }

  const timelineHeading =
    matchedLogs.length > MAX_TIMELINE_SESSIONS
      ? `Sessions in Scope (latest ${timelinePool.length} of ${matchedLogs.length}, newest first)`
      : `Sessions in Scope (${timelineLines.length} sessions, newest first)`;

  sections.push(
    `${timelineHeading}:\n${timelineLines.length > 0 ? timelineLines.join('\n') : 'None'}`
  );

  return sections.join('\n\n');
}

/**
 * Full all-time session history context wrapper.
 */
export function buildCompleteSessionHistoryContext(
  logs: LogItem[],
  plan: PlanItem[],
  todayStr: string
): string {
  return buildFilteredSessionContext(logs, plan, todayStr, {
    mode: 'full',
    dateRange: null,
    subjects: null,
    topicKeywords: null,
    includeRevisionQueue: true
  });
}

/**
 * Queries the user's active Firestore data (plans, logs, and revisionQueue)
 * and returns a structured JSON context string for real-time AI grounding.
 */
export async function getWorkspaceContext(uid: string, todayStr: string): Promise<string> {
  if (!uid) {
    return JSON.stringify({
      today: todayStr,
      todaysTasks: [],
      dueRevisions: [],
      recentStudyHistory: []
    });
  }

  let plans: any[] = [];
  let recentLogs: any[] = [];
  let dueRevisions: any[] = [];

  try {
    const plansSnap = await getDocs(
      query(collection(db, `users/${uid}/plans`), where('date', '==', todayStr))
    );
    plans = plansSnap.docs.map(d => {
      const p = d.data() as any;
      return {
        subject: p.subject,
        chapter: p.chapter,
        topic: p.topic,
        sessionType: p.sessionType,
        targetMins: p.targetMins,
        status: p.status
      };
    });
    if (plans.length === 0) {
      const todayPlanDoc = await getDoc(doc(db, 'users', uid, 'plans', todayStr));
      if (todayPlanDoc.exists()) {
        const docData = todayPlanDoc.data();
        if (docData && Array.isArray(docData.items)) {
          plans = docData.items.map((p: any) => ({
            subject: p.subject,
            chapter: p.chapter,
            topic: p.topic,
            sessionType: p.sessionType,
            targetMins: p.targetMins,
            status: p.status
          }));
        }
      }
    }
  } catch {}

  try {
    const logsSnap = await getDocs(
      query(collection(db, `users/${uid}/logs`), orderBy('timestamp', 'desc'), limitQuery(500))
    );
    recentLogs = logsSnap.docs.map(d => {
      const l = d.data() as any;
      return {
        date: l.date,
        subject: l.subject,
        chapter: l.chapter,
        topic: l.topic,
        sessionType: l.sessionType,
        activeMins: l.activeMins,
        retentionScore: l.retentionScore
      };
    });
  } catch {}

  try {
    const revSnap = await getDocs(
      query(collection(db, `users/${uid}/revisionQueue`), where('dueDate', '<=', todayStr))
    );
    dueRevisions = revSnap.docs.slice(0, 25).map(d => {
      const r = d.data() as any;
      return {
        subject: r.subject,
        chapter: r.chapter,
        topic: r.topic,
        dueDate: r.dueDate,
        stageIndex: r.stageIndex
      };
    });
  } catch {}

  return JSON.stringify({
    today: todayStr,
    todaysTasks: plans,
    dueRevisions,
    recentStudyHistory: recentLogs
  });
}

const LOCAL_CHAT_PREFIX = 'axion_daily_chat_';
const LOCAL_CLEAR_TS_PREFIX = 'axion_chat_cleared_at_';
const LOCAL_HISTORY_ENABLED_KEY = 'axion_chat_history_enabled';

export function isChatHistoryEnabled(): boolean {
  try {
    return localStorage.getItem(LOCAL_HISTORY_ENABLED_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setChatHistoryEnabledLocally(enabled: boolean): void {
  try {
    localStorage.setItem(LOCAL_HISTORY_ENABLED_KEY, String(enabled));
  } catch {}
}

export const WELCOME_ASSISTANT_MESSAGE: DailyChatMessage = {
  id: 'welcome-msg',
  sender: 'assistant',
  text:
    "👋 Hi! I'm your **Axion Study Companion**.\n\n" +
    "Your conversations are automatically indexed by day (`YYYY-MM-DD`). Here is what I can do:\n" +
    "• ⚡ **Batch Logging & Planning (Up to 8+ Sessions)**: *\"Plan 7 sessions for tomorrow across Physics, Chemistry, and Biology\"* or *\"Log 45m Physics Electrostatics and 60m Chemistry Solutions with 25 MCQs\"*\n" +
    "• 📊 **Daily Summaries**: *\"Summarize today's progress\"*\n" +
    "• 🔍 **Smart Queries**: *\"When did I last study Spermatogenesis?\"*, *\"How many MCQs did I solve this week?\"*\n" +
    "• 🎨 **Concept Diagrams**: *\"Diagram of photosynthesis\"*",
  timestamp: Date.now()
};

function getLocalMessages(dateKey: string): DailyChatMessage[] {
  try {
    const raw = localStorage.getItem(`${LOCAL_CHAT_PREFIX}${dateKey}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function setLocalMessages(dateKey: string, messages: DailyChatMessage[]): void {
  try {
    localStorage.setItem(`${LOCAL_CHAT_PREFIX}${dateKey}`, JSON.stringify(messages));
  } catch {}
}

/**
 * Returns the timestamp when the user clicked "New Thread / Clear View" for a given dateKey,
 * allowing a clean sub-session viewport without deleting stored Firestore messages.
 */
export function getViewportClearedTimestamp(dateKey: string): number {
  try {
    const val = localStorage.getItem(`${LOCAL_CLEAR_TS_PREFIX}${dateKey}`);
    return val ? Number(val) || 0 : 0;
  } catch {
    return 0;
  }
}

export function setViewportClearedTimestamp(dateKey: string, ts: number | null): void {
  try {
    if (ts === null) {
      localStorage.removeItem(`${LOCAL_CLEAR_TS_PREFIX}${dateKey}`);
    } else {
      localStorage.setItem(`${LOCAL_CLEAR_TS_PREFIX}${dateKey}`, String(ts));
    }
  } catch {}
}

/**
 * Loads all messages for a specific `dateKey` ("YYYY-MM-DD") from
 * `users/{uid}/dailyChats/{dateKey}/messages`.
 */
export async function getDailyChatMessages(
  dateKey: string,
  includeArchivedViewport = false
): Promise<DailyChatMessage[]> {
  const clearAfterTs = includeArchivedViewport ? 0 : getViewportClearedTimestamp(dateKey);

  if (auth.currentUser) {
    const uid = auth.currentUser.uid;
    try {
      const msgsRef = collection(db, 'users', uid, 'dailyChats', dateKey, 'messages');
      const q = query(msgsRef, orderBy('timestamp', 'asc'), limitQuery(200));
      const snap = await getDocs(q);
      if (!snap.empty) {
        const loaded: DailyChatMessage[] = snap.docs.map(d => {
          const data = d.data() as any;
          const ts =
            typeof data.timestamp === 'number'
              ? data.timestamp
              : data.timestamp && typeof data.timestamp.toMillis === 'function'
              ? data.timestamp.toMillis()
              : Date.now();
          return {
            id: d.id,
            sender: data.sender === 'user' || data.role === 'user' ? 'user' : 'assistant',
            text: data.text || data.content || '',
            timestamp: ts,
            operationsExecuted: Array.isArray(data.operationsExecuted)
              ? data.operationsExecuted
              : undefined,
            diagramData: data.diagramData || undefined
          };
        });
        setLocalMessages(dateKey, loaded);
        const filtered = clearAfterTs > 0 ? loaded.filter(m => m.timestamp > clearAfterTs) : loaded;
        return filtered;
      }
    } catch (err) {
      console.warn(`getDailyChatMessages failed for ${dateKey}, falling back to local:`, err);
    }
  }

  const localMsgs = getLocalMessages(dateKey);
  return clearAfterTs > 0 ? localMsgs.filter(m => m.timestamp > clearAfterTs) : localMsgs;
}

/**
 * Persists a single chat message to `users/{uid}/dailyChats/{dateKey}/messages/{messageId}`
 * and updates the parent `users/{uid}/dailyChats/{dateKey}` document metadata.
 * Respects the Chat History setting — skips persistence when disabled.
 */
export async function saveDailyChatMessage(
  dateKey: string,
  input: {
    id?: string;
    sender: 'user' | 'assistant';
    text: string;
    timestamp?: number;
    operationsExecuted?: ChatOperationRecord[];
    diagramData?: DailyChatMessage['diagramData'];
  },
  summaryOverride?: string
): Promise<DailyChatMessage> {
  const msg: DailyChatMessage = {
    id: input.id || nanoid(),
    sender: input.sender,
    text: input.text,
    timestamp: input.timestamp || Date.now(),
    operationsExecuted:
      input.operationsExecuted && input.operationsExecuted.length > 0
        ? input.operationsExecuted
        : undefined,
    diagramData: input.diagramData
  };

  if (!isChatHistoryEnabled()) {
    return msg;
  }

  // 1. Update local cache immediately
  const existingLocal = getLocalMessages(dateKey);
  const updatedLocal = [...existingLocal, msg];
  setLocalMessages(dateKey, updatedLocal);

  // 2. Persist to Firestore under `users/{uid}/dailyChats/{dateKey}`
  if (auth.currentUser) {
    const uid = auth.currentUser.uid;
    const msgPath = `users/${uid}/dailyChats/${dateKey}/messages/${msg.id}`;

    try {
      const snippet =
        summaryOverride ||
        (msg.sender === 'user'
          ? `You: ${msg.text.slice(0, 80)}`
          : msg.text.replace(/[#*_`>|]/g, '').trim().slice(0, 90));

      const parentRef = doc(db, 'users', uid, 'dailyChats', dateKey);
      await setDoc(
        parentRef,
        cleanUndefined({
          dateKey,
          updatedAt: serverTimestamp(),
          messageCount: updatedLocal.length,
          summary: snippet
        }),
        { merge: true }
      );

      const msgRef = doc(db, 'users', uid, 'dailyChats', dateKey, 'messages', msg.id);
      await setDoc(msgRef, cleanUndefined(msg), { merge: true });
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.WRITE, msgPath);
      } catch (errInfo) {
        console.warn('Handled Firestore write exception in saveDailyChatMessage:', errInfo);
      }
    }
  }

  return msg;
}

/**
 * Lists all saved daily chat threads (combining non-empty local threads and stored threads in Firestore),
 * sorted newest first.
 */
export async function getAvailableChatDates(): Promise<DailyChatThread[]> {
  const threadsMap = new Map<string, DailyChatThread>();

  // 1. Collect all non-empty local chat keys
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(LOCAL_CHAT_PREFIX)) continue;
      const dk = key.slice(LOCAL_CHAT_PREFIX.length);
      if (!dk) continue;
      const localMsgs = getLocalMessages(dk);
      if (localMsgs.length === 0) continue;
      const lastMsg = localMsgs[localMsgs.length - 1];
      const firstUser = localMsgs.find(m => m.sender === 'user');
      const snippetSource = firstUser ? firstUser.text : lastMsg.text;
      threadsMap.set(dk, {
        dateKey: dk,
        updatedAt: lastMsg.timestamp || Date.now(),
        messageCount: localMsgs.length,
        summary: snippetSource.replace(/[#*_`>|]/g, '').trim().slice(0, 80) || 'Saved conversation'
      });
    }
  } catch {}

  // 2. Merge Firestore dailyChats threads
  if (auth.currentUser) {
    const uid = auth.currentUser.uid;
    try {
      const chatsCol = collection(db, 'users', uid, 'dailyChats');
      const snap = await getDocs(query(chatsCol, limitQuery(60)));
      snap.docs.forEach(d => {
        const data = d.data() as any;
        const dk = data.dateKey || d.id;
        if (!dk) return;
        const updatedMs =
          typeof data.updatedAt === 'number'
            ? data.updatedAt
            : data.updatedAt && typeof data.updatedAt.toMillis === 'function'
            ? data.updatedAt.toMillis()
            : undefined;
        const existing = threadsMap.get(dk);
        threadsMap.set(dk, {
          dateKey: dk,
          updatedAt: updatedMs ?? existing?.updatedAt,
          messageCount:
            typeof data.messageCount === 'number' ? data.messageCount : existing?.messageCount,
          summary: (data.summary && String(data.summary).trim()) || existing?.summary || 'Saved conversation'
        });
      });
    } catch (err) {
      console.warn('getAvailableChatDates Firestore notice:', err);
    }
  }

  return Array.from(threadsMap.values()).sort((a, b) => b.dateKey.localeCompare(a.dateKey));
}

/**
 * Deletes a single day's chat thread from both localStorage and Firestore (`users/{uid}/dailyChats/{dateKey}` + messages).
 */
export async function deleteDailyChatThread(dateKey: string): Promise<void> {
  if (!dateKey) return;

  try {
    localStorage.removeItem(`${LOCAL_CHAT_PREFIX}${dateKey}`);
    localStorage.removeItem(`${LOCAL_CLEAR_TS_PREFIX}${dateKey}`);
  } catch {}

  if (auth.currentUser) {
    const uid = auth.currentUser.uid;
    const basePath = `users/${uid}/dailyChats/${dateKey}`;
    try {
      const msgsRef = collection(db, 'users', uid, 'dailyChats', dateKey, 'messages');
      while (true) {
        const snap = await getDocs(query(msgsRef, limitQuery(350)));
        if (snap.empty) break;
        const batch = writeBatch(db);
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        if (snap.size < 350) break;
      }
      await deleteDoc(doc(db, 'users', uid, 'dailyChats', dateKey));
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.DELETE, basePath);
      } catch (errInfo) {
        console.warn('Handled Firestore delete exception in deleteDailyChatThread:', errInfo);
      }
    }
  }
}

/**
 * Clears all saved daily chat threads from both localStorage and Firestore.
 */
export async function deleteAllDailyChatThreads(): Promise<void> {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && (key.startsWith(LOCAL_CHAT_PREFIX) || key.startsWith(LOCAL_CLEAR_TS_PREFIX))) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach(k => localStorage.removeItem(k));
  } catch {}

  if (auth.currentUser) {
    const uid = auth.currentUser.uid;
    try {
      const chatsCol = collection(db, 'users', uid, 'dailyChats');
      const snap = await getDocs(query(chatsCol, limitQuery(100)));
      for (const chatDoc of snap.docs) {
        await deleteDailyChatThread(chatDoc.id);
      }
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.DELETE, `users/${uid}/dailyChats`);
      } catch (errInfo) {
        console.warn('Handled Firestore delete exception in deleteAllDailyChatThreads:', errInfo);
      }
    }
  }
}

// ── High-Capacity Multi-Action Batch Execution Engine ─────────────────

export interface BatchCommandPayload {
  command: 'add_log' | 'add_plan' | 'schedule_revision' | 'update_log' | 'update_plan';
  date?: string;
  subject?: string;
  chapter?: string;
  topic?: string;
  sessionType?: SessionMode;
  activeMins?: number;
  studyMinutes?: number;
  practiceMins?: number;
  practiceMinutes?: number;
  checkingMins?: number;
  checkingMinutes?: number;
  distractionMins?: number;
  targetMins?: number;
  mcqCount?: number;
  questionsAttempted?: number;
  errors?: number;
  retentionScore?: number;
  notes?: string;
  planId?: string;
  logId?: string;
}

/**
 * Extracts all embedded JSON command blocks from an AI response.
 * Supports:
 * - Multiple `:::{ ... }:::` blocks (up to 8+ actions)
 * - Array block `:::[ { ... }, { ... } ]:::`
 * - Markdown code blocks ```json { "operations": [ ... ] } ```
 * - Naked JSON with `operations` or `commands` array
 */
export function extractEmbeddedCommands(rawText: string): {
  cleanedText: string;
  commands: BatchCommandPayload[];
} {
  const commands: BatchCommandPayload[] = [];
  let workingText = rawText;

  const tryPushParsed = (parsed: any) => {
    if (Array.isArray(parsed)) {
      parsed.forEach(item => {
        if (item && typeof item === 'object') {
          commands.push(item as BatchCommandPayload);
        }
      });
    } else if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.operations)) {
        parsed.operations.forEach((op: any) => commands.push(op));
      } else if (Array.isArray(parsed.commands)) {
        parsed.commands.forEach((op: any) => commands.push(op));
      } else if (parsed.command) {
        commands.push(parsed as BatchCommandPayload);
      }
    }
  };

  // 1. Triple-colon wrappers ::: ... :::
  const blockRegex = /:::([\s\S]*?):::/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(rawText)) !== null) {
    const rawJson = match[1].trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      tryPushParsed(parsed);
    } catch (err) {
      console.warn('Failed to parse ::: block:', err);
    }
  }
  workingText = workingText.replace(blockRegex, '');

  // 2. Markdown code blocks ```json ... ``` or ``` ... ```
  if (commands.length === 0) {
    const codeBlockRegex = /```(?:json)?\s*([\s\S]*?)\s*```/g;
    let cbMatch: RegExpExecArray | null;
    while ((cbMatch = codeBlockRegex.exec(rawText)) !== null) {
      const blockContent = cbMatch[1].trim();
      if (blockContent.includes('"operations"') || blockContent.includes('"command"')) {
        try {
          const parsed = JSON.parse(blockContent);
          tryPushParsed(parsed);
          workingText = workingText.replace(cbMatch[0], '');
        } catch {}
      }
    }
  }

  // 3. Raw JSON object or array containing operations/command
  if (commands.length === 0) {
    const rawOpsMatch = rawText.match(/\{[\s\S]*?"operations"\s*:\s*\[[\s\S]*?\][\s\S]*?\}/);
    if (rawOpsMatch) {
      try {
        const parsed = JSON.parse(rawOpsMatch[0]);
        tryPushParsed(parsed);
        workingText = workingText.replace(rawOpsMatch[0], '');
      } catch {}
    }
  }

  if (commands.length === 0) {
    const rawArrayMatch = rawText.match(/\[[\s\S]*?\{[\s\S]*?"command"[\s\S]*?\}[\s\S]*?\]/);
    if (rawArrayMatch) {
      try {
        const parsed = JSON.parse(rawArrayMatch[0]);
        tryPushParsed(parsed);
        workingText = workingText.replace(rawArrayMatch[0], '');
      } catch {}
    }
  }

  const cleanedText = workingText.trim();
  return { cleanedText, commands };
}

/**
 * Executes a batch of up to 8+ study log, plan, or revision commands in sequence,
 * performing UID Plan Linking automatically for every logged session.
 */
export async function executeBatchCommands(
  commands: BatchCommandPayload[],
  defaultSubjectId = 'bio',
  defaultDateKey = getLocalDateString(0)
): Promise<{
  operationsExecuted: ChatOperationRecord[];
  createdLogsCount: number;
  createdPlansCount: number;
  linkedPlansCount: number;
}> {
  const operationsExecuted: ChatOperationRecord[] = [];
  let createdLogsCount = 0;
  let createdPlansCount = 0;
  let linkedPlansCount = 0;

  for (const cmd of commands) {
    const subject = normalizeSubjectKey(cmd.subject || defaultSubjectId);
    const chapter = (cmd.chapter || cmd.topic || 'General Study').trim();
    const topic = (cmd.topic || cmd.chapter || chapter).trim();
    const targetDate = cmd.date ? parseNaturalDate(cmd.date) : defaultDateKey;

    if (cmd.command === 'add_log') {
      const studyMinutes = cmd.studyMinutes ?? cmd.activeMins ?? 30;
      const practiceMinutes = cmd.practiceMinutes ?? cmd.practiceMins ?? 0;
      const checkingMinutes = cmd.checkingMinutes ?? cmd.checkingMins ?? 0;

      const sessionInput: CreateSessionInput = {
        date: targetDate,
        planId: cmd.planId,
        subject,
        chapter,
        topic,
        sessionType: cmd.sessionType || 'Study',
        activeMins: studyMinutes,
        studyMinutes,
        practiceMins: practiceMinutes,
        practiceMinutes,
        checkingMins: checkingMinutes,
        checkingMinutes,
        distractionMins: cmd.distractionMins || 0,
        mcqCount: cmd.mcqCount,
        questionsAttempted: cmd.questionsAttempted ?? cmd.mcqCount,
        errors: cmd.errors,
        retentionScore: cmd.retentionScore || 5,
        notes: cmd.notes
      };

      const res = await createStudySession(sessionInput);
      if (res.success) {
        createdLogsCount++;
        if (res.matchedPlanId) linkedPlansCount++;
      }
      operationsExecuted.push({
        type: cmd.sessionType === 'Revise' ? 'revision' : 'log',
        subject,
        chapter,
        topic,
        status: res.success ? 'success' : 'failed'
      });
    } else if (cmd.command === 'add_plan') {
      const planInput: CreatePlanInput = {
        date: targetDate,
        subject,
        chapter,
        topic,
        sessionType: cmd.sessionType || 'Study',
        targetMins: cmd.targetMins || cmd.activeMins || 45,
        mcqCount: cmd.mcqCount
      };
      const res = await createPlannedSession(planInput);
      if (res.success) {
        createdPlansCount++;
      }
      operationsExecuted.push({
        type: cmd.sessionType === 'Revise' ? 'revision' : 'plan',
        subject,
        chapter,
        topic,
        status: res.success ? 'success' : 'failed'
      });
    } else if (cmd.command === 'schedule_revision') {
      const res = await scheduleAdaptiveRevisionToPlan(
        subject,
        topic,
        chapter,
        targetDate,
        cmd.targetMins || 30
      );
      if (res.success) {
        createdPlansCount++;
      }
      operationsExecuted.push({
        type: 'revision',
        subject,
        chapter,
        topic,
        status: res.success ? 'success' : 'failed'
      });
    } else if (cmd.command === 'update_log' && cmd.logId) {
      const res = await updateSession(cmd.logId, {
        subject,
        chapter,
        topic,
        activeMins: cmd.studyMinutes ?? cmd.activeMins,
        mcqCount: cmd.mcqCount,
        retentionScore: cmd.retentionScore,
        notes: cmd.notes
      });
      operationsExecuted.push({
        type: 'log',
        subject,
        chapter,
        topic,
        status: res.success ? 'success' : 'failed'
      });
    } else if (cmd.command === 'update_plan' && cmd.planId) {
      const res = await updatePlannedSession(targetDate, cmd.planId, {
        subject,
        chapter,
        topic,
        targetMins: cmd.targetMins,
        sessionType: cmd.sessionType
      });
      operationsExecuted.push({
        type: 'plan',
        subject,
        chapter,
        topic,
        status: res.success ? 'success' : 'failed'
      });
    }
  }

  return {
    operationsExecuted,
    createdLogsCount,
    createdPlansCount,
    linkedPlansCount
  };
}

/**
 * Intelligent deterministic pipeline that categorizes mixed multi-action requests
 * (e.g. Planning 3 sessions AND Logging 1 session in the same message) and extracts
 * structured operations even when offline or if the API key is not yet configured.
 */
export function categorizeAndExtractOperations(
  rawText: string,
  defaultSubjectId = 'bio',
  defaultDateKey = getLocalDateString(0)
): BatchCommandPayload[] {
  const operations: BatchCommandPayload[] = [];
  const text = rawText.trim();

  // Guard against questions or pure query statements
  const lower = text.toLowerCase();
  if (
    lower.startsWith('how many') ||
    lower.startsWith('what did') ||
    lower.startsWith('when did') ||
    lower.startsWith('show me') ||
    lower.startsWith('did i') ||
    lower.startsWith('have i')
  ) {
    return [];
  }

  // Detect Plan section vs Log section
  const planSectionMatch = text.match(
    /(?:^|\n+)(?:[^\n:]*\b(?:plan|schedule)\b[^\n:]*:?)([\s\S]*?)(?=(?:\n+[^\n:]*\b(?:log|studied|completed)\b[^\n:]*:?)|$)/i
  );
  const logSectionMatch = text.match(
    /(?:^|\n+)(?:[^\n:]*\b(?:log|studied|completed)\b[^\n:]*:?)([\s\S]*?)(?=(?:\n+[^\n:]*\b(?:plan|schedule)\b[^\n:]*:?)|$)/i
  );

  interface SectionTask {
    cmd: 'add_plan' | 'add_log';
    text: string;
  }

  const sectionsToProcess: SectionTask[] = [];
  if (planSectionMatch && logSectionMatch) {
    sectionsToProcess.push({ cmd: 'add_plan', text: planSectionMatch[1] || planSectionMatch[0] });
    sectionsToProcess.push({ cmd: 'add_log', text: logSectionMatch[1] || logSectionMatch[0] });
  } else {
    const isPlan = /\b(?:plan|schedule)\b/i.test(text);
    const isLog = /\b(?:log|completed|studied|done)\b/i.test(text);
    if (isPlan || isLog) {
      sectionsToProcess.push({
        cmd: isLog && !isPlan ? 'add_log' : 'add_plan',
        text
      });
    }
  }

  for (const sec of sectionsToProcess) {
    const secText = sec.text;
    const cmd = sec.cmd;

    // Determine baseline duration from section header or first duration clause (e.g. "duration will be 60 minutes")
    let defaultDuration = 45;
    const durMatch = secText.match(/(\d+)\s*(?:mins?|minutes?|hours?|hrs?)/i);
    if (durMatch) {
      let val = parseInt(durMatch[1], 10);
      if (/hours?|hrs?/i.test(durMatch[0])) val *= 60;
      defaultDuration = val;
    }

    // Identify subject anchors
    const subPattern =
      /(?:^|\n|[\s;.-])\b(biology|physics|chemistry|mathematics|math|english|bio|chem|phys)\b\s*[:\-–]/gi;
    const matches: { subject: string; index: number }[] = [];
    let m: RegExpExecArray | null;
    while ((m = subPattern.exec(secText)) !== null) {
      matches.push({ subject: m[1].toLowerCase(), index: m.index });
    }

    if (matches.length > 0) {
      for (let i = 0; i < matches.length; i++) {
        const cur = matches[i];
        const startIdx = cur.index;
        const endIdx = i < matches.length - 1 ? matches[i + 1].index : secText.length;
        const block = secText.slice(startIdx, endIdx).trim();

        let subKey = cur.subject;
        if (subKey === 'biology') subKey = 'bio';
        if (subKey === 'physics') subKey = 'phys';
        if (subKey === 'chemistry') subKey = 'chem';
        if (subKey === 'mathematics') subKey = 'math';

        let mins = defaultDuration;
        const blockDur = block.match(/(\d+)\s*(?:mins?|minutes?|hours?|hrs?)/i);
        if (blockDur) {
          let val = parseInt(blockDur[1], 10);
          if (/hours?|hrs?/i.test(blockDur[0])) val *= 60;
          mins = val;
        }

        let retention: number | undefined;
        const retMatch = block.match(/(\d+)\s*(?:out of|\/)\s*10/i);
        if (retMatch) {
          retention = parseInt(retMatch[1], 10);
        }

        const cleanBlock = block.replace(/^[A-Za-z]+\s*[:\-–]\s*/i, '').trim();
        let chapter = '';
        let topic = '';

        const whereStudiedMatch = cleanBlock.match(
          /^(.*?)\s*,\s*where\s+(?:I\s+(?:will\s+be\s+studying|am\s+studying|studied|have\s+studied))\s+(.*)$/i
        );
        if (whereStudiedMatch) {
          chapter = whereStudiedMatch[1].trim();
          topic = whereStudiedMatch[2].trim();
        } else {
          const topicMatch = cleanBlock.match(
            /^(.*?)[.;]\s*(?:the\s+)?topic\s+(?:is(?:\s+going\s+to\s+be)?|=|\:)\s*(.*)$/i
          );
          if (topicMatch) {
            chapter = topicMatch[1].trim();
            topic = topicMatch[2].trim();
          } else {
            const studiedInBlock = cleanBlock.match(/where\s+I\s+(?:have\s+studied|studied)\s+([^.]+)/i);
            const firstComma = cleanBlock.match(/^([^,.]+)/);
            if (studiedInBlock && firstComma) {
              chapter = firstComma[1].trim();
              topic = studiedInBlock[1].trim();
            } else {
              const parts = cleanBlock.split(/[.;\n]/).map(p => p.trim()).filter(Boolean);
              chapter = parts[0] || 'General';
              topic = parts[1] || chapter;
            }
          }
        }

        // Clean conversational artifacts
        chapter = chapter
          .replace(/^(the usual,?\s*)/i, '')
          .replace(/\s*,\s*where\s+my\s+attention.*$/i, '')
          .replace(/[.;,]+$/, '')
          .trim();
        topic = topic
          .replace(/^(the usual,?\s*)/i, '')
          .replace(/^(?:the\s+)?topic\s+(?:is(?:\s+going\s+to\s+be)?|=|\:)\s*/i, '')
          .replace(/[.;,]+$/, '')
          .trim();

        operations.push({
          command: cmd,
          date: defaultDateKey,
          subject: subKey,
          chapter: chapter || topic || 'General Study',
          topic: topic || chapter || 'Study Topic',
          sessionType: 'Study',
          targetMins: cmd === 'add_plan' ? mins : undefined,
          studyMinutes: cmd === 'add_log' ? mins : undefined,
          activeMins: mins,
          retentionScore: retention,
          notes: cmd === 'add_log' ? block : undefined
        });
      }
    }
  }

  return operations;
}

