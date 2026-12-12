import React, { useState, useMemo } from 'react';
import { LogItem, UserSettings } from '../types';
import { useSubjects } from '../context/SubjectContext';
import { AxIcon } from './AxionIcons';
import { sound } from '../utils/sound';
import {
  computeAnalysisDashboardData,
  TimeframeWindow
} from '../services/analysisService';

interface Props {
  loggedSessions: LogItem[];
  userSettings: UserSettings;
  setUserSettings: React.Dispatch<React.SetStateAction<UserSettings>>;
}

const TIMEFRAME_OPTIONS: { id: TimeframeWindow; label: string }[] = [
  { id: '7d', label: '7D' },
  { id: '14d', label: '14D' },
  { id: '30d', label: '30D' },
  { id: 'all', label: 'All' }
];

export default function Analysis({ loggedSessions }: Props) {
  const { subjects } = useSubjects();
  const [timeframe, setTimeframe] = useState<TimeframeWindow>('7d');

  const data = useMemo(
    () => computeAnalysisDashboardData(loggedSessions, timeframe, subjects),
    [loggedSessions, timeframe, subjects]
  );

  const barCentersX = [75, 130, 185, 240, 295, 350, 405];
  const activeTimeframeIndex = TIMEFRAME_OPTIONS.findIndex(tf => tf.id === timeframe);

  return (
    <div className="w-full flex flex-col gap-5 select-none pb-10">
      {/* 1. TOP OVERVIEW METRICS STRIP */}
      <section className="axion-surface-l1 p-5 md:p-6">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2.5">
            <h2 className="text-base font-bold tracking-tight ax-text">Overview</h2>
            <span className="ax-accent-pill border text-xs font-mono px-2.5 py-1 rounded-lg tabular-nums">
              {timeframe === 'all' ? 'All Time' : timeframe.toUpperCase()}
            </span>
          </div>

          <span className="text-xs font-mono ax-text-muted">
            {loggedSessions.length} total sessions
          </span>
        </div>

        <div className="grid grid-cols-12 gap-3.5 lg:gap-5">
          <div className="col-span-6 lg:col-span-3 axion-surface-l2 p-4 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[11px] font-semibold uppercase tracking-wider">Time</span>
              <AxIcon name="time" className="w-5 h-5 ax-status-emerald" />
            </div>
            <div className="text-2xl font-bold font-mono ax-text tabular-nums">
              {data.totalTimeLabel}
            </div>
          </div>

          <div className="col-span-6 lg:col-span-3 axion-surface-l2 p-4 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[11px] font-semibold uppercase tracking-wider">Accuracy</span>
              <AxIcon name="tick" className="w-5 h-5 ax-status-sky" />
            </div>
            <div className="text-2xl font-bold font-mono ax-text tabular-nums">
              {data.overallAccuracy}%
            </div>
          </div>

          <div className="col-span-6 lg:col-span-3 axion-surface-l2 p-4 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[11px] font-semibold uppercase tracking-wider">Pace</span>
              <AxIcon name="active" className="w-5 h-5 ax-status-amber" />
            </div>
            <div className="text-2xl font-bold font-mono ax-text tabular-nums">
              {data.avgPaceLabel}
            </div>
          </div>

          <div className="col-span-6 lg:col-span-3 axion-surface-l2 p-4 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between ax-text-muted">
              <span className="text-[11px] font-semibold uppercase tracking-wider">Streak</span>
              <AxIcon name="goals" className="w-5 h-5 ax-status-emerald" />
            </div>
            <div className="text-2xl font-bold font-mono ax-status-emerald tabular-nums">
              {data.streakDays}d
            </div>
          </div>
        </div>
      </section>

      {/* 2. TELEMETRY CONTROLS & TIMEFRAME SELECTOR */}
      <section className="axion-surface-l1 p-5 md:p-6 flex flex-col gap-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h2 className="text-base font-bold tracking-tight ax-text">Telemetry</h2>
            <span className="ax-accent-pill border text-xs font-mono px-2.5 py-1 rounded-lg tabular-nums">
              4 Modules
            </span>
          </div>

          {/* Sliding Glider Segmented Pill */}
          <div className="ax-pill-track border relative grid grid-cols-4 gap-1 p-1 rounded-xl shrink-0 min-w-[220px]">
            <div
              aria-hidden="true"
              className="ax-glider-pill ax-accent-pill border absolute top-1 bottom-1 left-1 w-[calc((100%-20px)/4)] rounded-lg pointer-events-none"
              style={{
                transform: `translate3d(calc(${activeTimeframeIndex >= 0 ? activeTimeframeIndex : 0} * (100% + 4px)), 0, 0)`
              }}
            />
            {TIMEFRAME_OPTIONS.map(tf => (
              <button
                key={tf.id}
                onClick={() => {
                  sound.playClick();
                  setTimeframe(tf.id);
                }}
                className={`relative z-10 px-3 py-1 rounded-lg text-xs font-mono font-semibold cursor-pointer text-center ${
                  timeframe === tf.id
                    ? 'ax-text'
                    : 'ax-text-muted hover:ax-text'
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>
        </div>

        {/* 2x2 Master Graphs Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* CHART 1: STUDY TIME (CONCENTRIC DONUT) */}
          <article className="axion-surface-l2 p-5 md:p-6 rounded-[20px] flex flex-col justify-between gap-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold ax-text tracking-tight">Study Time</h3>
              <span className="ax-accent-pill border px-2.5 py-1 rounded-lg text-xs font-mono tabular-nums">
                {timeframe === 'all' ? 'All Time' : timeframe.toUpperCase()}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row items-center justify-around gap-6 my-auto py-2">
              <div className="relative w-48 h-48 flex items-center justify-center shrink-0">
                <svg className="w-full h-full -rotate-90" viewBox="0 0 200 200">
                  <circle
                    cx="100"
                    cy="100"
                    r="74"
                    fill="none"
                    stroke="var(--border-glass-subtle)"
                    strokeWidth="20"
                  />
                  {data.totalStudyMinutes > 0 &&
                    data.donutSegments.map(seg =>
                      seg.minutes > 0 ? (
                        <circle
                          key={seg.id}
                          cx="100"
                          cy="100"
                          r="74"
                          fill="none"
                          stroke={seg.color}
                          strokeWidth="20"
                          strokeDasharray={seg.strokeDasharray}
                          strokeDashoffset={seg.strokeDashoffset}
                          strokeLinecap="butt"
                        />
                      ) : null
                    )}
                  <circle
                    cx="100"
                    cy="100"
                    r="63"
                    fill="none"
                    stroke="var(--border-glass-subtle)"
                    strokeWidth="1"
                  />
                  <circle
                    cx="100"
                    cy="100"
                    r="85"
                    fill="none"
                    stroke="var(--border-glass-subtle)"
                    strokeWidth="1"
                  />
                </svg>

                <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="text-[10px] font-mono uppercase tracking-widest ax-text-muted">
                    Total Time
                  </span>
                  <span className="text-xl font-bold font-mono ax-text mt-0.5 tabular-nums">
                    {data.totalTimeLabel}
                  </span>
                </div>
              </div>

              {/* Subject Legend Grid */}
              <div className="grid grid-cols-2 gap-3 w-full sm:w-auto flex-1 max-w-xs">
                {data.donutSegments.map(seg => (
                  <div
                    key={seg.id}
                    className="p-3 rounded-xl glass-inner-well flex flex-col gap-1 min-w-0"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: seg.color }}
                      />
                      <span className="text-xs font-semibold ax-text-secondary truncate">{seg.name}</span>
                    </div>
                    <div className="flex items-baseline justify-between mt-1">
                      <span className="text-sm font-mono font-bold ax-text tabular-nums">
                        {seg.hoursLabel}
                      </span>
                      <span className="text-[11px] font-mono ax-status-emerald tabular-nums">
                        {seg.percent}%
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </article>

          {/* CHART 2: DAILY ACTIVITY (STACKED BAR CHART) */}
          <article className="axion-surface-l2 p-5 md:p-6 rounded-[20px] flex flex-col justify-between gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold ax-text tracking-tight shrink-0">Daily Activity</h3>
              <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs font-mono ax-text-muted">
                {data.donutSegments.map(sub => (
                  <span key={sub.id} className="flex items-center gap-1.5 whitespace-nowrap">
                    <i
                      className="w-2 h-2 rounded-xs inline-block shrink-0"
                      style={{ backgroundColor: sub.color }}
                    />
                    <span className="truncate max-w-[96px]">{sub.name}</span>
                  </span>
                ))}
              </div>
            </div>

            <div className="w-full h-56 relative my-auto">
              <svg className="w-full h-full overflow-visible" viewBox="0 0 460 220">
                {[0, 0.25, 0.5, 0.75, 1].map((ratio, idx) => {
                  const y = Math.round(20 + ratio * 160);
                  const labelHrs = Math.round(data.maxDailyHours * (1 - ratio));
                  return (
                    <g key={idx}>
                      <line
                        x1="40"
                        y1={y}
                        x2="445"
                        y2={y}
                        stroke={ratio === 1 ? 'var(--border-glass)' : 'var(--border-glass-subtle)'}
                        strokeWidth="1"
                        strokeDasharray={ratio === 1 ? undefined : '4 4'}
                      />
                      <text
                        x="30"
                        y={y + 4}
                        textAnchor="end"
                        fill="var(--ink-muted)"
                        fontFamily="JetBrains Mono, monospace"
                        fontSize="10"
                      >
                        {labelHrs}h
                      </text>
                    </g>
                  );
                })}

                {data.dailyBars.map((bar, idx) => {
                  const centerX = barCentersX[idx] || 75 + idx * 55;
                  const rectX = centerX - 13;
                  return (
                    <g key={bar.dateStr}>
                      {bar.segments.length === 0 ? (
                        <rect
                          x={rectX}
                          y={177}
                          width="26"
                          height="3"
                          rx="1.5"
                          fill="var(--border-glass)"
                        />
                      ) : (
                        bar.segments.map((seg, sIdx) => (
                          <rect
                            key={`${bar.dateStr}-${seg.subject}-${sIdx}`}
                            x={rectX}
                            y={seg.yPx}
                            width="26"
                            height={seg.heightPx}
                            rx="3"
                            fill={seg.color}
                          />
                        ))
                      )}
                      <text
                        x={centerX}
                        y="202"
                        textAnchor="middle"
                        fill={
                          idx === data.dailyBars.length - 1
                            ? 'var(--chart-accent, var(--accent-primary, #10b981))'
                            : 'var(--ink-muted)'
                        }
                        fontFamily="JetBrains Mono, monospace"
                        fontSize="11"
                      >
                        {bar.dayShort}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </article>

          {/* CHART 3: PRACTICE ACTIVITY */}
          <article className="axion-surface-l2 p-5 md:p-6 rounded-[20px] flex flex-col justify-between gap-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold ax-text tracking-tight">Practice Activity</h3>
              <span className="ax-accent-pill border px-2.5 py-1 rounded-lg text-xs font-mono tabular-nums">
                {data.overallAccuracy}% Accuracy
              </span>
            </div>

            <div className="space-y-4 my-auto">
              {data.practiceTracks.map(track => {
                const ratio = Math.max(track.questions > 0 ? 0.04 : 0, Math.min(1, track.accuracy / 100));
                return (
                  <div key={track.id} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold ax-text-secondary flex items-center gap-2">
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: track.color }}
                        />
                        {track.name}
                      </span>
                      <div className="font-mono ax-text-secondary tabular-nums">
                        <span className="ax-text font-bold">{track.questions}</span> Qs
                        <span className="ax-text-muted mx-1">·</span>
                        <span style={{ color: track.color }} className="font-semibold">
                          {track.accuracy}% Acc
                        </span>
                      </div>
                    </div>
                    <div className="h-2.5 w-full rounded-full ax-pill-track border overflow-hidden p-0.5">
                      <div
                        className="h-full w-full rounded-full origin-left"
                        style={{
                          transform: `scaleX(${ratio})`,
                          transition: 'transform 180ms var(--ease-standard)',
                          backgroundColor: track.color
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-2 pt-3.5 border-t ax-border-subtle grid grid-cols-3 gap-2 text-center">
              <div>
                <div className="text-[10px] font-mono uppercase ax-text-muted font-semibold">
                  Accuracy
                </div>
                <div className="text-sm font-mono font-bold ax-text mt-0.5 tabular-nums">
                  {data.overallAccuracy}%
                </div>
              </div>
              <div className="border-x ax-border-subtle">
                <div className="text-[10px] font-mono uppercase ax-text-muted font-semibold">
                  Avg Pace
                </div>
                <div className="text-sm font-mono font-bold ax-status-emerald mt-0.5 tabular-nums">
                  {data.avgSecondsPerItem}s
                </div>
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase ax-text-muted font-semibold">
                  Streak
                </div>
                <div className="text-sm font-mono font-bold ax-status-amber mt-0.5 tabular-nums">
                  {data.streakDays}d
                </div>
              </div>
            </div>
          </article>

          {/* CHART 4: STUDY PACE (DYNAMIC ACCENT TRENDLINE) */}
          <article className="axion-surface-l2 p-5 md:p-6 rounded-[20px] flex flex-col justify-between gap-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold ax-text tracking-tight">Study Pace</h3>
              <div className="flex items-center gap-2">
                <span
                  className="w-2 h-2 rounded-full"
                  style={{ backgroundColor: 'var(--chart-accent, var(--accent-primary, #10b981))' }}
                />
                <span className="ax-accent-pill border px-2.5 py-1 rounded-lg text-xs font-mono tabular-nums font-semibold">
                  {data.avgPaceLabel}
                </span>
              </div>
            </div>

            <div className="w-full h-52 relative my-auto">
              <svg className="w-full h-full overflow-visible" viewBox="0 0 460 190">
                <defs>
                  <linearGradient id="axPaceFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--chart-accent, #10b981)" stopOpacity="0.24" />
                    <stop offset="100%" stopColor="var(--chart-accent, #10b981)" stopOpacity="0.0" />
                  </linearGradient>
                </defs>

                {[0, 0.33, 0.66, 1].map((ratio, idx) => {
                  const y = Math.round(20 + ratio * 130);
                  const labelHrs = Math.round(10 * (1 - ratio));
                  return (
                    <g key={idx}>
                      <line
                        x1="40"
                        y1={y}
                        x2="445"
                        y2={y}
                        stroke={ratio === 1 ? 'var(--border-glass)' : 'var(--border-glass-subtle)'}
                        strokeWidth="1"
                        strokeDasharray={ratio === 1 ? undefined : '4 4'}
                      />
                      <text
                        x="30"
                        y={y + 4}
                        textAnchor="end"
                        fill="var(--ink-muted)"
                        fontFamily="JetBrains Mono, monospace"
                        fontSize="10"
                      >
                        {labelHrs}
                      </text>
                    </g>
                  );
                })}

                {data.bezierAreaPath && (
                  <path d={data.bezierAreaPath} fill="url(#axPaceFill)" />
                )}
                {data.bezierLinePath && (
                  <path
                    d={data.bezierLinePath}
                    fill="none"
                    stroke="var(--chart-accent, var(--accent-primary, #10b981))"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                )}

                {data.paceNodes.map((pt, idx) => (
                  <g key={idx}>
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r="4"
                      fill="var(--chart-accent, var(--accent-primary, #10b981))"
                      stroke="rgb(var(--surface-l2-rgb))"
                      strokeWidth="2"
                    />
                    <text
                      x={pt.x}
                      y="178"
                      textAnchor="middle"
                      fill={
                        idx === data.paceNodes.length - 1
                          ? 'var(--chart-accent, var(--accent-primary, #10b981))'
                          : 'var(--ink-muted)'
                      }
                      fontFamily="JetBrains Mono, monospace"
                      fontSize="11"
                    >
                      {pt.dayLabel}
                    </text>
                  </g>
                ))}
              </svg>
            </div>
          </article>
        </div>
      </section>
    </div>
  );
}
