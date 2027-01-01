import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { LogItem, SessionMode, getSubjectConfig, getTotalStudyTime, deduplicateLogs } from '../types';
import { getRecentStudyLogs, getStudyLogsPage, deleteStudyLog } from '../services/dbService';
import { useSubjects } from '../context/SubjectContext';
import { AxIcon } from './AxionIcons';
import { sound } from '../utils/sound';
import { useViewportProfile, useModalViewportGuard } from '../hooks/useViewportProfile';
import {
  filterAndSortArchiveLogs,
  buildCalendarMonthGrid,
  editStudySession,
  extractDateKeyFromLog
} from '../services/archiveService';

import { auth, onAuthStateChanged } from '../firebase';

const MODE_OPTIONS = ['ALL', 'Study', 'Revise', 'Exercise'] as const;
const SESSION_MODES: SessionMode[] = ['Study', 'Revise', 'Exercise'];
const BATCH_SIZE = 20;

export interface ArchiveProps {
  logs?: LogItem[];
  setLogs?: React.Dispatch<React.SetStateAction<LogItem[]>>;
  loadingMoreHistory?: boolean;
}

export default function Archive({
  logs: propLogs,
  setLogs: propSetLogs,
  loadingMoreHistory = false
}: ArchiveProps = {}) {
  const { subjects } = useSubjects();
  const profile = useViewportProfile();
  const isMobile = profile === 'mobile';
  const isLandscape = profile === 'landscape';
  const hasPropLogs = propLogs !== undefined;
  const [internalLogs, setInternalLogs] = useState<LogItem[]>([]);
  const logs = propLogs ?? internalLogs;
  const setLogs = propSetLogs ?? setInternalLogs;
  const [loading, setLoading] = useState(!hasPropLogs);

  // Search, Subject, Mode, Date & Sort Controls
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSubject, setSelectedSubject] = useState<string>('ALL');
  const [selectedType, setSelectedType] = useState<string>('ALL');
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [sortOrder, setSortOrder] = useState<'DESC' | 'ASC'>('DESC');

  // Chunked progressive DOM rendering
  const [visibleCount, setVisibleCount] = useState(BATCH_SIZE);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  // Unified Filter & Calendar Sheet (defaults strictly to false)
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(() => new Date());

  // Session Inspector & Back Navigation Gesture State (defaults strictly to null/closed)
  const [selectedSession, setSelectedSession] = useState<LogItem | null>(null);
  const [isInspectorClosing, setIsInspectorClosing] = useState(false);

  // Edit Session Modal State (defaults strictly to null/closed)
  const [editingSession, setEditingSession] = useState<LogItem | null>(null);
  const [editSubject, setEditSubject] = useState<string>('phys');
  const [editMode, setEditMode] = useState<SessionMode>('Study');
  const [editDateKey, setEditDateKey] = useState<string>('');
  const [editChapter, setEditChapter] = useState<string>('');
  const [editTopic, setEditTopic] = useState<string>('');
  const [editActiveMins, setEditActiveMins] = useState<string>('30');
  const [editPracticeMins, setEditPracticeMins] = useState<string>('');
  const [editCheckingMins, setEditCheckingMins] = useState<string>('');
  const [editStartPage, setEditStartPage] = useState<string>('');
  const [editEndPage, setEditEndPage] = useState<string>('');
  const [editMcqCount, setEditMcqCount] = useState<string>('');
  const [editErrors, setEditErrors] = useState<string>('');
  const [editRetention, setEditRetention] = useState<number>(8);
  const [editMajorConceptualError, setEditMajorConceptualError] = useState<boolean>(false);
  const [editNotes, setEditNotes] = useState<string>('');
  const [editFriction, setEditFriction] = useState<string>('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Scratchpad Full-Screen Zoom Modal State (defaults strictly to null/closed)
  const [zoomScratchpad, setZoomScratchpad] = useState<string | null>(null);

  // Animated Exit State for Deletion
  const [exitingLogIds, setExitingLogIds] = useState<Record<string, boolean>>({});

  // Strictly close modals & popovers on tab switch, screen rotation, viewport resize, or Escape
  useModalViewportGuard(Boolean(selectedSession), () => {
    setIsInspectorClosing(false);
    setSelectedSession(null);
  });
  useModalViewportGuard(Boolean(editingSession), () => setEditingSession(null));
  useModalViewportGuard(Boolean(zoomScratchpad), () => setZoomScratchpad(null));
  useModalViewportGuard(filterPopoverOpen, () => setFilterPopoverOpen(false));

  // Reset progressive batch window whenever filters/sort change
  useEffect(() => {
    setVisibleCount(BATCH_SIZE);
  }, [searchQuery, selectedSubject, selectedType, selectedDate, sortOrder]);

  useEffect(() => {
    // When Archive receives live logs from App.tsx, avoid redundant 1000-doc reloads
    if (hasPropLogs) {
      setLoading(false);
      return;
    }

    let mounted = true;

    const loadProgressiveLogs = async () => {
      setLoading(true);
      try {
        const recent = await getRecentStudyLogs(7, 150);
        if (!mounted) return;
        setLogs(deduplicateLogs(recent.logs));
        setLoading(false);

        if (recent.hasMore) {
          let cursor = recent.lastDoc;
          let hasMore = Boolean(cursor);
          while (mounted && hasMore && cursor) {
            await new Promise(resolve => setTimeout(resolve, 120));
            if (!mounted) break;
            const page = await getStudyLogsPage(40, cursor);
            if (!mounted) break;
            if (page.logs.length > 0) {
              setLogs(prev => deduplicateLogs([...prev, ...page.logs]));
            }
            cursor = page.lastDoc;
            hasMore = page.hasMore;
          }
        }
      } catch (e) {
        console.error('Archive load error:', e);
        if (mounted) setLoading(false);
      }
    };

    loadProgressiveLogs();

    const unsubscribeAuth = onAuthStateChanged(auth, user => {
      if (user && mounted) {
        loadProgressiveLogs();
      }
    });

    const handleLogChange = () => {
      if (mounted) loadProgressiveLogs();
    };
    window.addEventListener('axion-log-created', handleLogChange);
    window.addEventListener('axion-log-updated', handleLogChange);
    window.addEventListener('axion-log-deleted', handleLogChange);

    return () => {
      mounted = false;
      unsubscribeAuth();
      window.removeEventListener('axion-log-created', handleLogChange);
      window.removeEventListener('axion-log-updated', handleLogChange);
      window.removeEventListener('axion-log-deleted', handleLogChange);
    };
  }, [hasPropLogs, setLogs]);

  const filteredLogs = useMemo(
    () =>
      filterAndSortArchiveLogs(
        logs,
        searchQuery,
        selectedSubject,
        selectedType,
        selectedDate,
        sortOrder
      ),
    [logs, searchQuery, selectedSubject, selectedType, selectedDate, sortOrder]
  );

  const visibleLogs = useMemo(
    () => filteredLogs.slice(0, visibleCount),
    [filteredLogs, visibleCount]
  );

  useEffect(() => {
    if (visibleCount >= filteredLogs.length) return;
    const target = loadMoreRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount(prev => Math.min(filteredLogs.length, prev + BATCH_SIZE));
        }
      },
      { rootMargin: '180px' }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [visibleCount, filteredLogs.length]);

  const calendarDays = useMemo(
    () =>
      buildCalendarMonthGrid(
        calendarMonth.getFullYear(),
        calendarMonth.getMonth(),
        logs
      ),
    [calendarMonth, logs]
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (selectedSubject !== 'ALL') count++;
    if (selectedType !== 'ALL') count++;
    if (selectedDate !== null) count++;
    if (sortOrder !== 'DESC') count++;
    return count;
  }, [selectedSubject, selectedType, selectedDate, sortOrder]);

  // Overall Archive Aggregations for Top Overview Strip
  const archiveMetrics = useMemo(() => {
    let totalMinutes = 0;
    let totalQuestions = 0;
    let retentionSum = 0;
    let retentionCount = 0;

    filteredLogs.forEach(l => {
      totalMinutes += getTotalStudyTime(l);
      totalQuestions +=
        (l.mcqCount || 0) + (l.vsaCount || 0) + (l.saCount || 0) + (l.laCount || 0);
      if (l.retentionScore && l.retentionScore > 0) {
        retentionSum += l.retentionScore;
        retentionCount++;
      }
    });

    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    const formattedTime = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
    const avgRetention = retentionCount > 0 ? (retentionSum / retentionCount).toFixed(1) : '8.0';

    return {
      formattedTime,
      totalQuestions,
      avgRetention
    };
  }, [filteredLogs]);

  const handleDeleteSession = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (exitingLogIds[id]) return;
    sound.playClick();
    setExitingLogIds(prev => ({ ...prev, [id]: true }));

    setTimeout(async () => {
      setLogs(prev => prev.filter(l => l.id !== id));
      if (selectedSession?.id === id) {
        setSelectedSession(null);
      }
      try {
        await deleteStudyLog(id);
      } catch (err) {
        console.error('Failed to delete session:', err);
      } finally {
        setExitingLogIds(prev => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }, 180);
  };

  const handleCloseInspector = () => {
    if (!selectedSession || isInspectorClosing) return;
    sound.playModalClose();
    setIsInspectorClosing(true);
    setTimeout(() => {
      setSelectedSession(null);
      setIsInspectorClosing(false);
    }, 220);
  };

  const openEditSessionModal = (log: LogItem, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    sound.playModalOpen();
    setEditingSession(log);
    setEditSubject(log.subject || subjects[0]?.id || 'phys');
    setEditMode(log.sessionType || 'Study');
    setEditDateKey(extractDateKeyFromLog(log));
    setEditChapter(log.chapter || log.topic || '');
    setEditTopic(log.topic || log.chapter || '');
    setEditActiveMins(String(log.activeMins ?? log.studyMinutes ?? 0));
    setEditPracticeMins(log.practiceMins ? String(log.practiceMins) : '');
    setEditCheckingMins(log.checkingMins ? String(log.checkingMins) : '');
    setEditStartPage(log.startPage !== undefined ? String(log.startPage) : '');
    setEditEndPage(log.endPage !== undefined ? String(log.endPage) : '');
    setEditMcqCount(log.mcqCount !== undefined ? String(log.mcqCount) : '');
    setEditErrors(log.errors !== undefined && log.errors > 0 ? String(log.errors) : '');
    setEditRetention(log.retentionScore || 8);
    setEditMajorConceptualError(Boolean(log.majorConceptualError));
    setEditNotes(log.notes || '');
    setEditFriction(log.frictionAnalysis || '');
  };

  const handleSaveEditedSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSession || isSavingEdit) return;
    setIsSavingEdit(true);
    try {
      const updated = await editStudySession(
        editingSession,
        {
          subject: editSubject,
          sessionType: editMode,
          dateKey: editDateKey,
          chapter: editChapter,
          topic: editTopic,
          activeMins: Number(editActiveMins) || 0,
          practiceMins: editPracticeMins ? Number(editPracticeMins) : undefined,
          checkingMins: editCheckingMins ? Number(editCheckingMins) : undefined,
          startPage: editStartPage ? Number(editStartPage) : undefined,
          endPage: editEndPage ? Number(editEndPage) : undefined,
          mcqCount: editMcqCount ? Number(editMcqCount) : undefined,
          errors: editErrors ? Number(editErrors) : 0,
          retentionScore: editMode === 'Exercise' ? undefined : editRetention,
          majorConceptualError: editMode === 'Revise' ? editMajorConceptualError : false,
          notes: editNotes,
          frictionAnalysis: editFriction
        },
        logs
      );
      setLogs(prev => deduplicateLogs(prev.map(l => (l.id === updated.id ? updated : l))));
      if (selectedSession?.id === updated.id) {
        setSelectedSession(updated);
      }
      sound.playLogSave();
      setEditingSession(null);
    } catch (err) {
      console.error('Failed to save edited session:', err);
      sound.playError();
    } finally {
      setIsSavingEdit(false);
    }
  };

  const monthLabel = calendarMonth.toLocaleDateString('en-US', {
    month: 'short',
    year: 'numeric'
  });

  const activeModeIndex = MODE_OPTIONS.indexOf(selectedType as any);

  return (
    <div
      className={`w-full flex-1 min-h-0 flex flex-col gap-3 sm:gap-4 select-none ${
        isMobile ? 'ax-scroll-container overflow-y-auto overscroll-y-contain pb-24' : 'h-full overflow-hidden'
      }`}
    >
      {/* 1. OVERVIEW METRICS STRIP (Scrolls off naturally on phones; pinned on tablets/desktop) */}
      <section className={`shrink-0 axion-surface-l1 ${isMobile ? 'p-3' : isLandscape ? 'p-4 lg:p-5' : 'p-3.5'}`}>
        <div className={`flex items-center justify-between ${isMobile ? 'mb-2' : 'mb-3'}`}>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="text-sm sm:text-base font-bold tracking-tight ax-text">Overview</h2>
            <span className="text-[11px] sm:text-xs font-mono ax-accent-pill border px-2.5 py-0.5 sm:py-1 rounded-lg tabular-nums">
              {filteredLogs.length} Logged
            </span>
            {loadingMoreHistory && (
              <span className="text-[10px] font-mono ax-text-muted px-2 py-0.5 rounded-md ax-well-chip">
                Loading older...
              </span>
            )}
          </div>

          {selectedDate && (
            <button
              onClick={() => setSelectedDate(null)}
              className="ax-pressable px-2.5 py-1 rounded-lg ax-well-chip border text-xs font-mono ax-status-sky flex items-center gap-1.5 cursor-pointer"
            >
              <span>{selectedDate}</span>
              <AxIcon name="close" className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className={`grid ${isLandscape ? 'grid-cols-4 gap-3.5' : 'grid-cols-2 gap-2.5'}`}>
          {/* Metric 1: Total Study Time */}
          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Time</span>
              <AxIcon name="time" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-emerald" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-text tabular-nums">
              {archiveMetrics.formattedTime}
            </div>
          </div>

          {/* Metric 2: Sessions Logged */}
          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Sessions</span>
              <AxIcon name="archive" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-sky" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-text tabular-nums">
              {filteredLogs.length}
            </div>
          </div>

          {/* Metric 3: Questions Solved */}
          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Questions</span>
              <AxIcon name="mcq" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-amber" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-text tabular-nums">
              {archiveMetrics.totalQuestions}
            </div>
          </div>

          {/* Metric 4: Average Retention */}
          <div className={`axion-surface-l2 flex flex-col justify-between gap-1 ${isMobile ? 'p-2.5' : 'p-3.5'}`}>
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider">Retention</span>
              <AxIcon name="retention" className="w-4 h-4 sm:w-5 sm:h-5 ax-status-emerald" />
            </div>
            <div className="text-lg sm:text-xl lg:text-2xl font-bold font-mono ax-status-emerald tabular-nums">
              {archiveMetrics.avgRetention} / 10
            </div>
          </div>
        </div>
      </section>

      {/* 2. SESSIONS WORKSPACE */}
      <section
        className={`axion-surface-l1 flex flex-col ${
          isMobile ? '' : 'flex-1 min-h-0 overflow-hidden'
        }`}
      >
        {isMobile ? (
          <>
            {/* Mobile Title Row (Scrolls off cleanly) */}
            <div className="px-3 pt-3 pb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-bold tracking-tight ax-text">Sessions</h2>
                <span className="text-xs font-mono ax-accent-pill border px-2.5 py-0.5 rounded-lg tabular-nums">
                  {filteredLogs.length}
                </span>
              </div>
            </div>

            {/* Mobile: ONLY Search Bar Line Freezes at Top */}
            <div className="sticky top-0 z-20 mx-2 px-2 py-1.5 rounded-2xl ax-sticky-search-bar flex items-center gap-2">
              <div className="ax-search-shell relative flex-1 rounded-xl">
                <div className="ax-search-icon absolute left-3 top-1/2 -translate-y-1/2 ax-text-muted pointer-events-none flex items-center justify-center">
                  <AxIcon name="search" className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Search chapters, topics..."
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

              <button
                onClick={() => {
                  sound.playModalOpen();
                  setFilterPopoverOpen(true);
                }}
                className={`ax-pressable relative min-h-[44px] min-w-[44px] px-2.5 rounded-xl text-xs font-semibold flex items-center justify-center border cursor-pointer shrink-0 ${
                  filterPopoverOpen || activeFilterCount > 0
                    ? 'ax-accent-pill'
                    : 'ax-well-chip hover:opacity-90'
                }`}
                aria-label="Filter Archive"
                title="Filter Archive"
              >
                <AxIcon name="filter" className="w-4 h-4" />
                {activeFilterCount > 0 && (
                  <span className="ax-accent-btn absolute -top-1 -right-1 w-4 h-4 rounded-full text-[9px] font-mono font-bold flex items-center justify-center tabular-nums">
                    {activeFilterCount}
                  </span>
                )}
              </button>
            </div>

            {/* Mobile Mode Tabs (Scrolls off naturally below the sticky search line) */}
            <div className="px-3 pt-2.5 pb-1">
              <div className="relative grid grid-cols-4 gap-1 p-1 rounded-xl ax-pill-track border min-h-[44px]">
                <div
                  aria-hidden="true"
                  className="ax-glider-pill ax-accent-pill border absolute top-1 bottom-1 left-1 w-[calc((100%-20px)/4)] rounded-lg pointer-events-none"
                  style={{
                    transform: `translate3d(calc(${activeModeIndex >= 0 ? activeModeIndex : 0} * (100% + 4px)), 0, 0)`
                  }}
                />
                {MODE_OPTIONS.map(m => (
                  <button
                    key={m}
                    onClick={() => {
                      sound.playClick();
                      setSelectedType(m);
                    }}
                    className={`relative z-10 px-1.5 rounded-lg text-[11px] font-semibold capitalize cursor-pointer text-center min-h-[36px] py-2 ${
                      selectedType === m
                        ? ''
                        : 'ax-text-muted hover:opacity-90'
                    }`}
                    style={selectedType === m ? { color: 'var(--accent-primary)' } : undefined}
                  >
                    {m === 'ALL' ? 'All' : m}
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : (
          /* Tablet & Landscape Sticky Pinned Header, Search Bar, Mode Tabs & Filter Trigger */
          <div
            className={`sticky top-0 z-20 shrink-0 border-b ax-border-subtle ax-header-glass flex ${
              isLandscape
                ? 'flex-row items-center justify-between gap-3 px-5 py-4'
                : 'flex-col gap-2.5 p-4'
            }`}
          >
            <div className="flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-bold tracking-tight ax-text">Sessions</h2>
                <span className="text-xs font-mono ax-accent-pill border px-2.5 py-0.5 rounded-lg tabular-nums">
                  {filteredLogs.length}
                </span>
              </div>
            </div>

            <div
              className={`flex gap-2 ${
                isLandscape
                  ? 'flex-row items-center justify-end flex-1'
                  : 'flex-col w-full'
              }`}
            >
              {/* Dynamic Focus Search Bar */}
              <div className={`ax-search-shell relative flex-1 rounded-xl ${isLandscape ? 'max-w-xs' : 'w-full'}`}>
                <div className="ax-search-icon absolute left-3 top-1/2 -translate-y-1/2 ax-text-muted pointer-events-none flex items-center justify-center">
                  <AxIcon name="search" className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Search chapters, topics..."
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

              <div className="flex items-center gap-2 w-full sm:w-auto justify-between sm:justify-end">
                {/* Segmented Mode Filter Pills with Sliding Glider */}
                <div className="relative grid grid-cols-4 gap-1 p-1 rounded-xl ax-pill-track border shrink-0 min-w-[232px]">
                  <div
                    aria-hidden="true"
                    className="ax-glider-pill ax-accent-pill border absolute top-1 bottom-1 left-1 w-[calc((100%-20px)/4)] rounded-lg pointer-events-none"
                    style={{
                      transform: `translate3d(calc(${activeModeIndex >= 0 ? activeModeIndex : 0} * (100% + 4px)), 0, 0)`
                    }}
                  />
                  {MODE_OPTIONS.map(m => (
                    <button
                      key={m}
                      onClick={() => {
                        sound.playClick();
                        setSelectedType(m);
                      }}
                      className={`relative z-10 px-2.5 py-1.5 rounded-lg text-xs font-semibold capitalize cursor-pointer text-center ${
                        selectedType === m
                          ? ''
                          : 'ax-text-muted hover:opacity-90'
                      }`}
                      style={selectedType === m ? { color: 'var(--accent-primary)' } : undefined}
                    >
                      {m === 'ALL' ? 'All' : m}
                    </button>
                  ))}
                </div>

                {/* Unified Filter & Calendar Drawer Trigger */}
                <button
                  onClick={() => {
                    sound.playModalOpen();
                    setFilterPopoverOpen(true);
                  }}
                  className={`ax-pressable px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 border cursor-pointer shrink-0 ${
                    filterPopoverOpen || activeFilterCount > 0
                      ? 'ax-accent-pill'
                      : 'ax-well-chip hover:opacity-90'
                  }`}
                >
                  <AxIcon name="filter" className="w-4 h-4" />
                  <span>{activeFilterCount > 0 ? `${activeFilterCount} Active` : 'Filter'}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Session Cards Feed (Inner scroll on Tablet/Landscape; unified outer scroll on Mobile) */}
        <div
          className={
            isMobile
              ? 'p-3'
              : 'ax-scroll-container flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 lg:p-5 pb-20'
          }
        >
          {loading ? (
            <div className="py-12 text-center text-xs font-mono ax-text-muted">
              Loading archive sessions...
            </div>
          ) : filteredLogs.length === 0 ? (
            <div className="axion-surface-l2 py-12 px-4 flex flex-col items-center justify-center text-center gap-2.5 rounded-[20px]">
              <div className="w-10 h-10 rounded-xl ax-well-chip flex items-center justify-center ax-text-muted">
                <AxIcon name="archive" className="w-5 h-5" />
              </div>
              <p className="text-xs font-mono ax-text-muted">No sessions match active filters</p>
            </div>
          ) : (
            <>
              <div className={`grid ${isLandscape ? 'grid-cols-2 gap-3.5' : 'grid-cols-1 gap-3'}`}>
                {visibleLogs.map(log => {
                const subConfig = getSubjectConfig(log.subject);
                const totalMins = getTotalStudyTime(log);
                const dateLabel = log.timestamp
                  ? new Date(log.timestamp).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric'
                    })
                  : 'Logged';
                const modeColor =
                  log.sessionType === 'Study'
                    ? '#38bdf8'
                    : log.sessionType === 'Exercise'
                    ? '#f43f5e'
                    : '#10b981';
                const isExiting = Boolean(exitingLogIds[log.id]);

                return (
                  <div
                    key={log.id}
                    onClick={() => {
                      sound.playModalOpen();
                      setSelectedSession(log);
                    }}
                    className={`axion-surface-l2 p-4 rounded-[16px] flex flex-col justify-between gap-3 cursor-pointer ${
                      isExiting ? 'ax-item-exit' : ''
                    }`}
                  >
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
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
                            className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border"
                            style={{
                              color: modeColor,
                              borderColor: `${modeColor}40`,
                              backgroundColor: `${modeColor}15`
                            }}
                          >
                            {log.sessionType}
                          </span>
                          <span className="text-xs font-mono ax-text-muted tabular-nums">
                            {dateLabel}
                          </span>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={e => openEditSessionModal(log, e)}
                            className={`ax-pressable rounded-lg ax-text-muted hover:ax-text hover:bg-white/5 cursor-pointer flex items-center justify-center ${
                              isMobile ? 'min-w-[44px] min-h-[44px] p-2.5' : 'p-1.5'
                            }`}
                            title="Edit Session"
                            aria-label="Edit Session"
                          >
                            <AxIcon name="edit" className="w-4 h-4" />
                          </button>

                          <button
                            type="button"
                            onClick={e => handleDeleteSession(log.id, e)}
                            className={`ax-pressable rounded-lg ax-text-muted hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer flex items-center justify-center ${
                              isMobile ? 'min-w-[44px] min-h-[44px] p-2.5' : 'p-1.5'
                            }`}
                            title="Delete Session"
                            aria-label="Delete Session"
                          >
                            <AxIcon name="delete" className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      <h3 className="text-sm font-bold ax-text leading-snug">
                        {log.topic}
                      </h3>

                      {log.chapter && (
                        <span className="text-xs font-mono ax-text-muted">
                          {log.chapter}
                        </span>
                      )}

                      {(log.notes || log.frictionAnalysis) && (
                        <p className="text-xs ax-text-secondary glass-inner-well p-2.5 rounded-lg leading-relaxed">
                          {log.notes || log.frictionAnalysis}
                        </p>
                      )}

                      {log.scratchpadImage && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            sound.playModalOpen();
                            setZoomScratchpad(log.scratchpadImage!);
                          }}
                          className="ax-pressable relative group overflow-hidden rounded-xl border ax-border-glass h-24 w-full glass-inner-well cursor-pointer mt-1"
                        >
                          <img
                            src={log.scratchpadImage}
                            alt="Scratchpad"
                            className="w-full h-full object-cover opacity-85 group-hover:opacity-100 transition-opacity"
                          />
                        </button>
                      )}
                    </div>

                    {/* Tabular Metrics Strip */}
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t ax-border-subtle text-[11px] font-mono ax-text-secondary tabular-nums">
                      <span className="px-2 py-0.5 rounded ax-well-chip flex items-center gap-1">
                        <AxIcon name="time" className="w-3.5 h-3.5 ax-status-emerald" />
                        <span>{totalMins}m</span>
                      </span>

                      {log.mcqCount && log.mcqCount > 0 ? (
                        <span className="px-2 py-0.5 rounded ax-well-chip ax-status-amber">
                          {log.mcqCount} MCQs
                        </span>
                      ) : null}

                      {log.startPage !== undefined && log.endPage !== undefined ? (
                        <span className="px-2 py-0.5 rounded ax-well-chip ax-status-sky">
                          Pgs {log.startPage}–{log.endPage}
                        </span>
                      ) : null}

                      {log.retentionScore ? (
                        <span className="px-2 py-0.5 rounded ax-accent-pill font-semibold border">
                          Retention: {log.retentionScore}.0 / 10
                        </span>
                      ) : null}

                      {log.majorConceptualError ? (
                        <span className="px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/35 ax-status-rose font-semibold">
                          Major Concept Error
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
              </div>

              {visibleCount < filteredLogs.length && (
                <div ref={loadMoreRef} className="mt-4 flex justify-center">
                  <button
                    type="button"
                    onClick={() => {
                      sound.playClick();
                      setVisibleCount(prev => Math.min(filteredLogs.length, prev + BATCH_SIZE));
                    }}
                    className="ax-pressable min-h-[44px] px-4 py-2 rounded-xl ax-well-chip border text-xs font-semibold ax-text cursor-pointer"
                  >
                    Load More Sessions ({filteredLogs.length - visibleCount} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* 3. FULL-VIEWPORT LOCKED SESSION / TOPIC DETAILS INSPECTOR SHEET (100dvh, Zero Drag/Shift, Inner-Only Scroll) */}
      {selectedSession &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ax-locked-modal-backdrop z-[100] flex justify-end items-end sm:items-stretch">
            <div className="absolute inset-0" onClick={handleCloseInspector} />
            <div
              onClick={e => e.stopPropagation()}
              className={`ax-locked-modal-sheet relative z-10 w-full sm:w-[460px] lg:w-[500px] ax-window rounded-none sm:rounded-l-[24px] border-l ax-border-glass ${
                isInspectorClosing ? 'ax-panel-dismiss-right' : 'ax-modal-sheet-enter'
              }`}
            >
              {/* Pinned Back Gesture Header */}
              <div className="shrink-0 px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between gap-2">
                <button
                  onClick={handleCloseInspector}
                  className="ax-pressable min-h-[44px] px-3 py-2 rounded-xl ax-well-chip hover:opacity-90 border text-xs font-semibold ax-text flex items-center gap-1.5 cursor-pointer"
                >
                  <AxIcon name="chevron-left" className="w-4 h-4" />
                  <span>Back</span>
                </button>
                <h3 className="text-base font-bold ax-text">Topic Details</h3>
                <button
                  type="button"
                  onClick={handleCloseInspector}
                  className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip hover:opacity-90 flex items-center justify-center ax-text-secondary hover:opacity-100 cursor-pointer"
                  aria-label="Close"
                >
                  <AxIcon name="close" className="w-4 h-4" />
                </button>
              </div>

              {/* Inner-Only Scrollable Inspector Body */}
              <div className="ax-locked-modal-body px-5 py-5 flex flex-col gap-5">
                <div className="axion-surface-l2 p-4 rounded-[18px] flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="px-2.5 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase"
                      style={{
                        color: getSubjectConfig(selectedSession.subject).color,
                        backgroundColor: `${getSubjectConfig(selectedSession.subject).color}18`
                      }}
                    >
                      {getSubjectConfig(selectedSession.subject).name}
                    </span>
                    <span className="text-xs font-mono ax-text-muted tabular-nums">
                      {selectedSession.timestamp
                        ? new Date(selectedSession.timestamp).toLocaleDateString('en-US', {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric'
                          })
                        : 'Logged'}
                    </span>
                  </div>
                  <h4 className="text-lg font-bold ax-text">{selectedSession.topic}</h4>
                  {selectedSession.chapter && (
                    <span className="text-xs font-mono ax-text-muted">
                      {selectedSession.chapter}
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="axion-surface-l2 p-3.5 rounded-[16px] flex flex-col gap-1">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Total Time
                    </span>
                    <span className="text-lg font-bold font-mono ax-status-emerald tabular-nums">
                      {getTotalStudyTime(selectedSession)}m
                    </span>
                  </div>
                  <div className="axion-surface-l2 p-3.5 rounded-[16px] flex flex-col gap-1">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Retention
                    </span>
                    <span className="text-lg font-bold font-mono ax-text tabular-nums">
                      {selectedSession.retentionScore || 8}.0 / 10
                    </span>
                  </div>
                </div>

                {(selectedSession.notes || selectedSession.frictionAnalysis) && (
                  <div className="axion-surface-l2 p-4 rounded-[16px] flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Notes
                    </span>
                    <p className="text-xs ax-text-secondary leading-relaxed">
                      {selectedSession.notes || selectedSession.frictionAnalysis}
                    </p>
                  </div>
                )}

                {selectedSession.scratchpadImage && (
                  <div className="flex flex-col gap-2">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Scratchpad
                    </span>
                    <img
                      src={selectedSession.scratchpadImage}
                      alt="Scratchpad"
                      onClick={() => {
                        sound.playModalOpen();
                        setZoomScratchpad(selectedSession.scratchpadImage!);
                      }}
                      className="w-full max-h-64 object-contain rounded-xl glass-inner-well border ax-border-glass cursor-pointer"
                    />
                  </div>
                )}
              </div>

              {/* Pinned Action Footer */}
              <div className="shrink-0 px-5 py-4 border-t ax-border-subtle ax-header-glass flex items-center justify-between gap-2.5">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleDeleteSession(selectedSession.id)}
                    className="ax-pressable min-h-[44px] px-3.5 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-xs font-semibold ax-status-rose flex items-center gap-1.5 cursor-pointer"
                  >
                    <AxIcon name="delete" className="w-4 h-4" />
                    <span>Delete</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openEditSessionModal(selectedSession)}
                    className="ax-pressable min-h-[44px] px-3.5 py-2 rounded-xl ax-well-chip hover:opacity-90 border text-xs font-semibold ax-text flex items-center gap-1.5 cursor-pointer"
                  >
                    <AxIcon name="edit" className="w-4 h-4" />
                    <span>Edit</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleCloseInspector}
                  className="ax-pressable min-h-[44px] px-5 py-2 rounded-xl ax-accent-btn border font-bold text-xs cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 4. FULL-VIEWPORT LOCKED FILTER ARCHIVE DRAWER (100dvh, Zero Clipping/Off-Screen) */}
      {filterPopoverOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ax-locked-modal-backdrop z-[100] flex justify-end items-end sm:items-stretch">
            <div
              className="absolute inset-0"
              onClick={() => {
                sound.playModalClose();
                setFilterPopoverOpen(false);
              }}
            />
            <div
              onClick={e => e.stopPropagation()}
              className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[420px] rounded-none sm:rounded-l-[24px] ax-window border-l ax-border-glass ax-text"
            >
              {/* Pinned Header */}
              <div className="shrink-0 px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <AxIcon name="filter" className="w-4 h-4 ax-status-emerald" />
                  <h3 className="text-base font-bold ax-text">Filter Archive</h3>
                </div>
                <div className="flex items-center gap-2">
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        sound.playClick();
                        setSelectedSubject('ALL');
                        setSelectedType('ALL');
                        setSelectedDate(null);
                        setSortOrder('DESC');
                      }}
                      className="ax-pressable min-h-[36px] px-2.5 rounded-lg ax-accent-pill border text-xs font-mono cursor-pointer"
                    >
                      Reset
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      sound.playModalClose();
                      setFilterPopoverOpen(false);
                    }}
                    className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip hover:opacity-90 flex items-center justify-center ax-text-secondary hover:opacity-100 cursor-pointer"
                    aria-label="Close"
                  >
                    <AxIcon name="close" className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Inner-Only Scrollable Filter Controls */}
              <div className="ax-locked-modal-body px-5 py-5 flex flex-col gap-5">
                {/* Subject Pills */}
                <div className="flex flex-col gap-2">
                  <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                    Subject
                  </span>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        sound.playClick();
                        setSelectedSubject('ALL');
                      }}
                      className={`ax-pressable min-h-[40px] px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer border ${
                        selectedSubject === 'ALL'
                          ? 'ax-accent-btn font-bold'
                          : 'ax-well-chip hover:opacity-90'
                      }`}
                    >
                      All
                    </button>
                    {subjects.map(s => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => {
                          sound.playClick();
                          setSelectedSubject(s.id);
                        }}
                        className={`ax-pressable min-h-[40px] px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer flex items-center gap-1.5 border ${
                          selectedSubject === s.id
                            ? 'ax-accent-btn font-bold'
                            : 'ax-well-chip hover:opacity-90'
                        }`}
                      >
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: selectedSubject === s.id ? 'var(--accent-contrast)' : s.color }}
                        />
                        <span>{s.name}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Session Type Pills */}
                <div className="flex flex-col gap-2">
                  <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                    Session Mode
                  </span>
                  <div className="grid grid-cols-4 gap-1.5">
                    {MODE_OPTIONS.map(m => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => {
                          sound.playClick();
                          setSelectedType(m);
                        }}
                        className={`ax-pressable min-h-[40px] px-2 py-1.5 rounded-xl text-xs font-semibold cursor-pointer text-center border ${
                          selectedType === m
                            ? 'ax-accent-btn font-bold'
                            : 'ax-well-chip hover:opacity-90'
                        }`}
                      >
                        {m === 'ALL' ? 'All' : m}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Sort Order */}
                <div className="flex flex-col gap-2">
                  <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                    Sort Order
                  </span>
                  <select
                    value={sortOrder}
                    onChange={e => setSortOrder(e.target.value as 'DESC' | 'ASC')}
                    className="ios-glass-input px-3 py-2.5 min-h-[44px] text-xs ax-text"
                  >
                    <option value="DESC">Newest First</option>
                    <option value="ASC">Oldest First</option>
                  </select>
                </div>

                {/* Calendar Month Picker */}
                <div className="flex flex-col gap-2.5 pt-3 border-t ax-border-subtle">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono font-bold ax-text">
                      {monthLabel}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setCalendarMonth(
                            new Date(
                              calendarMonth.getFullYear(),
                              calendarMonth.getMonth() - 1,
                              1
                            )
                          )
                        }
                        className="ax-pressable min-w-[40px] min-h-[40px] p-2 rounded-xl ax-well-chip hover:opacity-90 cursor-pointer flex items-center justify-center"
                      >
                        <AxIcon name="chevron-left" className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setCalendarMonth(
                            new Date(
                              calendarMonth.getFullYear(),
                              calendarMonth.getMonth() + 1,
                              1
                            )
                          )
                        }
                        className="ax-pressable min-w-[40px] min-h-[40px] p-2 rounded-xl ax-well-chip hover:opacity-90 cursor-pointer flex items-center justify-center"
                      >
                        <AxIcon name="chevron-right" className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-mono ax-text-muted">
                    {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
                      <span key={i}>{d}</span>
                    ))}
                  </div>

                  <div className="grid grid-cols-7 gap-1">
                    {calendarDays.map(cell => {
                      const isSelected = selectedDate === cell.dateStr;
                      return (
                        <button
                          key={cell.dateStr}
                          type="button"
                          onClick={() => {
                            sound.playClick();
                            setSelectedDate(isSelected ? null : cell.dateStr);
                          }}
                          className={`ax-pressable h-10 rounded-xl text-[11px] font-mono flex flex-col items-center justify-center relative cursor-pointer ${
                            !cell.inMonth ? 'opacity-30' : ''
                          } ${
                            isSelected
                              ? 'ax-accent-btn border font-bold'
                              : cell.sessionCount > 0
                              ? 'ax-accent-pill border'
                              : 'ax-text-secondary hover:opacity-85'
                          }`}
                        >
                          <span>{cell.day}</span>
                          {cell.sessionCount > 0 && !isSelected && (
                            <span
                              className="w-1 h-1 rounded-full mt-0.5"
                              style={{ backgroundColor: 'var(--accent-primary)' }}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Pinned Action Footer */}
              <div className="shrink-0 px-5 py-4 border-t ax-border-subtle ax-header-glass flex items-center justify-between gap-3">
                <span className="text-xs font-mono ax-text-muted tabular-nums">
                  {filteredLogs.length} matching
                </span>
                <button
                  type="button"
                  onClick={() => {
                    sound.playModalClose();
                    setFilterPopoverOpen(false);
                  }}
                  className="ax-pressable min-h-[44px] px-6 py-2 rounded-xl ax-accent-btn border font-bold text-xs cursor-pointer"
                >
                  Apply
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 5. FULL-VIEWPORT LOCKED SCRATCHPAD ZOOM MODAL */}
      {zoomScratchpad &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            onClick={() => {
              sound.playModalClose();
              setZoomScratchpad(null);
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
                    setZoomScratchpad(null);
                  }}
                  className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip hover:opacity-90 flex items-center justify-center ax-text cursor-pointer"
                  aria-label="Close"
                >
                  <AxIcon name="close" className="w-4 h-4" />
                </button>
              </div>
              <div className="ax-locked-modal-body p-4 flex items-center justify-center">
                <img
                  src={zoomScratchpad}
                  alt="Scratchpad Full"
                  className="max-w-full max-h-full object-contain rounded-xl border ax-border-glass glass-inner-well"
                />
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 6. FULL-VIEWPORT LOCKED EDIT SESSION DRAWER */}
      {editingSession &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ax-locked-modal-backdrop z-[110] flex justify-end items-end sm:items-stretch">
            <div
              className="absolute inset-0"
              onClick={() => {
                sound.playModalClose();
                setEditingSession(null);
              }}
            />
            <form
              onSubmit={handleSaveEditedSession}
              onClick={e => e.stopPropagation()}
              className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[460px] lg:w-[500px] ax-window rounded-none sm:rounded-l-[24px] border-l ax-border-glass ax-text"
            >
              {/* Pinned Header */}
              <div className="shrink-0 px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AxIcon name="edit" className="w-4 h-4 ax-status-emerald" />
                  <h3 className="text-base font-bold ax-text">Edit Session</h3>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    sound.playModalClose();
                    setEditingSession(null);
                  }}
                  className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip hover:opacity-90 flex items-center justify-center ax-text-secondary hover:opacity-100 cursor-pointer"
                  aria-label="Close"
                >
                  <AxIcon name="close" className="w-4 h-4" />
                </button>
              </div>

              {/* Inner-Only Scrollable Edit Body */}
              <div className="ax-locked-modal-body px-5 py-5 flex flex-col gap-4">
                {/* Subject Pills */}
                <div className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                    Subject
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {subjects.map(s => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => {
                          sound.playClick();
                          setEditSubject(s.id);
                        }}
                        className={`ax-pressable min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer flex items-center gap-1.5 border ${
                          editSubject === s.id
                            ? 'ax-accent-btn font-bold'
                            : 'ax-well-chip hover:opacity-90'
                        }`}
                      >
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{
                            backgroundColor:
                              editSubject === s.id ? 'var(--accent-contrast)' : s.color
                          }}
                        />
                        <span>{s.name}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Mode & Date */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Session Mode
                    </span>
                    <div className="grid grid-cols-3 gap-1">
                      {SESSION_MODES.map(m => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            sound.playClick();
                            setEditMode(m);
                          }}
                          className={`ax-pressable min-h-[40px] px-2 py-1.5 rounded-xl text-xs font-semibold cursor-pointer text-center border ${
                            editMode === m
                              ? 'ax-accent-btn font-bold'
                              : 'ax-well-chip hover:opacity-90'
                          }`}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Date
                    </span>
                    <input
                      type="date"
                      required
                      value={editDateKey}
                      onChange={e => setEditDateKey(e.target.value)}
                      className="ios-glass-input px-3 py-2 min-h-[40px] text-xs font-mono ax-text"
                    />
                  </label>
                </div>

                {/* Chapter & Topic */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Chapter
                    </span>
                    <input
                      type="text"
                      value={editChapter}
                      onChange={e => setEditChapter(e.target.value)}
                      placeholder="e.g. GOC"
                      className="ios-glass-input px-3 py-2.5 min-h-[44px] text-xs ax-text"
                    />
                  </label>

                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Topic
                    </span>
                    <input
                      type="text"
                      required
                      value={editTopic}
                      onChange={e => setEditTopic(e.target.value)}
                      placeholder="e.g. Introduction to Hybridization"
                      className="ios-glass-input px-3 py-2.5 min-h-[44px] text-xs ax-text"
                    />
                  </label>
                </div>

                {/* Time Breakdown */}
                <div className="grid grid-cols-3 gap-2.5">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Active (m)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editActiveMins}
                      onChange={e => setEditActiveMins(e.target.value)}
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Practice (m)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editPracticeMins}
                      onChange={e => setEditPracticeMins(e.target.value)}
                      placeholder="0"
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Check (m)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editCheckingMins}
                      onChange={e => setEditCheckingMins(e.target.value)}
                      placeholder="0"
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                </div>

                {/* Pages & Questions */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Start Pg
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editStartPage}
                      onChange={e => setEditStartPage(e.target.value)}
                      placeholder="-"
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      End Pg
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editEndPage}
                      onChange={e => setEditEndPage(e.target.value)}
                      placeholder="-"
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      MCQs
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editMcqCount}
                      onChange={e => setEditMcqCount(e.target.value)}
                      placeholder="0"
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                      Errors
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={editErrors}
                      onChange={e => setEditErrors(e.target.value)}
                      placeholder="0"
                      className="ios-glass-input px-3 py-2 min-h-[42px] text-xs font-mono ax-text"
                    />
                  </label>
                </div>

                {/* Retention Score (Study / Revise only) */}
                {editMode !== 'Exercise' && (
                  <div className="axion-surface-l2 p-3.5 rounded-[16px] flex flex-col gap-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                        Retention Score
                      </span>
                      <span className="text-xs font-mono font-bold ax-status-emerald tabular-nums">
                        {editRetention} / 10
                      </span>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={10}
                      step={1}
                      value={editRetention}
                      onChange={e => setEditRetention(Number(e.target.value))}
                      className="w-full accent-[var(--accent-primary)] cursor-pointer"
                    />
                  </div>
                )}

                {editMode === 'Revise' && (
                  <div className="axion-surface-l2 p-3.5 rounded-[16px] flex items-center justify-between gap-3">
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <span className="text-xs font-semibold ax-text">
                        Did you discover a major conceptual error?
                      </span>
                      <span className="text-[10px] ax-text-muted leading-snug">
                        Ignore minor forgotten facts; flag only major conceptual misunderstandings.
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          sound.playClick();
                          setEditMajorConceptualError(false);
                        }}
                        className={`ax-pressable min-h-[34px] px-3 py-1 rounded-lg text-xs font-mono font-semibold border cursor-pointer ${
                          !editMajorConceptualError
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
                          setEditMajorConceptualError(true);
                        }}
                        className={`ax-pressable min-h-[34px] px-3 py-1 rounded-lg text-xs font-mono font-semibold border cursor-pointer ${
                          editMajorConceptualError
                            ? 'bg-rose-500/20 border-rose-500/60 ax-status-rose font-bold'
                            : 'ax-well-chip hover:opacity-90'
                        }`}
                      >
                        Yes
                      </button>
                    </div>
                  </div>
                )}

                {/* Notes & Friction */}
                <label className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                    Notes
                  </span>
                  <textarea
                    rows={3}
                    value={editNotes}
                    onChange={e => setEditNotes(e.target.value)}
                    placeholder="Key takeaways, formulas, or observations..."
                    className="ios-glass-input px-3 py-2.5 text-xs ax-text resize-none"
                  />
                </label>

                <label className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
                    Friction / Mistakes
                  </span>
                  <textarea
                    rows={2}
                    value={editFriction}
                    onChange={e => setEditFriction(e.target.value)}
                    placeholder="Optional conceptual gaps or error notes..."
                    className="ios-glass-input px-3 py-2.5 text-xs ax-text resize-none"
                  />
                </label>
              </div>

              {/* Pinned Action Footer */}
              <div className="shrink-0 px-5 py-4 border-t ax-border-subtle ax-header-glass flex items-center justify-between gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    sound.playModalClose();
                    setEditingSession(null);
                  }}
                  className="ax-pressable min-h-[44px] px-4 py-2 rounded-xl ax-well-chip hover:opacity-90 border text-xs font-semibold ax-text cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingEdit || !editTopic.trim()}
                  className="ax-pressable min-h-[44px] px-6 py-2 rounded-xl ax-accent-btn border font-bold text-xs cursor-pointer disabled:opacity-50"
                >
                  {isSavingEdit ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}
    </div>
  );
}
