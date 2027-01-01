import React, { useState, useMemo, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  PlanItem,
  LogItem,
  UserSettings,
  SubjectKey,
  SessionMode,
  getLocalDateString,
  deduplicateLogs
} from '../types';
import { useSubjects } from '../context/SubjectContext';
import { AxIcon } from './AxionIcons';
import { sound } from '../utils/sound';
import { useViewportProfile, useModalViewportGuard } from '../hooks/useViewportProfile';
import { saveDailyPlan } from '../services/dbService';
import {
  calculateTrackerMetrics,
  filterPlans,
  completeInPlaceSession,
  appendDirectiveTask,
  removePlanItem
} from '../services/trackerService';
import {
  buildTopicHistories,
  calculateAdaptiveInterval,
  generateTopicKey,
  SPACED_REPETITION_CONFIG
} from '../lib/revision/revisionEngine';
import { getIntervalSettings } from '../services/settingsService';

export interface TrackerProps {
  morningPlan: PlanItem[];
  setMorningPlan: React.Dispatch<React.SetStateAction<PlanItem[]>>;
  loggedSessions: LogItem[];
  setLoggedSessions: React.Dispatch<React.SetStateAction<LogItem[]>>;
  userSettings: UserSettings;
  setUserSettings: React.Dispatch<React.SetStateAction<UserSettings>>;
}

type ModalMode = 'plan' | 'session';

interface RetentionSliderProps {
  initialValue: number;
  onCommit: (val: number) => void;
}

const RetentionSlider = React.memo(({ initialValue, onCommit }: RetentionSliderProps) => {
  const [val, setVal] = useState<number>(initialValue);

  useEffect(() => {
    setVal(initialValue);
  }, [initialValue]);

  return (
    <div className="axion-surface-l2 p-3.5 flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-mono uppercase tracking-wider ax-text-secondary flex items-center gap-1.5">
          <AxIcon name="retention" className="w-4 h-4 ax-status-emerald" />
          <span>Retention</span>
        </span>
        <span className="text-sm font-mono font-bold ax-status-emerald tabular-nums">
          {val}/10
        </span>
      </div>
      <input
        type="range"
        min={1}
        max={10}
        step={1}
        value={val}
        onChange={e => {
          const next = Number(e.target.value);
          setVal(next);
          onCommit(next);
        }}
        className="w-full axion-slider"
      />
    </div>
  );
});

