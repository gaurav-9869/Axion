import React, { useState, useEffect, useMemo, useRef } from 'react';
import { LogItem } from '../types';
import { useSubjects } from '../context/SubjectContext';
import { saveStudyLog, saveWeeklyReflection, getWeeklyReflections } from '../services/dbService';
import { audioManager } from '../lib/audio';
import { AxIcon } from './AxionIcons';
import { nanoid } from 'nanoid';

interface SundayReviewViewProps {
  loggedSessions: LogItem[];
  setLoggedSessions: React.Dispatch<React.SetStateAction<LogItem[]>>;
}

interface GoalChecklistItem {
  id: string;
  title: string;
  subject: string;
  done: boolean;
}

const DEFAULT_GOAL_DIRECTIVES: GoalChecklistItem[] = [
  { id: 'g-1', title: 'Complete chapter reading & notes', subject: 'bio', done: false },
  { id: 'g-2', title: 'Solve 45+ timed practice questions', subject: 'phys', done: false },
  { id: 'g-3', title: 'Clear due revisions', subject: 'chem', done: false }
];

export default function SundayReviewView({ loggedSessions, setLoggedSessions }: SundayReviewViewProps) {
  const { subjects, getSubjectConfig } = useSubjects();
  const [allLogs, setAllLogs] = useState<LogItem[]>([]);

  const [goalItems, setGoalItems] = useState<GoalChecklistItem[]>(() => {
    try {
      const saved = localStorage.getItem('axion_goal_directives');
      if (saved) return JSON.parse(saved);
    } catch {}
    return DEFAULT_GOAL_DIRECTIVES;
  });
  const [exitingGoalIds, setExitingGoalIds] = useState<Record<string, boolean>>({});
  const [completingGoalIds, setCompletingGoalIds] = useState<Record<string, boolean>>({});
  const completeTimersRef = useRef<Record<string, number>>({});
  const [newGoalTitle, setNewGoalTitle] = useState('');
  const [newGoalSubject, setNewGoalSubject] = useState(() => subjects[0]?.id || 'bio');

  useEffect(() => {
    return () => {
      Object.values(completeTimersRef.current).forEach(id => window.clearTimeout(id));
    };
  }, []);

  const [whatWentWell, setWhatWentWell] = useState('');
  const [conceptualGaps, setConceptualGaps] = useState('');
  const [isSavingReview, setIsSavingReview] = useState(false);

  useEffect(() => {
    let isMounted = true;
    getWeeklyReflections()
      .then(reflections => {
        if (isMounted && reflections && reflections.length > 0) {
          const latest = reflections[0];
          if (latest.whatWentWell) setWhatWentWell(latest.whatWentWell);
          if (latest.conceptualGaps) setConceptualGaps(latest.conceptualGaps);
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    const logMap = new Map<string, LogItem>();
    if (Array.isArray(loggedSessions)) {
      loggedSessions.forEach(log => {
        if (log && log.id) {
          logMap.set(log.id, log);
        }
      });
    }
    setAllLogs(Array.from(logMap.values()));
  }, [loggedSessions]);

  const saveGoalsToLocal = (updated: GoalChecklistItem[]) => {
    setGoalItems(updated);
    try {
      localStorage.setItem('axion_goal_directives', JSON.stringify(updated));
    } catch {}
  };

  const handleAddGoalItem = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newGoalTitle.trim()) return;
    const item: GoalChecklistItem = {
      id: nanoid(8),
      title: newGoalTitle.trim(),
      subject: newGoalSubject,
      done: false
    };
    saveGoalsToLocal([...goalItems, item]);
    setNewGoalTitle('');
    audioManager.playTap();
  };

  const handleToggleGoalItem = (id: string) => {
    const target = goalItems.find(g => g.id === id);
    if (!target) return;

    if (completeTimersRef.current[id]) {
      window.clearTimeout(completeTimersRef.current[id]);
      delete completeTimersRef.current[id];
    }

    const isCurrentlyCompleted = target.done || Boolean(completingGoalIds[id]);

    if (!isCurrentlyCompleted) {
      audioManager.playToggle();
      setCompletingGoalIds(prev => ({ ...prev, [id]: true }));
      completeTimersRef.current[id] = window.setTimeout(() => {
        delete completeTimersRef.current[id];
        setGoalItems(prev => {
          const updated = prev.map(g => (g.id === id ? { ...g, done: true } : g));
          try {
            localStorage.setItem('axion_goal_directives', JSON.stringify(updated));
          } catch {}
          if (updated.length > 0 && updated.every(g => g.done)) {
            audioManager.playMilestone();
          }
          return updated;
        });
        setCompletingGoalIds(prev => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, 320);
    } else {
      audioManager.playToggle();
      setCompletingGoalIds(prev => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (target.done) {
        const updated = goalItems.map(g => (g.id === id ? { ...g, done: false } : g));
        saveGoalsToLocal(updated);
      }
    }
  };

  const handleDeleteGoalItem = (id: string) => {
    if (exitingGoalIds[id]) return;
    audioManager.playTap();
    setExitingGoalIds(prev => ({ ...prev, [id]: true }));
    setTimeout(() => {
      setGoalItems(prev => {
        const next = prev.filter(g => g.id !== id);
        try {
          localStorage.setItem('axion_goal_directives', JSON.stringify(next));
        } catch {}
        return next;
      });
      setExitingGoalIds(prev => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }, 180);
  };

  const refinements = useMemo(() => {
    return allLogs.filter(log => log.systemRefinement && log.systemRefinement.trim() !== '');
  }, [allLogs]);

  const handleToggleWorks = async (logId: string, currentVal: boolean | undefined) => {
    const targetLog = allLogs.find(l => l.id === logId);
    if (!targetLog) return;

    const updatedWorks = currentVal === undefined ? true : currentVal === true ? false : undefined;
    const updatedLog = { ...targetLog, systemRefinementWorks: updatedWorks };

    setAllLogs(prev => prev.map(p => (p.id === logId ? updatedLog : p)));

    if (setLoggedSessions) {
      setLoggedSessions(prev => prev.map(p => (p.id === logId ? updatedLog : p)));
    }

    audioManager.playToggle();
    try {
      await saveStudyLog(updatedLog);
    } catch {}
  };

  const handleSaveWeeklyReview = async () => {
    if (!whatWentWell.trim() && !conceptualGaps.trim()) {
      audioManager.playError();
      return;
    }

    setIsSavingReview(true);
    try {
      await saveWeeklyReflection({
        whatWentWell: whatWentWell.trim(),
        conceptualGaps: conceptualGaps.trim()
      });

      setWhatWentWell('');
      setConceptualGaps('');
      audioManager.playLogSave();
    } catch {
      audioManager.playError();
    } finally {
      setIsSavingReview(false);
    }
  };

  const completedGoalsCount = goalItems.filter(g => g.done || Boolean(completingGoalIds[g.id])).length;
  const activeGoalItems = useMemo(
    () => goalItems.filter(g => !g.done || Boolean(completingGoalIds[g.id])),
    [goalItems, completingGoalIds]
  );
  const completedGoalItems = useMemo(
    () => goalItems.filter(g => g.done && !completingGoalIds[g.id]),
    [goalItems, completingGoalIds]
  );

  const renderGoalRow = (item: GoalChecklistItem) => {
    const conf = getSubjectConfig(item.subject);
    const isExiting = Boolean(exitingGoalIds[item.id]);
    const isCompleting = Boolean(completingGoalIds[item.id]);
    const isChecked = item.done || isCompleting;
    return (
      <div
        key={item.id}
        onClick={() => handleToggleGoalItem(item.id)}
        className={`ax-task-row glass-inner-well px-4 py-3 rounded-2xl flex items-center justify-between gap-3 cursor-pointer ${
          isExiting ? 'ax-item-exit' : ''
        } ${
          isCompleting
            ? 'is-completing'
            : item.done
            ? 'is-completed'
            : 'hover:border-[var(--border-glass-hover)]'
        }`}
      >
        <div className="flex items-center gap-3.5 min-w-0 flex-1">
          <button
            type="button"
            role="checkbox"
            aria-checked={isChecked}
            data-checked={isChecked ? 'true' : 'false'}
            onClick={e => {
              e.stopPropagation();
              handleToggleGoalItem(item.id);
            }}
            className={`task-checkbox-btn ${isChecked ? 'is-checked' : ''}`}
            title={isChecked ? 'Mark Incomplete' : 'Mark Complete'}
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
            className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border shrink-0"
            style={{
              color: conf.color,
              backgroundColor: `${conf.color}18`,
              borderColor: `${conf.color}38`
            }}
          >
            {conf.name}
          </span>
          <span className="text-xs sm:text-sm font-medium min-w-0">
            <span
              className={`ax-task-title-text truncate ${
                isChecked ? 'ax-text-muted' : 'ax-text'
              }`}
            >
              {item.title}
            </span>
          </span>
        </div>

        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            handleDeleteGoalItem(item.id);
          }}
          className="ax-text-muted hover:ax-status-rose p-1 cursor-pointer shrink-0"
          title="Delete"
        >
          <AxIcon name="delete" className="ax-icon" />
        </button>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-6 w-full ax-text">
      {/* Checklist Card */}
      <div className="axion-surface-l2 p-5 sm:p-6 flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b ax-border-subtle pb-3.5">
          <div className="flex items-center gap-2.5">
            <AxIcon name="goals" className="ax-icon ax-status-emerald" />
            <h3 className="text-sm font-bold ax-text tracking-tight">Checklist</h3>
          </div>
          <span className="ax-accent-pill border px-2.5 py-1 rounded-lg text-xs font-mono font-bold tabular-nums">
            {completedGoalsCount} / {goalItems.length}
          </span>
        </div>

        <div className="flex flex-col gap-3">
          {activeGoalItems.length > 0 && (
            <div className="flex flex-col gap-2">
              {activeGoalItems.map(renderGoalRow)}
            </div>
          )}

          {completedGoalItems.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2.5 pt-1">
                <span className="text-[11px] font-mono font-semibold uppercase tracking-wider ax-text-muted">
                  Completed ({completedGoalItems.length})
                </span>
                <div className="flex-1 h-px bg-[var(--border-glass-subtle)]" />
              </div>
              {completedGoalItems.map(renderGoalRow)}
            </div>
          )}
        </div>

        <form onSubmit={handleAddGoalItem} className="flex flex-col sm:flex-row gap-2.5 pt-1">
          <select
            value={newGoalSubject}
            onChange={e => setNewGoalSubject(e.target.value)}
            className="ios-glass-input px-3 py-2.5 text-xs ax-text font-medium sm:w-40"
          >
            {subjects.map(s => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={newGoalTitle}
            onChange={e => setNewGoalTitle(e.target.value)}
            placeholder="Add target..."
            className="flex-1 ios-glass-input px-3.5 py-2.5 text-xs ax-text"
          />
          <button
            type="submit"
            className="ax-tap ax-accent-btn border px-4 py-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
          >
            <AxIcon name="plus" className="ax-icon" />
            <span>Add</span>
          </button>
        </form>
      </div>

      {/* 2-Column Split: Reflection + Refinements */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <div className="axion-surface-l2 p-5 sm:p-6 flex flex-col gap-5">
          <div className="border-b ax-border-subtle pb-3 flex items-center gap-2.5">
            <AxIcon name="review" className="ax-icon ax-status-emerald" />
            <h3 className="text-sm font-bold tracking-tight ax-text">Reflection</h3>
          </div>

          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold ax-text-secondary">Wins</label>
              <textarea
                value={whatWentWell}
                onChange={e => setWhatWentWell(e.target.value)}
                placeholder="What went well this week?"
                className="ios-glass-input p-3.5 text-xs ax-text min-h-[115px] resize-y"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold ax-text-secondary">Gaps</label>
              <textarea
                value={conceptualGaps}
                onChange={e => setConceptualGaps(e.target.value)}
                placeholder="What needs attention next week?"
                className="ios-glass-input p-3.5 text-xs ax-text min-h-[115px] resize-y"
              />
            </div>

            <button
              onClick={handleSaveWeeklyReview}
              disabled={isSavingReview || (!whatWentWell.trim() && !conceptualGaps.trim())}
              className="ax-tap ax-accent-btn border w-full mt-1 font-bold rounded-xl py-3 text-xs disabled:opacity-40 cursor-pointer flex items-center justify-center gap-2"
            >
              <AxIcon name="tick" className="ax-icon" />
              <span>Save</span>
            </button>
          </div>
        </div>

        <div className="axion-surface-l2 p-5 sm:p-6 flex flex-col gap-5">
          <div className="border-b ax-border-subtle pb-3 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <AxIcon name="active" className="ax-icon ax-status-amber" />
              <h3 className="text-sm font-bold ax-text tracking-tight">Refinements</h3>
            </div>
            <span className="text-xs font-mono ax-text-muted tabular-nums">
              {refinements.length}
            </span>
          </div>

          <div className="flex flex-col gap-2.5">
            {refinements.length === 0 ? (
              <div className="p-8 text-center ax-text-muted border border-dashed ax-border-glass rounded-2xl text-xs">
                No refinements logged.
              </div>
            ) : (
              refinements.map(log => {
                const conf = getSubjectConfig(log.subject);
                return (
                  <div
                    key={log.id}
                    className="flex items-center justify-between p-3.5 glass-inner-well rounded-2xl hover:border-[var(--border-glass-hover)]"
                  >
                    <div className="flex flex-col gap-1 min-w-0 pr-3">
                      <div className="flex items-center gap-2">
                        <span
                          className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded"
                          style={{
                            color: conf.color,
                            backgroundColor: `${conf.color}18`,
                            border: `1px solid ${conf.color}38`
                          }}
                        >
                          {conf.name}
                        </span>
                        <span className="text-[10px] ax-text-muted font-medium truncate">
                          {log.topic}
                        </span>
                      </div>
                      <p className="text-xs font-semibold ax-text break-words">
                        "{log.systemRefinement}"
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => handleToggleWorks(log.id, log.systemRefinementWorks)}
                        className={`w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer border ${
                          log.systemRefinementWorks === true
                            ? 'bg-emerald-500/20 ax-status-emerald border-emerald-500/35'
                            : log.systemRefinementWorks === false
                            ? 'bg-rose-500/20 ax-status-rose border-rose-500/35'
                            : 'ax-well-chip ax-text-muted hover:ax-text'
                        }`}
                        title="Toggle status"
                      >
                        {log.systemRefinementWorks === true ? (
                          <AxIcon name="tick" className="ax-icon ax-status-emerald" />
                        ) : log.systemRefinementWorks === false ? (
                          <AxIcon name="close" className="ax-icon ax-status-rose" />
                        ) : (
                          <span className="text-[10px] font-mono">?</span>
                        )}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
