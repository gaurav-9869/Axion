import React, { useState, useMemo, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { LogItem, PlanItem, getLocalDateString } from '../types';
import { useSubjects } from '../context/SubjectContext';
import { AxIcon } from './AxionIcons';
import { sound } from '../utils/sound';
import { useViewportProfile, useModalViewportGuard } from '../hooks/useViewportProfile';
import {
  buildRevisionTopicGroups,
  queueTopicForToday,
  deleteIndividualSession,
  deleteEntireTopicHistory,
  mergeSelectedTopics,
  synthesizeUnifiedTopicTitle,
  UrgencyFilter,
  RevisionTopicGroup
} from '../services/revisionService';

export interface RevisionProps {
  logs: LogItem[];
  setLogs: React.Dispatch<React.SetStateAction<LogItem[]>>;
  currentPlan: PlanItem[];
  setMorningPlan: React.Dispatch<React.SetStateAction<PlanItem[]>>;
}

export default function Revision({
  logs,
  setLogs,
  currentPlan,
  setMorningPlan
}: RevisionProps) {
  const { subjects, getSubjectConfig } = useSubjects();
  const profile = useViewportProfile();
  const isMobile = profile === 'mobile';
  const isLandscape = profile === 'landscape';
  const todayDateStr = useMemo(() => getLocalDateString(0), []);

  // Filter & Search States
  const [searchQuery, setSearchQuery] = useState('');
  const [urgencyFilter, setUrgencyFilter] = useState<UrgencyFilter>('All');
  const [statusFilter, setStatusFilter] = useState<'All' | 'Queued' | 'Pending'>('All');
  const [subjectFilter, setSubjectFilter] = useState<string>('All');
  const [intervalVersion, setIntervalVersion] = useState(0);

  useEffect(() => {
    const onIntervalsUpdated = () => setIntervalVersion(v => v + 1);
    window.addEventListener('axion-intervals-updated', onIntervalsUpdated);
    return () => window.removeEventListener('axion-intervals-updated', onIntervalsUpdated);
  }, []);

  // Selected Topic Key for Details Inspector (Modal defaults strictly to false)
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);

  // Multi-Select Merge State
  const [selectedForMerge, setSelectedForMerge] = useState<string[]>([]);
  const [mergedTargetName, setMergedTargetName] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [recentlyMergedKey, setRecentlyMergedKey] = useState<string | null>(null);

  // Animated Exit State for Inline Deletion (200ms slide-collapse before removal)
  const [exitingTopicKeys, setExitingTopicKeys] = useState<Record<string, boolean>>({});
  const [exitingSessionIds, setExitingSessionIds] = useState<Record<string, boolean>>({});

  // Full-Screen Scratchpad Zoom Preview (defaults strictly to null)
  const [previewImage, setPreviewImage] = useState<string | null>(null);

  // Strictly close Topic Details sheet and scratchpad zoom on tab switch, screen rotation, resize, or Escape
  useModalViewportGuard(isDetailsModalOpen, () => setIsDetailsModalOpen(false));
  useModalViewportGuard(Boolean(previewImage), () => setPreviewImage(null));

  // Build Adaptive Topic Groups
  const allGroups = useMemo(
    () => buildRevisionTopicGroups(logs, currentPlan, todayDateStr),
    [logs, currentPlan, todayDateStr, intervalVersion]
  );

  // Filtered Topic Queue
  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allGroups.filter(g => {
      if (urgencyFilter !== 'All' && g.urgency !== urgencyFilter) return false;
      if (statusFilter === 'Queued' && !g.isQueuedToday) return false;
      if (statusFilter === 'Pending' && g.isQueuedToday) return false;
      if (subjectFilter !== 'All' && g.subject !== subjectFilter) return false;
      if (q) {
        const matchTopic = g.topic.toLowerCase().includes(q);
        const matchChapter = (g.chapter || '').toLowerCase().includes(q);
        const matchSub = g.subject.toLowerCase().includes(q);
        if (!matchTopic && !matchChapter && !matchSub) return false;
      }
      return true;
    });
  }, [allGroups, urgencyFilter, statusFilter, subjectFilter, searchQuery]);

  // Active Group for Right-Pane Details Inspector
  const activeGroup: RevisionTopicGroup | null = useMemo(() => {
    if (selectedKey) {
      const found = allGroups.find(g => g.key === selectedKey);
      if (found) return found;
    }
    return filteredGroups[0] || null;
  }, [allGroups, filteredGroups, selectedKey]);

  // Queue Topic into Today's Plan
  const handleQueueTopic = async (group: RevisionTopicGroup, e: React.MouseEvent) => {
    e.stopPropagation();
    if (group.isQueuedToday || isProcessing) return;
    setIsProcessing(true);
    try {
      const updatedPlan = await queueTopicForToday(group, currentPlan, todayDateStr);
      setMorningPlan(updatedPlan);
      sound.playTap();
    } finally {
      setIsProcessing(false);
    }
  };

  // Delete Entire Topic Group (Slide-Collapse Exit over 180ms)
  const handleDeleteTopicGroup = (group: RevisionTopicGroup, e: React.MouseEvent) => {
    e.stopPropagation();
    if (isProcessing || exitingTopicKeys[group.key]) return;
    const isMasteredChapter =
      group.stageIndex >= Math.max(0, group.totalStages - 1) && group.averageRetention >= 8;
    if (isMasteredChapter) {
      sound.playMilestone();
    } else {
      sound.playTap();
    }
    setExitingTopicKeys(prev => ({ ...prev, [group.key]: true }));
    setSelectedForMerge(prev => prev.filter(k => k !== group.key));

    setTimeout(async () => {
      setIsProcessing(true);
      try {
        const updatedLogs = await deleteEntireTopicHistory(group, logs);
        setLogs(updatedLogs);
        if (selectedKey === group.key) {
          setSelectedKey(null);
        }
      } finally {
        setExitingTopicKeys(prev => {
          const next = { ...prev };
          delete next[group.key];
          return next;
        });
        setIsProcessing(false);
      }
    }, 180);
  };

  // Delete Single Historical Session inside Details Inspector (Slide-Collapse Exit over 180ms)
  const handleDeleteSingleSession = (sessionId: string) => {
    if (isProcessing || exitingSessionIds[sessionId]) return;
    sound.playClick();
    setExitingSessionIds(prev => ({ ...prev, [sessionId]: true }));

    setTimeout(async () => {
      setIsProcessing(true);
      try {
        const updatedLogs = await deleteIndividualSession(sessionId, logs);
        setLogs(updatedLogs);
      } finally {
        setExitingSessionIds(prev => {
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        setIsProcessing(false);
      }
    }, 180);
  };

  // Toggle Topic Selection via Checkbox
  const toggleSelectForMerge = (key: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    sound.playToggle();
    setSelectedForMerge(prev => {
      const next = prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key];
      if (next.length >= 2) {
        const selectedGroups = allGroups.filter(g => next.includes(g.key));
        setMergedTargetName(synthesizeUnifiedTopicTitle(selectedGroups.map(g => g.topic)));
      } else if (next.length === 1) {
        const firstGroup = allGroups.find(g => g.key === next[0]);
        if (firstGroup) setMergedTargetName(firstGroup.topic);
      } else {
        setMergedTargetName('');
      }
      return next;
    });
  };

  // Execute Topic Consolidation Merge
  const handleExecuteMerge = async () => {
    if (selectedForMerge.length < 2 || isProcessing) return;
    const groupsToMerge = allGroups.filter(g => selectedForMerge.includes(g.key));
    if (groupsToMerge.length < 2) return;

    const targetTopic =
      mergedTargetName.trim() ||
      synthesizeUnifiedTopicTitle(groupsToMerge.map(g => g.topic));
    const primaryGroup = groupsToMerge[0];
    const distinctChapters = Array.from(
      new Set(groupsToMerge.map(g => g.chapter).filter(Boolean))
    );
    const unifiedChapter = distinctChapters.join(' + ') || primaryGroup.chapter;
    const targetKey = `${primaryGroup.subject.toLowerCase()}::${targetTopic.toLowerCase()}${
      unifiedChapter ? `::${unifiedChapter.toLowerCase()}` : ''
    }`;

    setIsProcessing(true);
    try {
      const updatedLogs = await mergeSelectedTopics(
        groupsToMerge,
        targetTopic,
        unifiedChapter,
        logs
      );
      setLogs(updatedLogs);
      setSelectedForMerge([]);
      setMergedTargetName('');
      setSelectedKey(targetKey);
      setRecentlyMergedKey(targetKey);
      sound.playLogSave();
      setTimeout(() => setRecentlyMergedKey(null), 450);
    } finally {
      setIsProcessing(false);
    }
  };

  const renderUrgencyPill = (urgency: RevisionTopicGroup['urgency']) => {
    if (urgency === 'Overdue') {
      return (
        <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase tracking-wider bg-rose-500/15 ax-status-rose border border-rose-500/30">
          Overdue
        </span>
      );
    }
    if (urgency === 'Due Today') {
      return (
        <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase tracking-wider bg-amber-500/15 ax-status-amber border border-amber-500/30">
          Due Today
        </span>
      );
    }
    return (
      <span className="ax-accent-pill border px-2 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase tracking-wider">
        Upcoming
      </span>
    );
  };

  const renderDetailsInspectorBody = () => {
    if (!activeGroup) {
      return (
        <div className="axion-surface-l2 py-12 px-4 flex flex-col items-center justify-center text-center gap-2">
          <AxIcon name="notes" className="w-5 h-5 ax-text-muted" />
          <p className="text-xs font-mono ax-text-muted">Select a topic to inspect</p>
        </div>
      );
    }

    return (
      <div key={activeGroup.key} className="ax-inspector-drift flex flex-col gap-4">
        {/* Active Topic Header Box */}
        <div className="axion-surface-l2 p-4 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span
              className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase"
              style={{
                color: getSubjectConfig(activeGroup.subject).color,
                backgroundColor: `${getSubjectConfig(activeGroup.subject).color}18`
              }}
            >
              {getSubjectConfig(activeGroup.subject).name}
            </span>
            {renderUrgencyPill(activeGroup.urgency)}
          </div>
          <h3 className="text-base font-bold ax-text leading-snug">
            {activeGroup.topic}
          </h3>
          {activeGroup.chapter && (
            <span className="text-xs font-mono ax-text-muted">
              {activeGroup.chapter}
            </span>
          )}
        </div>

        {/* 2x2 Summary Metrics Grid */}
        <div className="grid grid-cols-2 gap-3">
          <div className="axion-surface-l2 p-3.5 flex flex-col gap-1">
            <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
              Total Time
            </span>
            <span className="text-lg font-bold font-mono ax-text tabular-nums">
              {activeGroup.totalStudyMins + activeGroup.totalPracticeMins}m
            </span>
          </div>

          <div className="axion-surface-l2 p-3.5 flex flex-col gap-1">
            <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
              Sessions
            </span>
            <span className="text-lg font-bold font-mono ax-text tabular-nums">
              {activeGroup.sessionCount}
            </span>
          </div>

          <div className="axion-surface-l2 p-3.5 flex flex-col gap-1">
            <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
              Avg Score
            </span>
            <span className="text-lg font-bold font-mono ax-status-emerald tabular-nums">
              {activeGroup.averageRetention}/10
            </span>
          </div>

          <div className="axion-surface-l2 p-3.5 flex flex-col gap-1">
            <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
              Next Interval
            </span>
            <span className="text-lg font-bold font-mono ax-status-sky tabular-nums">
              +{activeGroup.intervalDays}d
            </span>
          </div>
        </div>

        {/* Chronological Session History Sub-Header */}
        <div className="flex items-center justify-between pt-1">
          <h4 className="text-xs font-bold uppercase tracking-wider ax-text-secondary">
            History
          </h4>
          <span className="text-[11px] font-mono ax-text-muted tabular-nums">
            {activeGroup.sessions.length} entries
          </span>
        </div>

        {/* Session History Cards */}
        <div className="flex flex-col gap-2.5">
          {activeGroup.sessions.map(session => {
            const dateLabel = session.timestamp
              ? getLocalDateString(0, new Date(session.timestamp))
              : todayDateStr;
            const modeColor =
              session.sessionType === 'Study'
                ? '#38bdf8'
                : session.sessionType === 'Exercise'
                ? '#f43f5e'
                : '#10b981';
            const isSessionExiting = Boolean(exitingSessionIds[session.id]);

            return (
              <div
                key={session.id}
                className={`axion-surface-l2 p-3.5 flex flex-col gap-2.5 ${
                  isSessionExiting ? 'ax-item-exit' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="px-2 py-0.5 rounded text-[10px] font-mono font-bold border"
                      style={{
                        color: modeColor,
                        borderColor: `${modeColor}40`,
                        backgroundColor: `${modeColor}15`
                      }}
                    >
                      {session.sessionType}
                    </span>
                    <span className="text-xs font-mono ax-text-secondary tabular-nums">
                      {dateLabel}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleDeleteSingleSession(session.id)}
                    className={`ax-pressable rounded-lg ax-text-muted hover:ax-status-rose hover:bg-rose-500/10 cursor-pointer flex items-center justify-center ${
                      isMobile ? 'min-w-[44px] min-h-[44px] p-2.5' : 'p-1.5'
                    }`}
                    title="Delete Session"
                  >
                    <svg className="ax-icon w-3.5 h-3.5">
                      <use href="#ax-delete" />
                    </svg>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono ax-text-secondary tabular-nums">
                  <span className="ax-well-chip px-2 py-0.5 rounded">
                    {session.activeMins || 0}m
                  </span>
                  {session.mcqCount && session.mcqCount > 0 ? (
                    <span className="ax-well-chip px-2 py-0.5 rounded ax-status-amber">
                      {session.mcqCount} MCQs
                    </span>
                  ) : null}
                  {session.startPage !== undefined && session.endPage !== undefined ? (
                    <span className="ax-well-chip px-2 py-0.5 rounded ax-status-sky">
                      Pgs {session.startPage}–{session.endPage}
                    </span>
                  ) : null}
                  {session.retentionScore ? (
                    <span className="ax-accent-pill border px-2 py-0.5 rounded">
                      {session.retentionScore}/10
                    </span>
                  ) : null}
                  {session.majorConceptualError ? (
                    <span className="px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/35 ax-status-rose font-semibold">
                      Major Concept Error
                    </span>
                  ) : null}
                </div>

                {(session.notes || session.frictionAnalysis) && (
                  <p className="text-xs ax-text-secondary glass-inner-well p-2.5 rounded-lg leading-relaxed">
                    {session.notes || session.frictionAnalysis}
                  </p>
                )}

                {session.scratchpadImage && (
                  <button
                    type="button"
                    onClick={() => {
                      sound.playModalOpen();
                      setPreviewImage(session.scratchpadImage!);
                    }}
                    className="ax-pressable relative group overflow-hidden rounded-lg border ax-border-glass h-20 w-full glass-inner-well cursor-pointer"
                  >
                    <img
                      src={session.scratchpadImage}
                      alt="Scratchpad"
                      className="w-full h-full object-cover opacity-85 group-hover:opacity-100 transition-opacity"
                    />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div
      className={`w-full flex-1 min-h-0 flex flex-col select-none ${
        isMobile ? 'ax-scroll-container overflow-y-auto overscroll-y-contain pb-24' : 'h-full overflow-hidden'
      }`}
    >
      {/* WORKSPACE LAYOUT:
          - Landscape (Xiaomi Pad 8 Landscape ~1067x712 & Desktop): 12-Col Dual-Pane (7 / 5) with independent inner scrolling
          - Portrait / Split-Screen: Single-column inner scroll queue + locked 100dvh Topic Details sheet
          - Mobile: Single scroll flow where ONLY the search bar line sticks at top-0 */}
      <div
        className={
          isMobile
            ? 'flex flex-col'
            : `flex-1 min-h-0 overflow-hidden ${
                isLandscape ? 'grid grid-cols-12 gap-4' : 'flex flex-col'
              }`
        }
      >
        {/* LEFT / PRIMARY PANE */}
        <section
          className={`${
            isLandscape ? 'col-span-7 h-full' : isMobile ? '' : 'flex-1'
          } axion-surface-l1 flex flex-col ${isMobile ? '' : 'min-h-0 overflow-hidden'}`}
        >
          {isMobile ? (
            <>
              {/* Mobile Title & Assistant Row (Scrolls away naturally) */}
              <div className="px-3 pt-3 pb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <h2 className="text-base font-bold tracking-tight ax-text">Revision</h2>
                  <span className="text-xs font-mono ax-accent-pill border px-2.5 py-0.5 rounded-lg tabular-nums">
                    {filteredGroups.length}
                  </span>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {selectedForMerge.length > 0 && (
                    <button
                      onClick={() => {
                        sound.playClick();
                        setSelectedForMerge([]);
                        setMergedTargetName('');
                      }}
                      className="ax-pressable px-3 min-h-[44px] py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 border cursor-pointer ax-well-chip hover:opacity-90"
                    >
                      <span>Clear ({selectedForMerge.length})</span>
                    </button>
                  )}

                  <button
                    onClick={() => {
                      window.dispatchEvent(new CustomEvent('axion-toggle-chatbot'));
                    }}
                    className="ax-pressable px-3.5 min-h-[44px] py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 border cursor-pointer ax-accent-pill"
                    title="Assistant"
                  >
                    <AxIcon name="chat" className="w-4 h-4" />
                    <span>Assistant</span>
                  </button>
                </div>
              </div>

              {/* Mobile: ONLY Search Bar Line Freezes at Top */}
              <div className="sticky top-0 z-20 mx-2 px-2 py-1.5 rounded-2xl ax-sticky-search-bar">
                <div className="ax-search-shell relative w-full rounded-xl">
                  <div className="ax-search-icon absolute left-3 top-1/2 -translate-y-1/2 ax-text-muted pointer-events-none flex items-center justify-center">
                    <AxIcon name="search" className="w-4 h-4" />
                  </div>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder="Search topics..."
                    className="w-full bg-transparent pl-9 pr-9 text-xs ax-text placeholder:opacity-55 outline-none min-h-[44px] py-2"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => setSearchQuery('')}
                      className="ax-clear-btn absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center ax-text-muted hover:opacity-100 cursor-pointer"
                    >
                      <AxIcon name="close" className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {/* Mobile Filter Selects (Scrolls away naturally below the sticky search line) */}
              <div className="px-3 pt-2.5 pb-1 grid grid-cols-3 gap-1.5">
                <select
                  value={urgencyFilter}
                  onChange={e => setUrgencyFilter(e.target.value as UrgencyFilter)}
                  className="ios-glass-input w-full px-2 min-h-[44px] py-2 text-xs font-semibold ax-text cursor-pointer"
                >
                  <option value="All">Urgency ▾</option>
                  <option value="Overdue">Overdue</option>
                  <option value="Due Today">Due Today</option>
                  <option value="Upcoming">Upcoming</option>
                </select>

                <select
                  value={statusFilter}
                  onChange={e => setStatusFilter(e.target.value as 'All' | 'Queued' | 'Pending')}
                  className="ios-glass-input w-full px-2 min-h-[44px] py-2 text-xs font-semibold ax-text cursor-pointer"
                >
                  <option value="All">Status ▾</option>
                  <option value="Pending">Pending</option>
                  <option value="Queued">Queued</option>
                </select>

                <select
                  value={subjectFilter}
                  onChange={e => setSubjectFilter(e.target.value)}
                  className="ios-glass-input w-full px-2 min-h-[44px] py-2 text-xs font-semibold ax-text cursor-pointer"
                >
                  <option value="All">Subject ▾</option>
                  {subjects.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            </>
          ) : (
            /* Tablet & Landscape Sticky Pinned Header, Search & Filter Controls */
            <div
              className={`sticky top-0 z-20 shrink-0 border-b ax-border-subtle ax-header-glass flex flex-col gap-3 ${
                isLandscape ? 'p-5 pb-3.5' : 'p-4 pb-3'
              }`}
            >
              {/* Header Row */}
              <div className="flex items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <h2 className="text-base font-bold tracking-tight ax-text">Revision</h2>
                  <span className="text-xs font-mono ax-accent-pill border px-2.5 py-0.5 rounded-lg tabular-nums">
                    {filteredGroups.length}
                  </span>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {selectedForMerge.length > 0 && (
                    <button
                      onClick={() => {
                        sound.playClick();
                        setSelectedForMerge([]);
                        setMergedTargetName('');
                      }}
                      className="ax-pressable px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 border cursor-pointer ax-well-chip hover:opacity-90"
                    >
                      <span>Clear ({selectedForMerge.length})</span>
                    </button>
                  )}

                  <button
                    onClick={() => {
                      window.dispatchEvent(new CustomEvent('axion-toggle-chatbot'));
                    }}
                    className="ax-pressable px-3.5 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 border cursor-pointer ax-accent-pill"
                    title="Assistant"
                  >
                    <AxIcon name="chat" className="w-4 h-4" />
                    <span>Assistant</span>
                  </button>
                </div>
              </div>

              {/* Filter Row: Search Input + Urgency + Status + Subject */}
              <div className="grid grid-cols-12 gap-2">
                <div className="ax-search-shell relative rounded-xl col-span-5">
                  <div className="ax-search-icon absolute left-3 top-1/2 -translate-y-1/2 ax-text-muted pointer-events-none flex items-center justify-center">
                    <AxIcon name="search" className="w-4 h-4" />
                  </div>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder="Search topics..."
                    className="w-full bg-transparent pl-9 pr-9 py-2 text-xs ax-text placeholder:opacity-55 outline-none"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => setSearchQuery('')}
                      className="ax-clear-btn absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center ax-text-muted hover:opacity-100 cursor-pointer"
                    >
                      <AxIcon name="close" className="w-4 h-4" />
                    </button>
                  )}
                </div>

                <div className="col-span-7 grid grid-cols-12 gap-2">
                  <div className="col-span-5">
                    <select
                      value={urgencyFilter}
                      onChange={e => setUrgencyFilter(e.target.value as UrgencyFilter)}
                      className="ios-glass-input w-full px-3 py-2 text-xs font-semibold ax-text cursor-pointer"
                    >
                      <option value="All">All Urgencies ▾</option>
                      <option value="Overdue">Overdue</option>
                      <option value="Due Today">Due Today</option>
                      <option value="Upcoming">Upcoming</option>
                    </select>
                  </div>

                  <div className="col-span-4">
                    <select
                      value={statusFilter}
                      onChange={e => setStatusFilter(e.target.value as 'All' | 'Queued' | 'Pending')}
                      className="ios-glass-input w-full px-3 py-2 text-xs font-semibold ax-text cursor-pointer"
                    >
                      <option value="All">All ▾</option>
                      <option value="Pending">Pending</option>
                      <option value="Queued">Queued</option>
                    </select>
                  </div>

                  <div className="col-span-3">
                    <select
                      value={subjectFilter}
                      onChange={e => setSubjectFilter(e.target.value)}
                      className="ios-glass-input w-full px-2.5 py-2 text-xs font-semibold ax-text cursor-pointer"
                    >
                      <option value="All">Subj ▾</option>
                      {subjects.map(s => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Topic Queue Cards (Inner scroll on Tablet/Landscape; unified outer scroll on Mobile) */}
          <div
            className={
              isMobile
                ? 'p-3 flex flex-col gap-3'
                : 'ax-scroll-container flex-1 min-h-0 overflow-y-auto overscroll-y-contain flex flex-col gap-3 p-4 lg:p-5 pb-20'
            }
          >
            {filteredGroups.length === 0 ? (
              <div className="axion-surface-l2 py-12 px-4 flex flex-col items-center justify-center text-center gap-2.5">
                <div className="w-10 h-10 rounded-xl ax-well-chip flex items-center justify-center ax-text-muted">
                  <AxIcon name="revise" className="w-5 h-5" />
                </div>
                <p className="text-xs font-mono ax-text-muted">No topics match filters</p>
              </div>
            ) : (
              filteredGroups.map(group => {
                const subConfig = getSubjectConfig(group.subject);
                const isSelected = activeGroup?.key === group.key;
                const isCheckedForMerge = selectedForMerge.includes(group.key);
                const isExiting = Boolean(exitingTopicKeys[group.key]);
                const isRecentlyMerged = recentlyMergedKey === group.key;

                return (
                  <div
                    key={group.key}
                    onClick={() => {
                      setSelectedKey(group.key);
                      if (!isLandscape) {
                        sound.playModalOpen();
                        setIsDetailsModalOpen(true);
                      } else {
                        sound.playTap();
                      }
                    }}
                    className={`ax-card p-3.5 sm:p-4 flex flex-col gap-3 cursor-pointer ${
                      isExiting ? 'ax-item-exit' : ''
                    } ${isRecentlyMerged ? 'ax-merge-flash' : ''}`}
                    style={
                      isCheckedForMerge
                        ? {
                            borderColor: 'var(--accent-primary)',
                            backgroundColor: 'var(--accent-soft)'
                          }
                        : isSelected && isLandscape
                        ? { borderColor: 'var(--border-tint)' }
                        : undefined
                    }
                  >
                    {/* Top Row */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={isCheckedForMerge}
                          data-checked={isCheckedForMerge ? 'true' : 'false'}
                          onClick={e => toggleSelectForMerge(group.key, e)}
                          className={`task-checkbox-btn ${isCheckedForMerge ? 'is-checked' : ''}`}
                          title="Select to Merge"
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

                        {group.chapter && (
                          <span className="text-xs font-mono ax-text-muted truncate">
                            {group.chapter}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {renderUrgencyPill(group.urgency)}

                        <button
                          type="button"
                          onClick={e => handleDeleteTopicGroup(group, e)}
                          className={`ax-pressable rounded-lg ax-text-muted hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer flex items-center justify-center ${
                            isMobile ? 'min-w-[44px] min-h-[44px] p-2.5' : 'p-1.5'
                          }`}
                          title="Delete"
                        >
                          <svg className="ax-icon w-4 h-4">
                            <use href="#ax-delete" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    {/* Middle Row: Topic Name */}
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-[15px] sm:text-[16px] font-bold ax-text leading-snug truncate">
                        {group.topic}
                      </h3>
                      <span className="text-xs font-mono ax-text-muted tabular-nums shrink-0">
                        Due {group.nextReviewDate}
                      </span>
                    </div>

                    {/* Bottom Row: Tabular Metadata + Queue Button */}
                    <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t ax-border-subtle">
                      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-[11px] font-mono ax-text-secondary tabular-nums">
                        <span className="px-2 py-0.5 rounded ax-well-chip">
                          Study: {group.totalStudyMins}m
                        </span>
                        <span className="px-2 py-0.5 rounded ax-well-chip">
                          Practice: {group.totalPracticeMins}m
                        </span>
                        {group.totalMcqs > 0 && (
                          <span className="px-2 py-0.5 rounded ax-well-chip ax-status-amber">
                            {group.totalMcqs} MCQs
                          </span>
                        )}
                        {group.pageRange && (
                          <span className="px-2 py-0.5 rounded ax-well-chip ax-status-sky">
                            Pgs {group.pageRange}
                          </span>
                        )}
                        <span className="px-2 py-0.5 rounded ax-accent-pill border font-semibold">
                          Retention: {group.averageRetention.toFixed(1)} / 10
                        </span>
                        <span className="px-2 py-0.5 rounded ax-well-chip ax-status-sky font-semibold">
                          Stage {group.stageIndex + 1}/{group.totalStages}
                        </span>
                        {group.hasPendingErrorCorrection && (
                          <span className="px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/35 ax-status-rose font-semibold">
                            Corrective Review
                          </span>
                        )}
                        {group.isCompressed && (
                          <span className="px-2 py-0.5 rounded ax-well-chip ax-status-amber font-semibold">
                            Final Stretch
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={e => handleQueueTopic(group, e)}
                        disabled={group.isQueuedToday || isProcessing}
                        className={`ax-pressable rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 border ${
                          isMobile ? 'min-h-[44px] px-4 py-2' : 'px-3 py-1.5'
                        } ${
                          group.isQueuedToday
                            ? 'ax-well-chip ax-text-muted cursor-default'
                            : 'ax-accent-btn font-bold'
                        }`}
                      >
                        {group.isQueuedToday ? (
                          <>
                            <AxIcon name="tick" className="w-3.5 h-3.5 ax-status-emerald" />
                            <span>Queued</span>
                          </>
                        ) : (
                          <>
                            <AxIcon name="plus" className="w-3.5 h-3.5" />
                            <span>Queue Today</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* RIGHT PANE (Landscape Only): Pinned Header + Inner-Only Scrollable Details Inspector */}
        {isLandscape && (
          <aside className="col-span-5 h-full min-h-0 axion-surface-l1 flex flex-col overflow-hidden">
            <div className="sticky top-0 z-20 shrink-0 px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between">
              <h2 className="text-base font-bold tracking-tight ax-text">Details</h2>
              {activeGroup && (
                <span className="text-xs font-mono ax-status-emerald tabular-nums">
                  S{activeGroup.stageIndex + 1}/{activeGroup.totalStages} • +{activeGroup.intervalDays}d
                </span>
              )}
            </div>

            <div className="ax-scroll-container flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-5 pb-20">
              {renderDetailsInspectorBody()}
            </div>
          </aside>
        )}
      </div>

      {/* FULL-VIEWPORT LOCKED TOPIC DETAILS SHEET (Portrait / Split-Screen / Mobile — Defaults strictly to closed) */}
      {!isLandscape &&
        isDetailsModalOpen &&
        activeGroup &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ax-locked-modal-backdrop z-[100] flex justify-end items-end sm:items-stretch">
            <div
              className="absolute inset-0"
              onClick={() => {
                sound.playModalClose();
                setIsDetailsModalOpen(false);
              }}
            />
            <div
              onClick={e => e.stopPropagation()}
              className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[460px] rounded-none sm:rounded-l-[24px] ax-window border-l ax-border-glass ax-text"
            >
              {/* Pinned Details Header */}
              <div className="shrink-0 px-4 py-3.5 border-b ax-border-subtle ax-header-glass flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    sound.playModalClose();
                    setIsDetailsModalOpen(false);
                  }}
                  className="ax-pressable min-h-[44px] px-3 py-2 rounded-xl ax-well-chip hover:opacity-90 border text-xs font-semibold ax-text flex items-center gap-1.5 cursor-pointer"
                >
                  <AxIcon name="chevron-left" className="w-4 h-4" />
                  <span>Back</span>
                </button>
                <div className="flex items-center gap-2 min-w-0">
                  <h3 className="text-sm font-bold ax-text">Topic Details</h3>
                  <span className="text-[11px] font-mono ax-status-emerald tabular-nums shrink-0">
                    S{activeGroup.stageIndex + 1}/{activeGroup.totalStages} • +{activeGroup.intervalDays}d
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    sound.playModalClose();
                    setIsDetailsModalOpen(false);
                  }}
                  className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 rounded-xl ax-well-chip hover:opacity-90 flex items-center justify-center ax-text-secondary hover:opacity-100 cursor-pointer"
                  aria-label="Close"
                >
                  <AxIcon name="close" className="w-4 h-4" />
                </button>
              </div>

              {/* Inner-Only Scrollable Details Content */}
              <div className="ax-locked-modal-body p-4 pb-8">
                {renderDetailsInspectorBody()}
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ANCHORED BOTTOM MERGE PILL */}
      {selectedForMerge.length >= 2 && (
        <div
          className={`fixed left-1/2 z-[85] max-w-[calc(100vw-1.5rem)] axion-capsule-l3 ax-merge-bar px-4 py-2.5 flex flex-wrap items-center justify-center gap-2.5 shadow-2xl border ${
            isMobile ? 'bottom-[68px]' : 'bottom-5'
          }`}
          style={{ borderColor: 'var(--border-tint)' }}
        >
          <span className="text-xs font-mono font-bold ax-status-emerald tabular-nums">
            {selectedForMerge.length} Selected
          </span>
          <span className="ax-text-muted opacity-40">|</span>
          <input
            type="text"
            value={mergedTargetName}
            onChange={e => setMergedTargetName(e.target.value)}
            placeholder="Unified topic title..."
            className="ios-glass-input px-3 py-1.5 min-h-[38px] text-xs ax-text placeholder:opacity-55 w-40 sm:w-56"
          />
          <button
            type="button"
            onClick={handleExecuteMerge}
            disabled={isProcessing}
            className="ax-pressable min-h-[40px] px-4 py-1.5 rounded-full ax-accent-btn border font-bold text-xs cursor-pointer flex items-center gap-1.5"
          >
            <AxIcon name="merge" className="w-3.5 h-3.5" />
            <span>{isProcessing ? 'Merging...' : 'Merge Sessions'}</span>
          </button>
        </div>
      )}

      {/* FULL-VIEWPORT LOCKED SCRATCHPAD ZOOM MODAL */}
      {previewImage &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            onClick={() => {
              sound.playModalClose();
              setPreviewImage(null);
            }}
            className="ax-locked-modal-backdrop z-[115] flex flex-col"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="ax-locked-modal-sheet ax-modal-sheet-enter w-full h-[100dvh] max-h-[100dvh] ax-window rounded-none"
            >
              <div className="shrink-0 px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between">
                <h3 className="text-sm font-bold ax-text">Scratchpad</h3>
                <button
                  onClick={() => {
                    sound.playModalClose();
                    setPreviewImage(null);
                  }}
                  className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip hover:opacity-90 flex items-center justify-center ax-text cursor-pointer"
                  aria-label="Close"
                >
                  <AxIcon name="close" className="w-4 h-4" />
                </button>
              </div>
              <div className="ax-locked-modal-body p-4 flex items-center justify-center">
                <img
                  src={previewImage}
                  alt="Scratchpad Full"
                  className="max-w-full max-h-full object-contain rounded-xl border ax-border-glass glass-inner-well"
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