export default function Tracker({
  morningPlan,
  setMorningPlan,
  loggedSessions,
  setLoggedSessions
}: TrackerProps) {
  const { subjects, getSubjectConfig } = useSubjects();
  const profile = useViewportProfile();
  const isMobile = profile === 'mobile';
  const isLandscape = profile === 'landscape';
  const todayDateStr = useMemo(() => getLocalDateString(0), []);

  // Search & Filter states
  const [searchQuery, setSearchQuery] = useState('');
  const [filterTab, setFilterTab] = useState<'all' | 'active' | 'done'>('all');
  const [exitingPlanIds, setExitingPlanIds] = useState<Record<string, boolean>>({});
  const [completingPlanIds, setCompletingPlanIds] = useState<Record<string, boolean>>({});
  const completeTimersRef = useRef<Record<string, number>>({});
  const deleteTimersRef = useRef<Record<string, number>>({});
  const pendingDeletedIdsRef = useRef<Set<string>>(new Set());
  const morningPlanRef = useRef<PlanItem[]>(morningPlan);
  morningPlanRef.current = morningPlan;

  useEffect(() => {
    return () => {
      Object.values(completeTimersRef.current).forEach(id => window.clearTimeout(id));
      Object.values(deleteTimersRef.current).forEach(id => window.clearTimeout(id));
    };
  }, []);

  // Single Unified Expansion Modal State
  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('plan');

  // Plan Task Creation Fields
  const [planSubject, setPlanSubject] = useState<SubjectKey>(() => subjects[0]?.id || 'phys');
  const [planMode, setPlanMode] = useState<SessionMode>('Study');
  const [planChapter, setPlanChapter] = useState('');
  const [planTopic, setPlanTopic] = useState('');
  const [planTargetMins, setPlanTargetMins] = useState(45);
  const [planMcqCount, setPlanMcqCount] = useState<string>('');

  // Session Logging Fields (Date locked strictly to todayDateStr, mode locked to task sessionType)
  const [linkedPlanId, setLinkedPlanId] = useState<string | undefined>(undefined);
  const [logSubject, setLogSubject] = useState<SubjectKey>(() => subjects[0]?.id || 'phys');
  const [logMode, setLogMode] = useState<SessionMode>('Study');
  const [logChapter, setLogChapter] = useState('');
  const [logTopic, setLogTopic] = useState('');
  const [logActiveMins, setLogActiveMins] = useState<number>(45);
  const [logCheckingMins, setLogCheckingMins] = useState<string>('');
  const [logStartPage, setLogStartPage] = useState<string>('');
  const [logEndPage, setLogEndPage] = useState<string>('');
  const [logMcqCount, setLogMcqCount] = useState<string>('');
  const [logVsaCount, setLogVsaCount] = useState<string>('');
  const [logSaCount, setLogSaCount] = useState<string>('');
  const [logLaCount, setLogLaCount] = useState<string>('');
  const [logErrors, setLogErrors] = useState<string>('');
  const [logRetention, setLogRetention] = useState<number>(8);
  const [logNotes, setLogNotes] = useState('');
  const [logFrictionNotes, setLogFrictionNotes] = useState('');
  const [logScratchpad, setLogScratchpad] = useState<string | undefined>(undefined);
  const [logMajorConceptualError, setLogMajorConceptualError] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Strictly close modal on tab switch, screen rotation, viewport resize, or Escape
  useModalViewportGuard(modalOpen, () => setModalOpen(false));

  // Real-time Tracker Metrics
  const metrics = useMemo(
    () => calculateTrackerMetrics(morningPlan, loggedSessions, todayDateStr),
    [morningPlan, loggedSessions, todayDateStr]
  );

  const [policyVersion, setPolicyVersion] = useState(0);

  // Listen for global Axion task trigger and interval policy updates
  useEffect(() => {
    const handleOpenFromGlobal = () => {
      openCreatePlanModal();
    };
    const handlePolicyUpdated = () => {
      setPolicyVersion(v => v + 1);
    };
    window.addEventListener('axion-open-new-task', handleOpenFromGlobal);
    window.addEventListener('axion-intervals-updated', handlePolicyUpdated);
    return () => {
      window.removeEventListener('axion-open-new-task', handleOpenFromGlobal);
      window.removeEventListener('axion-intervals-updated', handlePolicyUpdated);
    };
  }, []);

  // Live revision stage & due-date preview executing the active spaced repetition policy (Study & Revise only)
  const liveRevisionPreview = useMemo(() => {
    if (!modalOpen || modalMode !== 'session' || logMode === 'Exercise') return null;
    const cleanTopic = (logTopic || logChapter).trim();
    if (!cleanTopic) return null;

    const policy = getIntervalSettings();
    const draftLog: LogItem = {
      id: '__preview__',
      timestamp: Date.now(),
      dateKey: todayDateStr,
      planId: linkedPlanId,
      subject: logSubject,
      topic: cleanTopic,
      chapter: (logChapter || cleanTopic).trim(),
      sessionType: logMode,
      activeMins: Number(logActiveMins) || 30,
      distractionMins: 0,
      recoveryMins: 0,
      retentionScore: logRetention,
      majorConceptualError: logMode === 'Revise' && logMajorConceptualError ? true : undefined,
      notes: ''
    };

    const existingFiltered = loggedSessions.filter(
      l => !linkedPlanId || (l.plannedSessionId || l.planId) !== linkedPlanId
    );
    const map = buildTopicHistories([...existingFiltered, draftLog], policy);
    const key = generateTopicKey(draftLog.subject, draftLog.topic, draftLog.chapter);
    const summary = map.get(key) || Array.from(map.values()).find(s =>
      s.history.some(h => h.id === '__preview__')
    );
    if (!summary) return null;
    return calculateAdaptiveInterval(summary, SPACED_REPETITION_CONFIG, policy);
  }, [modalOpen, modalMode, logMode, logSubject, logChapter, logTopic, logActiveMins, logRetention, logMajorConceptualError, linkedPlanId, todayDateStr, loggedSessions, policyVersion]);

  // Filtered Queue split into Active and Completed sections (do NOT reorder mid-animation)
  const visiblePlans = useMemo(
    () => filterPlans(morningPlan, searchQuery, filterTab),
    [morningPlan, searchQuery, filterTab]
  );

  const activeVisiblePlans = useMemo(
    () =>
      visiblePlans.filter(
        item => item.status !== 'completed' || Boolean(completingPlanIds[item.id])
      ),
    [visiblePlans, completingPlanIds]
  );

  const completedVisiblePlans = useMemo(
    () =>
      visiblePlans.filter(
        item => item.status === 'completed' && !completingPlanIds[item.id]
      ),
    [visiblePlans, completingPlanIds]
  );

  // Google Tasks-style completion: .is-completing animates 200ms strike + 300ms fade BEFORE moving to Completed at 320ms
  const handleTogglePlanComplete = (item: PlanItem) => {
    if (completeTimersRef.current[item.id]) {
      window.clearTimeout(completeTimersRef.current[item.id]);
      delete completeTimersRef.current[item.id];
    }

    const isCurrentlyCompleted = item.status === 'completed' || Boolean(completingPlanIds[item.id]);

    if (!isCurrentlyCompleted) {
      sound.playToggle();
      setCompletingPlanIds(prev => ({ ...prev, [item.id]: true }));
      completeTimersRef.current[item.id] = window.setTimeout(() => {
        delete completeTimersRef.current[item.id];
        const latestPlan = morningPlanRef.current.filter(
          p => !pendingDeletedIdsRef.current.has(p.id)
        );
        const updatedPlan: PlanItem[] = latestPlan.map(p =>
          p.id === item.id ? { ...p, status: 'completed' as const } : p
        );
        setMorningPlan(updatedPlan);
        setCompletingPlanIds(prev => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        void saveDailyPlan(todayDateStr, updatedPlan).catch(() => {});
        if (updatedPlan.length > 0 && updatedPlan.every(p => p.status === 'completed')) {
          sound.playMilestone();
        }
      }, 320);
    } else {
      sound.playToggle();
      setCompletingPlanIds(prev => {
        if (!prev[item.id]) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      if (item.status === 'completed') {
        const latestPlan = morningPlanRef.current.filter(
          p => !pendingDeletedIdsRef.current.has(p.id)
        );
        const updatedPlan: PlanItem[] = latestPlan.map(p =>
          p.id === item.id ? { ...p, status: 'pending' as const } : p
        );
        setMorningPlan(updatedPlan);
        void saveDailyPlan(todayDateStr, updatedPlan).catch(() => {});
      }
    }
  };

  // Open Plan Creation Modal via Floating (+) Button
  const openCreatePlanModal = () => {
    sound.playModalOpen();
    setModalMode('plan');
    setPlanSubject(subjects[0]?.id || 'phys');
    setPlanMode('Study');
    setPlanChapter('');
    setPlanTopic('');
    setPlanTargetMins(45);
    setPlanMcqCount('');
    setModalOpen(true);
  };

  // Open Type-Specific Session Logging Modal from a Task Row
  const openLogModalFromPlan = (item: PlanItem, fromCheckbox = false) => {
    if (fromCheckbox) {
      sound.playToggle();
    } else {
      sound.playModalOpen();
    }
    setModalMode('session');
    setLinkedPlanId(item.id);
    setLogSubject(item.subject);
    setLogMode(item.sessionType);
    setLogChapter(item.chapter || '');
    setLogTopic(item.topic || item.chapter || '');
    setLogActiveMins(item.targetMins || 45);
    setLogCheckingMins('');
    setLogStartPage('');
    setLogEndPage('');
    setLogMcqCount(item.mcqCount ? String(item.mcqCount) : '');
    setLogVsaCount('');
    setLogSaCount('');
    setLogLaCount('');
    setLogErrors('');
    setLogRetention(8);
    setLogNotes('');
    setLogFrictionNotes('');
    setLogScratchpad(undefined);
    setLogMajorConceptualError(false);
    setModalOpen(true);
  };

  const closeModal = () => {
    sound.playModalClose();
    setModalOpen(false);
  };

  // Handle Scratchpad Upload
  const handleScratchpadUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'];
    if (!allowedTypes.includes(file.type) || file.size > 1024 * 1024) {
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = ev => {
      const result = ev.target?.result;
      if (typeof result === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(result)) {
        setLogScratchpad(result);
      }
    };
    reader.readAsDataURL(file);
  };

  // Save Planned Task
  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planTopic.trim() && !planChapter.trim()) return;
    setIsSubmitting(true);
    try {
      const updated = await appendDirectiveTask(
        todayDateStr,
        planSubject,
        planChapter,
        planTopic,
        planMode,
        planTargetMins,
        planMcqCount ? Number(planMcqCount) : undefined,
        morningPlan
      );
      setMorningPlan(updated);
      sound.playTap();
      setModalOpen(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Save Completed Session Log (Date locked strictly to todayDateStr)
  const handleSaveSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!logTopic.trim() && !logChapter.trim()) return;
    setIsSubmitting(true);
    try {
      const { newLog, updatedPlan } = await completeInPlaceSession(
        {
          planId: linkedPlanId,
          dateStr: todayDateStr,
          subject: logSubject,
          topic: logTopic || logChapter,
          chapter: logChapter || undefined,
          sessionType: logMode,
          activeMins: Math.max(1, Number(logActiveMins) || 45),
          checkingMins: logCheckingMins ? Number(logCheckingMins) : 0,
          practiceMins: logMode === 'Exercise' ? Math.max(1, Number(logActiveMins) || 45) : 0,
          startPage: logStartPage ? Number(logStartPage) : undefined,
          endPage: logEndPage ? Number(logEndPage) : undefined,
          mcqCount: logMcqCount ? Number(logMcqCount) : undefined,
          vsaCount: logVsaCount ? Number(logVsaCount) : undefined,
          saCount: logSaCount ? Number(logSaCount) : undefined,
          laCount: logLaCount ? Number(logLaCount) : undefined,
          errors: logErrors ? Number(logErrors) : 0,
          retentionScore: logMode === 'Revise' ? logRetention : 8,
          notes: logNotes.trim(),
          frictionAnalysis: logFrictionNotes.trim(),
          scratchpadImage: logScratchpad,
          majorConceptualError: logMode === 'Revise' ? logMajorConceptualError : undefined
        },
        morningPlan,
        loggedSessions
      );

      setLoggedSessions(prev => deduplicateLogs([newLog, ...prev]));
      if (linkedPlanId) {
        if (completeTimersRef.current[linkedPlanId]) {
          window.clearTimeout(completeTimersRef.current[linkedPlanId]);
        }
        setCompletingPlanIds(prev => ({ ...prev, [linkedPlanId]: true }));
        completeTimersRef.current[linkedPlanId] = window.setTimeout(() => {
          delete completeTimersRef.current[linkedPlanId];
          setCompletingPlanIds(prev => {
            if (!prev[linkedPlanId]) return prev;
            const next = { ...prev };
            delete next[linkedPlanId];
            return next;
          });
        }, 320);
      }
      setMorningPlan(updatedPlan);

      const allDailyCompleted =
        updatedPlan.length > 0 && updatedPlan.every(item => item.status === 'completed');
      const isMasteredChapter =
        logMode === 'Revise' &&
        !logMajorConceptualError &&
        logRetention >= 9 &&
        liveRevisionPreview !== null &&
        liveRevisionPreview.stageIndex >= liveRevisionPreview.totalStages - 1;

      if (allDailyCompleted || isMasteredChapter) {
        sound.playMilestone();
      } else {
        sound.playLogSave();
      }
      setModalOpen(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Delete Task from Plan (persist immediately to DB; collapse 180ms visually before removing row)
  const handleDeleteTask = (planId: string) => {
    if (pendingDeletedIdsRef.current.has(planId) || exitingPlanIds[planId]) return;
    sound.playTap();

    if (completeTimersRef.current[planId]) {
      window.clearTimeout(completeTimersRef.current[planId]);
      delete completeTimersRef.current[planId];
    }

    pendingDeletedIdsRef.current.add(planId);
    setExitingPlanIds(prev => ({ ...prev, [planId]: true }));

    // Snapshot excludes any other tasks already queued for deletion, while retaining `planId` so removePlanItem can dismiss revision metadata if needed
    const snapshot = morningPlanRef.current.filter(
      p => p.id === planId || !pendingDeletedIdsRef.current.has(p.id)
    );
    void removePlanItem(todayDateStr, planId, snapshot).catch(err => {
      console.warn('Failed to sync task deletion:', err);
    });

    deleteTimersRef.current[planId] = window.setTimeout(() => {
      delete deleteTimersRef.current[planId];
      pendingDeletedIdsRef.current.delete(planId);
      setMorningPlan(prev => prev.filter(p => p.id !== planId));
      setExitingPlanIds(prev => {
        const next = { ...prev };
        delete next[planId];
        return next;
      });
    }, 180);
  };

  // Semantic accent per session type
  const sessionAccent = useMemo(() => {
    if (logMode === 'Study') {
      return {
        hex: '#38bdf8',
        title: 'Study',
        badgeClass: 'bg-sky-500/15 border-sky-500/30 ax-status-sky',
        buttonClass: 'bg-[#38bdf8] text-slate-950'
      };
    }
    if (logMode === 'Exercise') {
      return {
        hex: '#f43f5e',
        title: 'Exercise',
        badgeClass: 'bg-rose-500/15 border-rose-500/30 ax-status-rose',
        buttonClass: 'bg-[#f43f5e] text-white'
      };
    }
    return {
      hex: '#10b981',
      title: 'Revision',
      badgeClass: 'ax-accent-pill border',
      buttonClass: 'ax-accent-btn border'
    };
  }, [logMode]);

  return (
    <div
      className={`w-full flex-1 min-h-0 flex flex-col gap-3 sm:gap-4 select-none ${
        isMobile ? 'ax-scroll-container overflow-y-auto overscroll-y-contain pb-24' : 'h-full overflow-hidden'
      }`}
    >
      {/* 1. OVERVIEW METRICS STRIP */}
      <section className={`shrink-0 axion-surface-l1 ${isMobile ? 'p-3' : isLandscape ? 'p-4 lg:p-5' : 'p-3.5'}`}>
        <div className={`flex items-center justify-between ${isMobile ? 'mb-2' : 'mb-3'}`}>
          <h2 className="text-sm sm:text-base font-bold tracking-tight ax-text">Overview</h2>
          <span className="ax-accent-pill border text-[11px] sm:text-xs font-mono px-2.5 py-0.5 sm:py-1 rounded-lg tabular-nums">
            {todayDateStr}
          </span>
        </div>

        <div className={`grid ${isLandscape ? 'grid-cols-4 gap-3.5' : 'grid-cols-2 gap-2.5'}`}>
          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Time</span>
              <AxIcon name="time" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-emerald" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-text tabular-nums">
              {metrics.formattedTotalTime}
            </div>
          </div>

          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Done</span>
              <AxIcon name="tasks" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-sky" />
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-text tabular-nums">
                {metrics.completedPlanned}/{metrics.totalPlanned}
              </span>
              <span className="text-[11px] sm:text-xs font-mono ax-status-emerald tabular-nums">
                {metrics.progressPercent}%
              </span>
            </div>
          </div>

          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Focus</span>
              <AxIcon name="active" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-amber" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-text tabular-nums">
              {metrics.averageFocus}%
            </div>
          </div>

          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Streak</span>
              <AxIcon name="goals" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-emerald" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-status-emerald tabular-nums">
              {metrics.streakDays}d
            </div>
          </div>
        </div>
      </section>

      {/* 2. TASKS WORKSPACE */}
      <section
        className={`axion-surface-l1 flex flex-col ${
          isMobile ? '' : 'flex-1 min-h-0 overflow-hidden'
        }`}
      >
        {isMobile ? (
          <>
            {/* Mobile Tasks Title Row (Scrolls away naturally) */}
            <div className="px-3 pt-3 pb-2 flex items-center gap-3">
              <h2 className="text-base font-bold tracking-tight ax-text">Tasks</h2>
              <span className="ax-well-chip px-2 py-0.5 rounded-md text-xs font-mono tabular-nums">
                {visiblePlans.length}
              </span>
            </div>

            {/* Mobile: ONLY Search Bar Line Freezes at Top */}
            <div className="ax-sticky-search-bar sticky top-0 z-20 mx-2 px-2 py-1.5 rounded-2xl">
              <div className="ax-search-shell relative w-full rounded-xl">
                <div className="ax-search-icon absolute left-3 top-1/2 -translate-y-1/2 ax-text-muted pointer-events-none flex items-center justify-center">
                  <AxIcon name="search" className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Search tasks..."
                  className="w-full bg-transparent pl-9 pr-9 text-xs ax-text outline-none min-h-[44px] py-2"
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="ax-clear-btn absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center ax-text-muted hover:ax-text cursor-pointer"
                  >
                    <AxIcon name="close" className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {/* Mobile Filter Tabs (Scrolls away naturally below search line) */}
            <div className="px-3 pt-2.5 pb-1">
              <div className="ax-pill-track border relative grid grid-cols-3 gap-1 p-1 rounded-xl w-full min-h-[44px]">
                <div
                  aria-hidden="true"
                  className="ax-glider-pill ax-accent-pill border absolute top-1 bottom-1 left-1 w-[calc((100%-16px)/3)] rounded-lg pointer-events-none"
                  style={{
                    transform: `translate3d(calc(${(['all', 'active', 'done'] as const).indexOf(filterTab)} * (100% + 4px)), 0, 0)`
                  }}
                />
                {(['all', 'active', 'done'] as const).map(tab => (
                  <button
                    key={tab}
                    onClick={() => {
                      sound.playClick();
                      setFilterTab(tab);
                    }}
                    className={`relative z-10 px-3 rounded-lg text-xs font-semibold capitalize cursor-pointer text-center min-h-[36px] py-2 ${
                      filterTab === tab
                        ? 'ax-text'
                        : 'ax-text-muted hover:ax-text'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : (
          /* Tablet & Landscape Sticky Header, Search Bar & Filter Tabs */
          <div
            className={`sticky top-0 z-20 shrink-0 border-b ax-border-subtle ax-header-glass flex ${
              isLandscape
                ? 'flex-row items-center justify-between gap-3 px-5 py-4'
                : 'flex-col gap-2.5 p-4'
            }`}
          >
            <div className="flex items-center gap-3 shrink-0">
              <h2 className="text-base font-bold tracking-tight ax-text">Tasks</h2>
              <span className="ax-well-chip px-2 py-0.5 rounded-md text-xs font-mono tabular-nums">
                {visiblePlans.length}
              </span>
            </div>

            <div
              className={`flex gap-2.5 ${
                isLandscape
                  ? 'flex-row items-center justify-end flex-1'
                  : 'flex-col sm:flex-row sm:items-center w-full'
              }`}
            >
              {/* Search Input with Dynamic Focus & 90deg Icon Rotation */}
              <div className={`ax-search-shell relative flex-1 rounded-xl ${isLandscape ? 'max-w-xs' : 'w-full'}`}>
                <div className="ax-search-icon absolute left-3 top-1/2 -translate-y-1/2 ax-text-muted pointer-events-none flex items-center justify-center">
                  <AxIcon name="search" className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Search tasks..."
                  className="w-full bg-transparent pl-9 pr-9 py-2 text-xs ax-text outline-none"
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="ax-clear-btn absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center ax-text-muted hover:ax-text cursor-pointer"
                  >
                    <AxIcon name="close" className="w-4 h-4" />
                  </button>
                )}
              </div>

              {/* Segmented Filter Pills with Sliding Glider */}
              <div className="ax-pill-track border relative grid grid-cols-3 gap-1 p-1 rounded-xl shrink-0 min-w-[192px]">
                <div
                  aria-hidden="true"
                  className="ax-glider-pill ax-accent-pill border absolute top-1 bottom-1 left-1 w-[calc((100%-16px)/3)] rounded-lg pointer-events-none"
                  style={{
                    transform: `translate3d(calc(${(['all', 'active', 'done'] as const).indexOf(filterTab)} * (100% + 4px)), 0, 0)`
                  }}
                />
                {(['all', 'active', 'done'] as const).map(tab => (
                  <button
                    key={tab}
                    onClick={() => {
                      sound.playClick();
                      setFilterTab(tab);
                    }}
                    className={`relative z-10 px-3 py-1.5 rounded-lg text-xs font-semibold capitalize cursor-pointer text-center ${
                      filterTab === tab
                        ? 'ax-text'
                        : 'ax-text-muted hover:ax-text'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Queue List (Inner scroll on Tablet/Landscape; unified outer scroll on Mobile) */}
        <div
          className={
            isMobile
              ? 'p-3'
              : 'ax-scroll-container flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 lg:p-5 pb-20'
          }
        >
          {visiblePlans.length === 0 ? (
            <div className="axion-surface-l2 py-12 px-4 flex flex-col items-center justify-center text-center gap-3">
              <div className="w-10 h-10 rounded-xl ax-well-chip flex items-center justify-center ax-text-muted">
                <AxIcon name="tasks" className="w-5 h-5" />
              </div>
              <p className="text-xs font-mono ax-text-muted">No tasks in queue</p>
              <button
                onClick={openCreatePlanModal}
                className="ax-tap ax-accent-pill border min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer"
              >
                <AxIcon name="plus" className="w-4 h-4" />
                <span>Add Task</span>
              </button>
            </div>
          ) : (
            (() => {
              const renderTaskRow = (item: PlanItem) => {
                const subConfig = getSubjectConfig(item.subject);
                const isCompleting = Boolean(completingPlanIds[item.id]);
                const isDone = item.status === 'completed';
                const isChecked = isDone || isCompleting;
                const isExiting = Boolean(exitingPlanIds[item.id]);
                const modeColor =
                  item.sessionType === 'Study'
                    ? '#38bdf8'
                    : item.sessionType === 'Exercise'
                    ? '#f43f5e'
                    : '#10b981';

                return (
                  <div
                    key={item.id}
                    className={`col-span-12 ax-task-row axion-surface-l2 p-3.5 sm:p-4 flex ${
                      isLandscape ? 'flex-row items-center' : 'flex-col'
                    } justify-between gap-3 ${
                      isCompleting ? 'is-completing' : isDone ? 'is-completed' : ''
                    } ${isExiting ? 'ax-item-exit' : ''}`}
                  >
                    <div className="flex items-center gap-3.5 min-w-0">
                      {/* Isolated 22x22 High-Visibility Task Checkbox (opens Session Log modal for pending tasks; unchecks completed tasks) */}
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isChecked}
                        data-checked={isChecked ? 'true' : 'false'}
                        onClick={() => {
                          if (!isChecked) {
                            openLogModalFromPlan(item, true);
                          } else {
                            handleTogglePlanComplete(item);
                          }
                        }}
                        className={`task-checkbox-btn ${isChecked ? 'is-checked' : ''}`}
                        title={isChecked ? 'Mark Incomplete' : 'Log & Complete'}
                      >
                        <svg
                          className="w-3.5 h-3.5 pointer-events-none"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="#ffffff"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <polyline className="task-checkbox-tick" points="20 6 9 17 4 12" />
                        </svg>
                      </button>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase tracking-wider border"
                            style={{
                              color: subConfig.color,
                              borderColor: `${subConfig.color}40`,
                              backgroundColor: `${subConfig.color}15`
                            }}
                          >
                            {subConfig.name}
                          </span>
                          <span
                            className="px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold border"
                            style={{
                              color: modeColor,
                              borderColor: `${modeColor}40`,
                              backgroundColor: `${modeColor}15`
                            }}
                          >
                            {item.sessionType}
                          </span>
                          {item.chapter && (
                            <span className="text-xs font-mono ax-text-muted truncate">
                              {item.chapter}
                            </span>
                          )}
                          {(() => {
                            if (item.sessionType === 'Exercise') return null;
                            const matchingLog = loggedSessions.find(
                              l =>
                                l.sessionType !== 'Exercise' &&
                                (l.planId === item.id ||
                                  (l.subject === item.subject &&
                                    l.topic.toLowerCase() === item.topic.toLowerCase()))
                            );
                            const rScore = matchingLog?.retentionScore;
                            if (!rScore) return null;
                            return (
                              <span className="ax-accent-pill border px-2 py-0.5 rounded-md text-[10px] font-mono font-bold tabular-nums">
                                Retention: {rScore}.0 / 10
                              </span>
                            );
                          })()}
                        </div>

                        <h3 className="text-sm font-semibold mt-1 min-w-0">
                          <span
                            className={`ax-task-title-text truncate ${
                              isChecked ? 'ax-text-muted' : 'ax-text'
                            }`}
                          >
                            {item.topic}
                          </span>
                        </h3>
                      </div>
                    </div>

                    {/* Right Actions */}
                    <div className="flex items-center justify-end gap-2 shrink-0 flex-wrap">
                      <div className="ax-well-chip flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-mono tabular-nums">
                        <AxIcon name="time" className="w-3.5 h-3.5 ax-status-emerald" />
                        <span>{item.targetMins}m</span>
                      </div>

                      {item.mcqCount && item.mcqCount > 0 && (
                        <div className="ax-well-chip flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-mono ax-status-amber tabular-nums">
                          <AxIcon name="mcq" className="w-3.5 h-3.5" />
                          <span>{item.mcqCount}</span>
                        </div>
                      )}

                      <button
                        onClick={() => handleDeleteTask(item.id)}
                        className={`ax-tap rounded-lg ax-text-muted hover:ax-status-rose hover:bg-rose-500/10 cursor-pointer flex items-center justify-center ${
                          isMobile ? 'min-w-[44px] min-h-[44px] p-2.5' : 'p-1.5'
                        }`}
                        title="Delete"
                      >
                        <AxIcon name="delete" className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              };

              return (
                <div className="flex flex-col gap-4">
                  {activeVisiblePlans.length > 0 && (
                    <div className="grid grid-cols-12 gap-3">
                      {activeVisiblePlans.map(renderTaskRow)}
                    </div>
                  )}

                  {completedVisiblePlans.length > 0 && (
                    <div className="flex flex-col gap-2.5">
                      {filterTab === 'all' && (
                        <div className="flex items-center gap-2.5 pt-1">
                          <span className="text-[11px] font-mono font-semibold uppercase tracking-wider ax-text-muted">
                            Completed ({completedVisiblePlans.length})
                          </span>
                          <div className="flex-1 h-px bg-[var(--border-glass-subtle)]" />
                        </div>
                      )}
                      <div className="grid grid-cols-12 gap-3">
                        {completedVisiblePlans.map(renderTaskRow)}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()
          )}
        </div>
      </section>

      {/* 4. FULL-VIEWPORT LOCKED NEW TASK / LOG SESSION SIDE SHEET (100dvh, Zero Drag/Shift, Inner-Only Scroll) */}
      {modalOpen && typeof document !== 'undefined' && createPortal(
        <div className="ax-locked-modal-backdrop z-[100] flex justify-end items-end sm:items-stretch">
          <div
            className="absolute inset-0"
            onClick={closeModal}
          />

          {/* Full-Height Locked Edge-Docked Sheet */}
          <div
            onClick={e => e.stopPropagation()}
            className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[440px] lg:w-[480px] rounded-none sm:rounded-l-[24px] ax-window border-l ax-border-glass ax-text"
          >
            {/* Pinned Modal Header */}
            <div className="shrink-0 px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                {modalMode === 'plan' ? (
                  <h3 className="text-lg font-bold tracking-tight ax-text">New Task</h3>
                ) : (
                  <>
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: sessionAccent.hex }}
                    />
                    <h3 className="text-lg font-bold tracking-tight ax-text truncate">
                      {sessionAccent.title}
                    </h3>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase border shrink-0 ${sessionAccent.badgeClass}`}
                    >
                      {todayDateStr}
                    </span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={closeModal}
                className="ax-tap min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip flex items-center justify-center ax-text-secondary hover:ax-text cursor-pointer shrink-0"
                aria-label="Close"
              >
                <AxIcon name="close" className="w-4 h-4" />
              </button>
            </div>

            {modalMode === 'plan' ? (
              <form onSubmit={handleSavePlan} className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <div className="ax-locked-modal-body px-5 py-4 flex flex-col gap-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Subject
                      </label>
                      <select
                        value={planSubject}
                        onChange={e => setPlanSubject(e.target.value as SubjectKey)}
                        className="ios-glass-input px-3.5 py-2.5 text-xs font-semibold ax-text"
                      >
                        {subjects.map(s => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Mode
                      </label>
                      <div className="ax-pill-track border relative grid grid-cols-3 gap-1 p-1 rounded-xl">
                        <div
                          aria-hidden="true"
                          className="ax-glider-pill ax-accent-pill border absolute top-1 bottom-1 left-1 w-[calc((100%-16px)/3)] rounded-lg pointer-events-none"
                          style={{
                            transform: `translate3d(calc(${(['Study', 'Revise', 'Exercise'] as SessionMode[]).indexOf(planMode)} * (100% + 4px)), 0, 0)`
                          }}
                        />
                        {(['Study', 'Revise', 'Exercise'] as SessionMode[]).map(m => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setPlanMode(m)}
                            className={`relative z-10 py-1.5 rounded-lg text-xs font-semibold cursor-pointer text-center ${
                              planMode === m
                                ? 'ax-text'
                                : 'ax-text-muted hover:ax-text'
                            }`}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Chapter
                      </label>
                      <input
                        type="text"
                        value={planChapter}
                        onChange={e => setPlanChapter(e.target.value)}
                        placeholder="e.g. Electrostatics"
                        className="ios-glass-input px-3.5 py-2.5 text-xs ax-text"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Topic
                      </label>
                      <input
                        type="text"
                        required
                        value={planTopic}
                        onChange={e => setPlanTopic(e.target.value)}
                        placeholder="e.g. Gauss Law Applications"
                        className="ios-glass-input px-3.5 py-2.5 text-xs ax-text"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3.5">
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Target (Mins)
                      </label>
                      <input
                        type="number"
                        min={5}
                        max={360}
                        value={planTargetMins}
                        onChange={e => setPlanTargetMins(Number(e.target.value))}
                        className="ios-glass-input px-3.5 py-2.5 text-xs font-mono ax-text tabular-nums"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Target MCQs
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={planMcqCount}
                        onChange={e => setPlanMcqCount(e.target.value)}
                        placeholder="0"
                        className="ios-glass-input px-3.5 py-2.5 text-xs font-mono ax-text tabular-nums"
                      />
                    </div>
                  </div>
                </div>

                <div className="shrink-0 px-5 py-3.5 border-t ax-border-subtle ax-header-glass flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={closeModal}
                    className="ax-tap ax-well-chip min-h-[44px] px-4 py-2.5 rounded-xl text-xs font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="ax-tap ax-accent-btn border min-h-[44px] px-5 py-2.5 rounded-xl font-bold text-xs cursor-pointer disabled:opacity-50"
                  >
                    {isSubmitting ? 'Adding...' : 'Add Task'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleSaveSession} className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <div className="ax-locked-modal-body px-5 py-4 flex flex-col gap-4">
                  {/* Locked Task Summary Pill */}
                  <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-3">
                    <div className="flex flex-col min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase"
                          style={{
                            color: getSubjectConfig(logSubject).color,
                            backgroundColor: `${getSubjectConfig(logSubject).color}18`
                          }}
                        >
                          {getSubjectConfig(logSubject).name}
                        </span>
                        {logChapter && (
                          <span className="text-xs font-mono ax-text-muted truncate">
                            {logChapter}
                          </span>
                        )}
                      </div>
                      <span className="text-sm font-semibold ax-text truncate mt-1">
                        {logTopic || logChapter}
                      </span>
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-lg text-xs font-mono font-bold border shrink-0 ${sessionAccent.badgeClass}`}
                    >
                      {logMode}
                    </span>
                  </div>

                  {/* STUDY SESSION MODAL */}
                  {logMode === 'Study' && (
                    <>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-status-sky">
                            Study Mins
                          </label>
                          <input
                            type="number"
                            min={1}
                            required
                            value={logActiveMins}
                            onChange={e => setLogActiveMins(Number(e.target.value))}
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Checking Mins
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logCheckingMins}
                            onChange={e => setLogCheckingMins(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5 col-span-2 sm:col-span-1">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            MCQs
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logMcqCount}
                            onChange={e => setLogMcqCount(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Page Start
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logStartPage}
                            onChange={e => setLogStartPage(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Page End
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logEndPage}
                            onChange={e => setLogEndPage(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Errors
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logErrors}
                            onChange={e => setLogErrors(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                          Notes
                        </label>
                        <textarea
                          rows={2}
                          value={logNotes}
                          onChange={e => setLogNotes(e.target.value)}
                          placeholder="Key concepts and formulas..."
                          className="ios-glass-input px-3.5 py-2 text-xs ax-text resize-none"
                        />
                      </div>
                    </>
                  )}

                  {/* EXERCISE SESSION MODAL */}
                  {logMode === 'Exercise' && (
                    <>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-status-rose">
                            Practice Mins
                          </label>
                          <input
                            type="number"
                            min={1}
                            required
                            value={logActiveMins}
                            onChange={e => setLogActiveMins(Number(e.target.value))}
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Checking Mins
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logCheckingMins}
                            onChange={e => setLogCheckingMins(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            MCQs
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logMcqCount}
                            onChange={e => setLogMcqCount(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-status-rose">
                            Errors
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logErrors}
                            onChange={e => setLogErrors(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            VSA Qs
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logVsaCount}
                            onChange={e => setLogVsaCount(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            SA Qs
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logSaCount}
                            onChange={e => setLogSaCount(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            LA Qs
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logLaCount}
                            onChange={e => setLogLaCount(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="text-[10px] font-mono uppercase tracking-wider ax-status-rose">
                          Friction Notes
                        </label>
                        <textarea
                          rows={2}
                          value={logFrictionNotes}
                          onChange={e => setLogFrictionNotes(e.target.value)}
                          placeholder="Traps, calculation slips, or conceptual blocks..."
                          className="ios-glass-input px-3.5 py-2 text-xs ax-text resize-none"
                        />
                      </div>
                    </>
                  )}

                  {/* REVISION SESSION MODAL */}
                  {logMode === 'Revise' && (
                    <>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-status-emerald">
                            Revision Mins
                          </label>
                          <input
                            type="number"
                            min={1}
                            required
                            value={logActiveMins}
                            onChange={e => setLogActiveMins(Number(e.target.value))}
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Page Start
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logStartPage}
                            onChange={e => setLogStartPage(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5 col-span-2 sm:col-span-1">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Page End
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logEndPage}
                            onChange={e => setLogEndPage(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            MCQs
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logMcqCount}
                            onChange={e => setLogMcqCount(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                            Errors
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={logErrors}
                            onChange={e => setLogErrors(e.target.value)}
                            placeholder="0"
                            className="ios-glass-input px-3 py-2 text-xs font-mono ax-text tabular-nums"
                          />
                        </div>
                      </div>

                      <RetentionSlider
                        initialValue={logRetention}
                        onCommit={setLogRetention}
                      />

                      <div className="axion-surface-l2 p-3 rounded-xl border ax-border-glass flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex flex-col gap-0.5 min-w-0">
                            <span className="text-xs font-semibold ax-text">
                              Did you discover a major conceptual error?
                            </span>
                            <span className="text-[10px] ax-text-muted leading-snug">
                              Only flag fundamental misunderstandings; ignore minor forgotten details.
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                sound.playClick();
                                setLogMajorConceptualError(false);
                              }}
                              className={`ax-pressable min-h-[34px] px-3 py-1 rounded-lg text-xs font-mono font-semibold border cursor-pointer ${
                                !logMajorConceptualError
                                  ? 'ax-accent-btn font-bold'
                                  : 'ax-well-chip hover:opacity-90'
                              }`}
                            >
                              No
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                sound.playClick();
                                setLogMajorConceptualError(true);
                              }}
                              className={`ax-pressable min-h-[34px] px-3 py-1 rounded-lg text-xs font-mono font-semibold border cursor-pointer ${
                                logMajorConceptualError
                                  ? 'bg-rose-500/20 border-rose-500/60 ax-status-rose font-bold'
                                  : 'ax-well-chip hover:opacity-90'
                              }`}
                            >
                              Yes
                            </button>
                          </div>
                        </div>
                      </div>

                      {liveRevisionPreview && (
                        <div
                          className={`border px-3 py-1.5 rounded-xl flex items-center justify-between text-[11px] font-mono tabular-nums ${
                            liveRevisionPreview.hasPendingErrorCorrection
                              ? 'bg-amber-500/15 border-amber-500/40 ax-status-amber'
                              : 'ax-accent-pill'
                          }`}
                        >
                          <span>
                            {liveRevisionPreview.hasPendingErrorCorrection
                              ? `Corrective Review • Stage ${liveRevisionPreview.stageIndex + 1}/${liveRevisionPreview.totalStages} • +${liveRevisionPreview.intervalDays}d`
                              : `Stage ${liveRevisionPreview.stageIndex + 1}/${liveRevisionPreview.totalStages} • +${liveRevisionPreview.intervalDays}d`}
                          </span>
                          <span>{liveRevisionPreview.dueDate}</span>
                        </div>
                      )}

                      <div className="flex flex-col gap-1.5">
                        <label className="text-[10px] font-mono uppercase tracking-wider ax-status-emerald">
                          Error Takeaways
                        </label>
                        <textarea
                          rows={2}
                          value={logNotes}
                          onChange={e => setLogNotes(e.target.value)}
                          placeholder="Recall gaps and takeaways..."
                          className="ios-glass-input px-3.5 py-2 text-xs ax-text resize-none"
                        />
                      </div>
                    </>
                  )}

                  {/* Scratchpad Attachment */}
                  <div className="flex items-center justify-between gap-3">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleScratchpadUpload}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="ax-tap ax-well-chip px-3 py-2 rounded-xl text-xs font-mono flex items-center gap-2 cursor-pointer"
                    >
                      <AxIcon name="notes" className="w-4 h-4 ax-status-sky" />
                      <span>{logScratchpad ? 'Change Scratchpad' : 'Attach Scratchpad'}</span>
                    </button>

                    {logScratchpad && (
                      <button
                        type="button"
                        onClick={() => setLogScratchpad(undefined)}
                        className="text-xs font-mono ax-status-rose hover:underline cursor-pointer"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>

                <div className="shrink-0 px-5 py-3.5 border-t ax-border-subtle ax-header-glass flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={closeModal}
                    className="ax-tap ax-well-chip min-h-[44px] px-4 py-2.5 rounded-xl text-xs font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className={`ax-tap min-h-[44px] px-5 py-2.5 rounded-xl font-bold text-xs cursor-pointer disabled:opacity-50 ${sessionAccent.buttonClass}`}
                  >
                    {isSubmitting ? 'Saving...' : 'Complete'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
