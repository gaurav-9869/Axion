import React, { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useModalViewportGuard } from '../hooks/useViewportProfile';
import {
  PlanItem,
  LogItem,
  getLocalDateString,
  ChatShortcut,
  DailyChatMessage,
  DailyChatThread
} from '../types';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { auth, onAuthStateChanged } from '../firebase';
import {
  getDailyPlan,
  getRecentStudyLogs
} from '../services/dbService';
import {
  getDailyChatMessages,
  saveDailyChatMessage,
  getAvailableChatDates,
  deleteDailyChatThread,
  deleteAllDailyChatThreads,
  setViewportClearedTimestamp,
  extractEmbeddedCommands,
  executeBatchCommands,
  categorizeAndExtractOperations,
  selectChatContextFilter,
  buildWorkspaceOverviewContext,
  buildFilteredSessionContext
} from '../services/chatService';
import {
  getChatShortcuts,
  addChatShortcut,
  updateChatShortcut,
  reorderChatShortcut,
  removeChatShortcut,
  DEFAULT_CHAT_SHORTCUTS
} from '../services/shortcutService';
import { streamWithGemini } from '../lib/gemini';
import { sound } from '../utils/sound';
import { AxIcon } from './AxionIcons';

interface Props {
  morningPlan: PlanItem[];
  setMorningPlan: React.Dispatch<React.SetStateAction<PlanItem[]>>;
  loggedSessions: LogItem[];
  setLoggedSessions: React.Dispatch<React.SetStateAction<LogItem[]>>;
  chatHistoryEnabled?: boolean;
  onToggleChatHistory?: (enabled: boolean) => void;
}

type DiagramData = NonNullable<DailyChatMessage['diagramData']>;

interface Message {
  role: 'user' | 'assistant';
  content: string;
  isError?: boolean;
  actionCard?: {
    title: string;
    items: string[];
  };
  diagramData?: DiagramData;
}

const DEFAULT_GREETING: Message = {
  role: 'assistant',
  content: 'Ready. How would you like to structure your sessions today?'
};

function stripStreamingCommandPreview(raw: string): string {
  return raw
    .replace(/:::[\s\S]*?:::/g, '')
    .replace(/:::[\s\S]*$/g, '')
    .trim();
}

function extractDiagramBlock(raw: string): {
  textWithoutDiagram: string;
  diagramData?: DiagramData;
} {
  if (!raw) return { textWithoutDiagram: raw };

  let working = raw;
  let found: DiagramData | undefined;

  // 1. Fenced ```diagram { ... } ``` block or ::: { "diagram": ... } ::: block
  const fencedDiagramRegex = /```diagram\s*([\s\S]*?)\s*```/i;
  const colonDiagramRegex = /:::\s*(\{[\s\S]*?"diagram"\s*:[\s\S]*?\})\s*:::/i;
  const fencedMatch = working.match(fencedDiagramRegex) || working.match(colonDiagramRegex);
  if (fencedMatch) {
    try {
      const parsed = JSON.parse(fencedMatch[1].trim());
      const payload = parsed?.diagram || parsed;
      if (payload && typeof payload === 'object' && Array.isArray(payload.steps)) {
        found = {
          title: String(payload.title || 'Concept Flow'),
          type:
            payload.type === 'cycle' ||
            payload.type === 'comparison' ||
            payload.type === 'hierarchy'
              ? payload.type
              : 'flow',
          steps: payload.steps
            .filter((s: any) => s && (s.label || s.desc))
            .map((s: any) => ({
              label: String(s.label || ''),
              desc: String(s.desc || '')
            }))
        };
        working = working.replace(fencedMatch[0], '').trim();
      }
    } catch {}
  }

  return { textWithoutDiagram: working, diagramData: found };
}

function replaceLatexTokens(expr: string): string {
  return expr
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1) / ($2)')
    .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
    .replace(/\\Delta/g, 'Δ')
    .replace(/\\alpha/g, 'α')
    .replace(/\\beta/g, 'β')
    .replace(/\\gamma/g, 'γ')
    .replace(/\\theta/g, 'θ')
    .replace(/\\lambda/g, 'λ')
    .replace(/\\omega/g, 'ω')
    .replace(/\\sigma/g, 'σ')
    .replace(/\\mu/g, 'μ')
    .replace(/\\pi/g, 'π')
    .replace(/\\infty/g, '∞')
    .replace(/\\approx/g, '≈')
    .replace(/\\neq/g, '≠')
    .replace(/\\leq/g, '≤')
    .replace(/\\geq/g, '≥')
    .replace(/\\times/g, '×')
    .replace(/\\cdot/g, '·')
    .replace(/\\pm/g, '±')
    .replace(/\\rightarrow/g, '→')
    .replace(/\\leftarrow/g, '←')
    .replace(/\^2\b/g, '²')
    .replace(/\^3\b/g, '³')
    .replace(/\\text\{([^{}]+)\}/g, '$1');
}

function isGfmSeparatorLine(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)+\s*\|?\s*$/.test(line);
}

function splitPipeRow(line: string, stripListPrefix: boolean): { cells: string[]; hadBorderPipes: boolean } | null {
  const base = stripListPrefix
    ? line.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '').trim()
    : line.trim();
  if (!base || !base.includes('|')) return null;
  // Avoid treating plain prose with URLs or single pipe as a table unless bordered
  const hadBorderPipes = base.startsWith('|') && base.endsWith('|');
  const rawParts = base.split(/(?<!\\)\|/);
  if (rawParts.length < 2) return null;

  const trimmedParts = [...rawParts];
  if (base.startsWith('|')) trimmedParts.shift();
  if (base.endsWith('|') && trimmedParts.length > 0) trimmedParts.pop();

  const cells = trimmedParts.map(c => c.trim());
  if (cells.length < 2) return null;
  return { cells, hadBorderPipes };
}

function stripCellFormatting(cell: string): string {
  return cell.trim().replace(/^[*_`]+|[*_`]+$/g, '').trim();
}

function looksLikeDataRow(cells: string[]): boolean {
  const first = stripCellFormatting(cells[0] || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(first)) return true;
  if (/^\[?[A-Z]{2,8}\]?/.test(first)) return true;
  return cells.some(c => {
    const t = stripCellFormatting(c);
    return (
      /^\d+(\.\d+)?\s*(m|min|mins|h|hr|hrs|q|qs)$/i.test(t) ||
      /^\(?R:\s*[\d.]+\/10\)?$/i.test(t) ||
      /^MISSED$/i.test(t) ||
      /^\[[A-Z]{2,8}\]\s+(Study|Revise|Exercise)/i.test(t)
    );
  });
}

function inferColumnHeaders(rows: string[][], colCount: number): string[] {
  const used = new Set<string>();
  const headers: string[] = [];

  for (let c = 0; c < colCount; c++) {
    const colVals = rows.map(r => stripCellFormatting(r[c] || '')).filter(Boolean);
    let candidate = `Col ${c + 1}`;

    if (colVals.length > 0) {
      if (colVals.every(v => /^\d{4}-\d{2}-\d{2}$/.test(v))) {
        candidate = 'Date';
      } else if (colVals.some(v => /^\[?[A-Z]{2,8}\]?\s+(Study|Revise|Exercise)/i.test(v))) {
        candidate = 'Session';
      } else if (colVals.every(v => /^\[?[A-Z]{2,8}\]?$/.test(v))) {
        candidate = 'Subject';
      } else if (
        colVals.some(v => /^\d+(\.\d+)?\s*(m|min|mins|h|hr|hrs)$/i.test(v)) &&
        colVals.every(v => /^\d+(\.\d+)?\s*(m|min|mins|h|hr|hrs)$|^MISSED$/i.test(v))
      ) {
        candidate = 'Duration';
      } else if (colVals.some(v => /^\(?R:\s*[\d.]+\/10\)?$/i.test(v))) {
        candidate = 'Score / Status';
      } else if (colVals.some(v => /^\d+\s*Q|\d+Q\/\d+E/i.test(v))) {
        candidate = 'Questions';
      } else if (c === 0) {
        candidate = 'Item';
      } else if (c === 1) {
        candidate = 'Details';
      } else if (c === 2) {
        candidate = 'Topic';
      } else {
        candidate = 'Notes';
      }
    }

    let finalName = candidate;
    let suffix = 2;
    while (used.has(finalName)) {
      finalName = `${candidate} ${suffix++}`;
    }
    used.add(finalName);
    headers.push(finalName);
  }

  return headers;
}

function formatGfmTableLines(header: string[], bodyRows: string[][]): string[] {
  const maxCols = Math.max(header.length, ...bodyRows.map(r => r.length));
  const pad = (row: string[]) => {
    const out = row.slice(0, maxCols);
    while (out.length < maxCols) out.push('');
    return out;
  };
  const h = pad(header);
  const lines = [
    `| ${h.join(' | ')} |`,
    `| ${h.map(() => '---').join(' | ')} |`
  ];
  bodyRows.forEach(r => {
    lines.push(`| ${pad(r).join(' | ')} |`);
  });
  return lines;
}

/**
 * Normalizes valid GFM tables (ensuring blank-line boundaries & consistent column counts),
 * bulleted/numbered pipe lists (e.g. `• 2026-12-30 | [BIO] Study | ...`), headerless
 * pipe blocks, and tab-separated rows into standard GFM Markdown tables.
 */
function normalizeLooseTables(segment: string): string {
  const lines = segment.split('\n');
  const out: string[] = [];
  let i = 0;

  const pushTable = (tableLines: string[]) => {
    if (out.length > 0 && out[out.length - 1].trim() !== '') {
      out.push('');
    }
    out.push(...tableLines);
  };

  while (i < lines.length) {
    const line = lines[i];

    // 1. Existing GFM table (header + separator row)
    if (
      i + 1 < lines.length &&
      line.includes('|') &&
      isGfmSeparatorLine(lines[i + 1])
    ) {
      const headerParsed = splitPipeRow(line, false);
      if (headerParsed) {
        const bodyRows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j];
          if (!rowLine.trim() || !rowLine.includes('|')) break;
          const rowParsed = splitPipeRow(rowLine, false);
          if (!rowParsed) break;
          bodyRows.push(rowParsed.cells);
          j++;
        }
        pushTable(formatGfmTableLines(headerParsed.cells, bodyRows));
        if (j < lines.length && lines[j].trim() !== '') {
          out.push('');
        }
        i = j;
        continue;
      }
    }

    // 2. Loose / bulleted / headerless pipe-delimited rows (2+ consecutive lines)
    const firstPipe = splitPipeRow(line, true);
    if (firstPipe && (firstPipe.cells.length >= 3 || firstPipe.hadBorderPipes)) {
      const collected: { cells: string[]; hadBorderPipes: boolean }[] = [firstPipe];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim() || isGfmSeparatorLine(nextLine)) break;
        const parsed = splitPipeRow(nextLine, true);
        if (!parsed) break;
        collected.push(parsed);
        j++;
      }

      const hasEnoughRows = collected.length >= 2;
      const maxCols = Math.max(...collected.map(r => r.cells.length));
      if (hasEnoughRows && (maxCols >= 3 || collected.every(r => r.hadBorderPipes))) {
        const rawRows = collected.map(r => r.cells);
        const firstIsData = looksLikeDataRow(rawRows[0]);
        const header = firstIsData ? inferColumnHeaders(rawRows, maxCols) : rawRows[0];
        const body = firstIsData ? rawRows : rawRows.slice(1);
        pushTable(formatGfmTableLines(header, body));
        if (j < lines.length && lines[j].trim() !== '') {
          out.push('');
        }
        i = j;
        continue;
      }
    }

    // 3. Tab-separated table (2+ consecutive lines with >= 2 tabs)
    if (line.includes('\t') && line.split('\t').length >= 3) {
      const tabRows: string[][] = [line.split('\t').map(c => c.trim())];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim() || !nextLine.includes('\t')) break;
        const cells = nextLine.split('\t').map(c => c.trim());
        if (cells.length < 2) break;
        tabRows.push(cells);
        j++;
      }
      if (tabRows.length >= 2) {
        const maxCols = Math.max(...tabRows.map(r => r.length));
        const firstIsData = looksLikeDataRow(tabRows[0]);
        const header = firstIsData ? inferColumnHeaders(tabRows, maxCols) : tabRows[0];
        const body = firstIsData ? tabRows : tabRows.slice(1);
        pushTable(formatGfmTableLines(header, body));
        if (j < lines.length && lines[j].trim() !== '') {
          out.push('');
        }
        i = j;
        continue;
      }
    }

    out.push(line);
    i++;
  }

  return out.join('\n');
}

/**
 * Formats LaTeX/math notation and normalizes GFM & loose pipe/tab tables,
 * while preserving fenced code blocks (`...`) and inline code spans untouched.
 */
function formatMathAndMarkdown(raw: string): string {
  if (!raw) return '';

  // Split by fenced code blocks so code/JSON/SQL/CSV blocks stay completely untouched
  const segments = raw.split(/(```[\s\S]*?```)/g);

  return segments
    .map((segment, index) => {
      // Odd indices are fenced code blocks
      if (index % 2 === 1) {
        return segment;
      }

      // Preserve inline code spans inside prose
      const inlineSegments = segment.split(/(`[^`\n]+`)/g);
      const processed = inlineSegments
        .map((part, i) => {
          if (i % 2 === 1) return part;

          let out = part.replace(/\$\$([\s\S]*?)\$\$/g, (_, mathBlock) => {
            const cleaned = replaceLatexTokens(mathBlock.trim());
            return `\n\`${cleaned}\`\n`;
          });
          out = out.replace(/\\\[([\s\S]*?)\\\]/g, (_, mathBlock) => {
            const cleaned = replaceLatexTokens(mathBlock.trim());
            return `\n\`${cleaned}\`\n`;
          });
          out = out.replace(/\$([^\n$]+?)\$/g, (_, mathInline) => {
            const cleaned = replaceLatexTokens(mathInline.trim());
            return `\`${cleaned}\``;
          });
          out = out.replace(/\\\(([^\n]+?)\\\)/g, (_, mathInline) => {
            const cleaned = replaceLatexTokens(mathInline.trim());
            return `\`${cleaned}\``;
          });
          return replaceLatexTokens(out);
        })
        .join('');

      return normalizeLooseTables(processed);
    })
    .join('');
}

function formatThreadDateLabel(dateKey: string): string {
  const todayStr = getLocalDateString(0);
  const yesterdayStr = getLocalDateString(-1);
  if (dateKey === todayStr) return 'Today';
  if (dateKey === yesterdayStr) return 'Yesterday';
  const parsed = new Date(`${dateKey}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateKey;
  return parsed.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });
}

function parseCsvRows(text: string): string[][] | null {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 60) return null;
  const rows = lines.map(line => {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  });
  const colCount = rows[0]?.length || 0;
  if (colCount < 2) return null;
  if (!rows.every(r => r.length === colCount)) return null;
  return rows;
}

const CodeBlock: React.FC<{
  language?: string;
  code: string;
}> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);
  const [viewAsTable, setViewAsTable] = useState(() => language === 'csv');
  const csvRows = language === 'csv' ? parseCsvRows(code) : null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      sound.playClick();
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div className="my-2 rounded-xl border border-[var(--border-glass)] bg-[var(--surface-well-bg)] overflow-hidden">
      <div className="px-2.5 py-1.5 border-b border-[var(--border-glass-subtle)] flex items-center justify-between gap-2 bg-white/[0.03]">
        <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
          {language || 'code'}
        </span>
        <div className="flex items-center gap-1.5">
          {csvRows && (
            <button
              type="button"
              onClick={() => {
                sound.playClick();
                setViewAsTable(v => !v);
              }}
              className="px-2 py-0.5 rounded-md text-[10px] font-mono ax-well-chip ax-text-secondary hover:ax-text cursor-pointer"
            >
              {viewAsTable ? 'Raw' : 'Table'}
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="px-2 py-0.5 rounded-md text-[10px] font-mono ax-well-chip ax-text-secondary hover:ax-text cursor-pointer"
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      {csvRows && viewAsTable ? (
        <div className="w-full overflow-x-auto">
          <table className="w-full border-collapse text-left text-[11px] font-mono tabular-nums">
            <thead className="border-b border-[var(--border-glass)] bg-white/[0.04]">
              <tr>
                {csvRows[0].map((cell, idx) => (
                  <th
                    key={idx}
                    className="px-2.5 py-1.5 font-semibold ax-text whitespace-nowrap border-r last:border-r-0 border-[var(--border-glass-subtle)]"
                  >
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {csvRows.slice(1).map((row, rIdx) => (
                <tr
                  key={rIdx}
                  className="border-b last:border-b-0 border-[var(--border-glass-subtle)]"
                >
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      className="px-2.5 py-1.5 ax-text-secondary border-r last:border-r-0 border-[var(--border-glass-subtle)] whitespace-pre-wrap"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="p-2.5 overflow-x-auto text-[11px] font-mono leading-relaxed ax-text m-0">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
};

const DiagramCard: React.FC<{ diagram: DiagramData }> = ({ diagram }) => {
  return (
    <div
      className="max-w-[92%] w-full axion-surface-l2 p-3 flex flex-col gap-2"
      style={{ borderColor: 'var(--border-tint)' }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-glass-subtle)] pb-1.5">
        <span
          className="text-[11px] font-bold tracking-tight"
          style={{ color: 'var(--accent-primary)' }}
        >
          {diagram.title}
        </span>
        <span className="text-[10px] font-mono uppercase tracking-wider ax-text-muted">
          {diagram.type}
        </span>
      </div>
      <div
        className={
          diagram.type === 'comparison'
            ? 'grid grid-cols-1 sm:grid-cols-2 gap-2'
            : 'flex flex-col gap-1.5'
        }
      >
        {diagram.steps.map((step, idx) => (
          <div
            key={idx}
            className="rounded-xl border border-[var(--border-glass-subtle)] bg-[var(--surface-well-bg)] px-2.5 py-2 flex items-start gap-2"
          >
            <span
              className="text-[10px] font-mono font-bold mt-0.5 shrink-0 tabular-nums"
              style={{ color: 'var(--accent-primary)' }}
            >
              {diagram.type === 'cycle'
                ? `${idx + 1}→`
                : diagram.type === 'comparison'
                ? '•'
                : `${idx + 1}.`}
            </span>
            <div className="min-w-0 flex flex-col gap-0.5">
              {step.label && (
                <span className="text-[11px] font-semibold ax-text leading-snug">
                  {step.label}
                </span>
              )}
              {step.desc && (
                <span className="text-[11px] ax-text-secondary leading-snug">
                  {step.desc}
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

const MARKDOWN_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>['components'] = {
  table: ({ children }) => (
    <div className="my-2 w-full max-w-full overflow-x-auto rounded-xl border border-[var(--border-glass)] bg-[var(--surface-well-bg)]">
      <table className="w-full border-collapse text-left text-[11px] tabular-nums">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[var(--border-glass)] bg-white/[0.04]">
      {children}
    </thead>
  ),
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => (
    <tr className="border-b last:border-b-0 border-[var(--border-glass-subtle)]">
      {children}
    </tr>
  ),
  th: ({ children, style }) => (
    <th
      style={style}
      className="px-2.5 py-1.5 font-semibold ax-text whitespace-nowrap border-r last:border-r-0 border-[var(--border-glass-subtle)]"
    >
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td
      style={style}
      className="px-2.5 py-1.5 ax-text-secondary align-top border-r last:border-r-0 border-[var(--border-glass-subtle)]"
    >
      {children}
    </td>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const match = /language-([\w-]+)/.exec(className || '');
    const rawCode = String(children ?? '').replace(/\n$/, '');
    const isBlock = Boolean(match) || rawCode.includes('\n');
    if (isBlock) {
      return <CodeBlock language={match?.[1]} code={rawCode} />;
    }
    return (
      <code className="font-mono text-[11px] bg-[var(--surface-well-bg)] border border-[var(--border-glass-subtle)] px-1.5 py-0.5 rounded text-[var(--accent-primary)]">
        {children}
      </code>
    );
  },
  blockquote: ({ children }) => (
    <blockquote className="my-2 rounded-xl border border-[var(--border-glass)] bg-[var(--surface-well-bg)] px-3 py-2 text-[11px] ax-text-secondary [&>p]:m-0">
      {children}
    </blockquote>
  ),
  h1: ({ children }) => (
    <h1 className="text-sm font-bold tracking-tight ax-text mt-2 mb-1 first:mt-0">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-[13px] font-bold tracking-tight ax-text mt-2 mb-1 first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="text-xs font-bold tracking-tight ax-text mt-1.5 mb-0.5 first:mt-0">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="text-xs font-semibold ax-text mt-1.5 mb-0.5 first:mt-0">
      {children}
    </h4>
  ),
  p: ({ children }) => <p className="leading-relaxed my-1 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children, className }) => {
    const isTaskList = className?.includes('contains-task-list');
    return (
      <ul
        className={`my-1 space-y-0.5 ${
          isTaskList ? 'list-none pl-0' : 'list-disc pl-4'
        }`}
      >
        {children}
      </ul>
    );
  },
  ol: ({ children }) => (
    <ol className="my-1 space-y-0.5 list-decimal pl-4">{children}</ol>
  ),
  li: ({ children, className }) => {
    const isTaskItem = className?.includes('task-list-item');
    return (
      <li className={isTaskItem ? 'flex items-start gap-2 leading-relaxed' : 'leading-relaxed'}>
        {children}
      </li>
    );
  },
  input: ({ type, checked }) => {
    if (type !== 'checkbox') return null;
    return (
      <span
        aria-hidden="true"
        className={`inline-flex items-center justify-center w-3.5 h-3.5 mt-0.5 rounded border shrink-0 ${
          checked
            ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-white'
            : 'border-[var(--border-glass)] bg-[var(--surface-well-bg)]'
        }`}
      >
        {checked && (
          <svg viewBox="0 0 12 12" className="w-2.5 h-2.5 stroke-current fill-none" strokeWidth={2}>
            <path d="M2.5 6.2L5 8.5L9.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
    );
  },
  hr: () => <hr className="my-2.5 border-t border-[var(--border-glass-subtle)]" />,
  del: ({ children }) => <del className="opacity-60 line-through">{children}</del>,
  strong: ({ children }) => (
    <strong className="font-semibold text-[var(--accent-primary)]">{children}</strong>
  ),
  a: ({ href, children }) => {
    const safeHref =
      href && /^(https?:\/\/|mailto:)/i.test(href.trim()) ? href.trim() : undefined;
    if (!safeHref) {
      return <span className="underline decoration-dotted">{children}</span>;
    }
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className="underline underline-offset-2 font-medium text-[var(--accent-primary)] hover:opacity-80"
      >
        {children}
      </a>
    );
  },
  img: ({ src, alt }) => {
    const safeSrc =
      src && /^(https?:\/\/|data:image\/)/i.test(src.trim()) ? src.trim() : undefined;
    if (!safeSrc) return null;
    return (
      <img
        src={safeSrc}
        alt={alt || 'Assistant visual'}
        loading="lazy"
        className="my-2 max-w-full rounded-xl border border-[var(--border-glass)]"
      />
    );
  }
};

export default function Chatbot({
  morningPlan,
  setMorningPlan,
  loggedSessions,
  setLoggedSessions,
  chatHistoryEnabled = true,
  onToggleChatHistory
}: Props) {
  const todayStr = getLocalDateString(0);
  const [isOpen, setIsOpen] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);
  const [loadFullThread, setLoadFullThread] = useState(false);
  const [messages, setMessages] = useState<Message[]>([DEFAULT_GREETING]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);

  // History Panel State
  const [showHistory, setShowHistory] = useState(false);
  const [historyThreads, setHistoryThreads] = useState<DailyChatThread[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [deletingDate, setDeletingDate] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);

  // Configurable Shortcuts State
  const [shortcuts, setShortcuts] = useState<ChatShortcut[]>(DEFAULT_CHAT_SHORTCUTS);
  const [isManagingShortcuts, setIsManagingShortcuts] = useState(false);
  const [editingShortcutId, setEditingShortcutId] = useState<string | null>(null);
  const [shortcutLabelInput, setShortcutLabelInput] = useState('');
  const [shortcutSymbolInput, setShortcutSymbolInput] = useState('+');
  const [shortcutPromptInput, setShortcutPromptInput] = useState('');
  const [shortcutSaving, setShortcutSaving] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const scrollToBottom = () => {
    if (!showHistory) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, isOpen, showHistory]);

  useEffect(() => {
    const handleToggle = () => {
      setIsOpen(prev => {
        const next = !prev;
        if (next) {
          sound.playModalOpen();
        } else {
          sound.playModalClose();
        }
        return next;
      });
    };
    window.addEventListener('axion-toggle-chatbot', handleToggle);
    return () => window.removeEventListener('axion-toggle-chatbot', handleToggle);
  }, []);

  // Reset open/cached state when Settings clears all chat history
  useEffect(() => {
    const handleCleared = () => {
      setHistoryThreads([]);
      setSelectedDate(getLocalDateString(0));
      setLoadFullThread(false);
      setMessages([DEFAULT_GREETING]);
    };
    window.addEventListener('axion-chat-history-cleared', handleCleared);
    return () => window.removeEventListener('axion-chat-history-cleared', handleCleared);
  }, []);

  // Strictly close Assistant drawer on tab switch, screen rotation, viewport resize, or Escape
  useModalViewportGuard(isOpen, () => setIsOpen(false));

  const refreshHistoryThreads = useCallback(async () => {
    setThreadsLoading(true);
    try {
      const threads = await getAvailableChatDates();
      setHistoryThreads(threads);
    } catch {
      setHistoryThreads([]);
    } finally {
      setThreadsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen && showHistory) {
      refreshHistoryThreads();
    }
  }, [isOpen, showHistory, refreshHistoryThreads]);

  // Hydrate recent logs only if App state is empty when opening drawer
  useEffect(() => {
    if (!isOpen || loggedSessions.length > 0) return;
    let active = true;
    const currentToday = getLocalDateString(0);
    Promise.all([getRecentStudyLogs(7, 150), getDailyPlan(currentToday)])
      .then(([recentPage, dbPlan]) => {
        if (!active) return;
        if (recentPage.logs && recentPage.logs.length > 0) setLoggedSessions(recentPage.logs);
        if (dbPlan && dbPlan.length > 0 && selectedDate === currentToday) setMorningPlan(dbPlan);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isOpen, selectedDate, loggedSessions.length, setLoggedSessions, setMorningPlan]);

  // Load daily chat history and shortcuts
  useEffect(() => {
    let isMounted = true;

    const fetchHistoryForDate = async (dateStr: string, fullArchive: boolean) => {
      // When history is disabled and user isn't explicitly viewing a saved thread, start clean
      if (!chatHistoryEnabled && !fullArchive) {
        setMessages([DEFAULT_GREETING]);
        setHistoryLoading(false);
        return;
      }

      setHistoryLoading(true);
      try {
        const history = await getDailyChatMessages(dateStr, fullArchive);
        if (!isMounted) return;
        if (history && history.length > 0) {
          setMessages(
            history.map(m => ({
              role: m.sender === 'user' ? 'user' : 'assistant',
              content: m.text,
              diagramData: m.diagramData,
              actionCard:
                m.operationsExecuted && m.operationsExecuted.length > 0
                  ? {
                      title: 'Actions',
                      items: m.operationsExecuted.map(
                        op =>
                          `${op.type.toUpperCase()}: [${op.subject.toUpperCase()}] ${op.topic}`
                      )
                    }
                  : undefined
            }))
          );
        } else {
          setMessages([DEFAULT_GREETING]);
        }
      } catch {
        if (isMounted) setMessages([DEFAULT_GREETING]);
      } finally {
        if (isMounted) {
          setHistoryLoading(false);
        }
      }
    };

    const fetchShortcutsList = async () => {
      try {
        const list = await getChatShortcuts();
        if (isMounted && list.length > 0) {
          setShortcuts(list);
        }
      } catch {}
    };

    fetchHistoryForDate(selectedDate, loadFullThread);
    fetchShortcutsList();

    const unsubscribe = onAuthStateChanged(auth, user => {
      if (user) {
        fetchHistoryForDate(selectedDate, loadFullThread);
        fetchShortcutsList();
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [selectedDate, loadFullThread, chatHistoryEnabled]);

  // Start a new thread for today
  const handleNewThread = () => {
    sound.playClick();
    const currentToday = getLocalDateString(0);
    setViewportClearedTimestamp(currentToday, Date.now());
    setShowHistory(false);
    setLoadFullThread(false);
    setSelectedDate(currentToday);
    setMessages([DEFAULT_GREETING]);
  };

  const handleSelectHistoryThread = (dateKey: string) => {
    sound.playClick();
    setLoadFullThread(true);
    setSelectedDate(dateKey);
    setShowHistory(false);
  };

  const handleDeleteThread = async (
    e: React.MouseEvent,
    dateKey: string
  ) => {
    e.stopPropagation();
    if (deletingDate) return;
    sound.playClick();
    setDeletingDate(dateKey);
    try {
      await deleteDailyChatThread(dateKey);
      setHistoryThreads(prev => prev.filter(t => t.dateKey !== dateKey));
      if (dateKey === selectedDate) {
        setLoadFullThread(false);
        setSelectedDate(getLocalDateString(0));
        setMessages([DEFAULT_GREETING]);
      }
    } catch {
      sound.playError();
    } finally {
      setDeletingDate(null);
    }
  };

  const handleClearAllThreads = async () => {
    if (clearingAll) return;
    if (!confirmClearAll) {
      sound.playClick();
      setConfirmClearAll(true);
      return;
    }
    setClearingAll(true);
    try {
      await deleteAllDailyChatThreads();
      setHistoryThreads([]);
      setConfirmClearAll(false);
      setLoadFullThread(false);
      setSelectedDate(getLocalDateString(0));
      setMessages([DEFAULT_GREETING]);
      sound.playSuccess();
    } catch {
      sound.playError();
    } finally {
      setClearingAll(false);
    }
  };

  const resetShortcutEditor = () => {
    setEditingShortcutId(null);
    setShortcutLabelInput('');
    setShortcutSymbolInput('+');
    setShortcutPromptInput('');
  };

  const handleOpenAddShortcut = () => {
    sound.playClick();
    setIsManagingShortcuts(true);
    setEditingShortcutId('__new__');
    setShortcutLabelInput('');
    setShortcutSymbolInput('+');
    setShortcutPromptInput(input.trim() || '');
  };

  const handleStartEditShortcut = (sc: ChatShortcut) => {
    sound.playClick();
    setEditingShortcutId(sc.id);
    setShortcutLabelInput(sc.label);
    setShortcutSymbolInput(sc.symbol || '+');
    setShortcutPromptInput(sc.promptTemplate || sc.prompt || '');
  };

  const handleSaveShortcutForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanLabel = shortcutLabelInput.trim();
    const cleanPrompt = shortcutPromptInput.trim();
    const cleanSymbol = shortcutSymbolInput.trim() || '+';
    if (!cleanLabel || !cleanPrompt) return;

    setShortcutSaving(true);
    try {
      if (editingShortcutId === '__new__') {
        const { all } = await addChatShortcut({
          label: cleanLabel,
          symbol: cleanSymbol,
          promptTemplate: cleanPrompt
        });
        setShortcuts(all);
      } else if (editingShortcutId) {
        const updated = await updateChatShortcut(editingShortcutId, {
          label: cleanLabel,
          symbol: cleanSymbol,
          promptTemplate: cleanPrompt
        });
        setShortcuts(updated);
      }
      sound.playSuccess();
      resetShortcutEditor();
    } finally {
      setShortcutSaving(false);
    }
  };

  const handleReorderShortcut = async (id: string, dir: 'left' | 'right') => {
    sound.playClick();
    const updated = await reorderChatShortcut(id, dir);
    setShortcuts(updated);
  };

  const handleDeleteShortcut = async (id: string) => {
    sound.playClick();
    const updated = await removeChatShortcut(id);
    setShortcuts(updated);
    if (editingShortcutId === id) {
      resetShortcutEditor();
    }
  };

  const handleShortcutClick = (sc: ChatShortcut) => {
    sound.playClick();
    const promptText = (sc.promptTemplate || sc.prompt || '').trim();
    if (!promptText) return;
    setShowHistory(false);
    setInput(promptText);
    handleSend(promptText);
  };

  const handleSend = async (overrideMessage?: string) => {
    const userMsg = (overrideMessage !== undefined ? overrideMessage : input).trim();
    if (!userMsg || loading) return;

    sound.playClick();
    setShowHistory(false);
    setInput('');
    const updatedMessages: Message[] = [...messages, { role: 'user', content: userMsg }];
    setMessages(updatedMessages);
    setLoading(true);

    // Persist user message silently when history is enabled
    if (chatHistoryEnabled) {
      saveDailyChatMessage(selectedDate, {
        sender: 'user',
        text: userMsg
      }).catch(() => {});
    }

    try {
      const currentToday = getLocalDateString(0);

      let freshLogs = loggedSessions;
      let freshPlan = morningPlan;

      let contextFilter = selectChatContextFilter(userMsg, messages, freshLogs, currentToday);

      // Only query recent logs when in-memory App state isn't populated yet
      if (contextFilter.mode !== 'minimal' && (!freshLogs || freshLogs.length === 0)) {
        try {
          const quickFetch = Promise.all([getRecentStudyLogs(7, 150), getDailyPlan(currentToday)]);
          const softTimeout = new Promise<null>(resolve => setTimeout(() => resolve(null), 1500));
          const fetched = await Promise.race([quickFetch, softTimeout]);
          if (fetched) {
            const [recentPage, dbPlan] = fetched;
            if (recentPage?.logs && recentPage.logs.length > 0) {
              freshLogs = recentPage.logs;
              setLoggedSessions(recentPage.logs);
              contextFilter = selectChatContextFilter(userMsg, messages, freshLogs, currentToday);
            }
            if (dbPlan && dbPlan.length > 0 && selectedDate === currentToday) {
              freshPlan = dbPlan;
              setMorningPlan(dbPlan);
            }
          }
        } catch {}
      }

      const isMinimalMode = contextFilter.mode === 'minimal';

      // Build compact prior-turn buffer (excluding current userMsg to avoid duplicating it)
      const priorMessages = isMinimalMode ? messages.slice(-2) : messages.slice(-6);
      const maxTurnLen = isMinimalMode ? 240 : 380;
      const multiTurnBuffer = priorMessages
        .map(m => {
          const text = m.content.length > maxTurnLen ? `${m.content.slice(0, maxTurnLen)}...` : m.content;
          return `${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`;
        })
        .join('\n');

      let systemInstruction: string;
      let userPrompt: string;
      if (isMinimalMode) {
        systemInstruction =
          'You are Axion Assistant, a fast, helpful academic study companion. Reply concisely and clearly. When presenting structured comparisons, schedules, formulas, code, or step-by-step data, use standard Markdown tables, fenced code blocks, lists, and clean mathematical notation.';
        userPrompt = multiTurnBuffer ? `Recent Chat:\n${multiTurnBuffer}\n\nUser: ${userMsg}` : userMsg;
      } else {
        const workspaceContext =
          contextFilter.mode === 'overview'
            ? buildWorkspaceOverviewContext(freshLogs, freshPlan, currentToday)
            : buildFilteredSessionContext(freshLogs, freshPlan, currentToday, contextFilter);

        systemInstruction = `You are Axion Assistant, a fast, accurate academic study companion. Active Date: ${currentToday}.
Rules:
- Ground all session counts, dates, MCQs, retention, and progress answers strictly in the scoped workspace data provided.
- Study and Revise sessions advance spaced repetition; Exercise sessions track practice & errors only and never schedule revisions.
- If the user asks to log a session or plan tasks, include a JSON command block wrapped in :::{"operations":[...]}::: where each operation has: {"command":"add_log"|"add_plan"|"schedule_revision","date":"${selectedDate}","subject":"phys"|"chem"|"math"|"bio","chapter":"...","topic":"...","sessionType":"Study"|"Revise"|"Exercise","activeMins":45,"targetMins":45,"mcqCount":20,"retentionScore":8}
- Always format comparisons, session logs, schedules, and structured breakdowns using proper Markdown tables (with header + | --- | separator rows, never pipe-delimited bullet lists), fenced code blocks, lists, or checklists, and format formulas cleanly.`;

        userPrompt = `${workspaceContext}

${multiTurnBuffer ? `Recent Chat:\n${multiTurnBuffer}\n\n` : ''}User: ${userMsg}`;
      }

      let rawAiText = '';
      let hasStreamedBubble = false;

      for await (const chunk of streamWithGemini(userPrompt, {
        fastMode: isMinimalMode,
        systemInstruction
      })) {
        if (!chunk) continue;
        rawAiText += chunk;
        const previewText = stripStreamingCommandPreview(rawAiText);
        if (previewText) {
          if (!hasStreamedBubble) {
            hasStreamedBubble = true;
            setMessages(prev => [...prev, { role: 'assistant', content: previewText }]);
          } else {
            setMessages(prev => {
              if (prev.length === 0) return prev;
              const next = [...prev];
              next[next.length - 1] = { ...next[next.length - 1], content: previewText };
              return next;
            });
          }
        }
      }

      const { textWithoutDiagram: preDiagramClean, diagramData } = extractDiagramBlock(rawAiText);
      const { cleanedText, commands } = extractEmbeddedCommands(preDiagramClean);

      const finalCommands =
        commands.length > 0
          ? commands
          : isMinimalMode && !/\b(plan|schedule|log|studied|completed|done)\b/i.test(userMsg)
          ? []
          : categorizeAndExtractOperations(userMsg, 'phys', selectedDate);

      let operationsExecuted: any[] = [];
      const actionItems: string[] = [];

      if (finalCommands.length > 0) {
        const execResult = await executeBatchCommands(finalCommands, 'phys', selectedDate);
        operationsExecuted = execResult.operationsExecuted;

        execResult.operationsExecuted.forEach(op => {
          if (op.status === 'success') {
            actionItems.push(`${op.type.toUpperCase()}: [${op.subject.toUpperCase()}] ${op.topic}`);
          }
        });
      }

      const assistantReply =
        cleanedText ||
        (diagramData ? '' : actionItems.length > 0 ? 'Updated your workspace.' : 'Done.');

      const finalAssistantMsg: Message = {
        role: 'assistant',
        content: assistantReply,
        diagramData,
        actionCard:
          actionItems.length > 0
            ? {
                title: 'Actions',
                items: actionItems
              }
            : undefined
      };

      if (hasStreamedBubble) {
        setMessages(prev => {
          if (prev.length === 0) return [finalAssistantMsg];
          const next = [...prev];
          next[next.length - 1] = finalAssistantMsg;
          return next;
        });
      } else {
        setMessages(prev => [...prev, finalAssistantMsg]);
      }
      sound.playSuccess();

      if (chatHistoryEnabled) {
        saveDailyChatMessage(selectedDate, {
          sender: 'assistant',
          text: assistantReply,
          operationsExecuted,
          diagramData
        }).catch(() => {});
      }
    } catch (error: any) {
      sound.playError();
      const errorMsg =
        error?.message || 'Unable to reach Gemini. Check your network and API key in Settings.';
      setMessages(prev => [
        ...prev,
        {
          role: 'assistant',
          isError: true,
          content: errorMsg
        }
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      {/* Floating Chat Trigger Capsule (>=48px tap target) */}
      <button
        onClick={() => {
          if (isOpen) {
            sound.playModalClose();
            setIsOpen(false);
          } else {
            sound.playModalOpen();
            setIsOpen(true);
          }
        }}
        className="ax-tap w-12 h-12 min-w-[48px] min-h-[48px] rounded-full axion-capsule-l3 flex items-center justify-center ax-text cursor-pointer relative"
        title="Assistant"
        aria-label="Assistant"
      >
        <AxIcon name={isOpen ? 'close' : 'chat'} className="w-5 h-5" />
        <span
          className="absolute top-2.5 right-2.5 w-2 h-2 rounded-full"
          style={{ backgroundColor: 'var(--accent-primary)' }}
        />
      </button>

      {/* Full-Viewport Locked Level 4 Assistant Side Sheet (100dvh, Zero Drag/Shift, Inner-Only Scroll) */}
      {isOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ax-locked-modal-backdrop z-[105] flex justify-end items-end sm:items-stretch">
            <div
              className="absolute inset-0"
              onClick={() => {
                sound.playModalClose();
                setIsOpen(false);
              }}
            />
            <div
              onClick={e => e.stopPropagation()}
              className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[440px] lg:w-[480px] rounded-none sm:rounded-l-[24px] ax-window border-l ax-border-glass"
            >
              {/* 1. PINNED HEADER */}
              <div className="px-4 py-3.5 border-b ax-border-subtle ax-header-glass flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl ax-accent-pill border flex items-center justify-center shrink-0">
                    <AxIcon name="chat" className="w-4 h-4" />
                  </div>
                  <div className="flex flex-col min-w-0">
                    <h3 className="text-sm font-bold tracking-tight ax-text leading-tight">
                      {showHistory ? 'Chat History' : 'Assistant'}
                    </h3>
                    <span className="text-[10px] font-mono ax-text-muted truncate">
                      {showHistory
                        ? chatHistoryEnabled
                          ? `${historyThreads.length} saved`
                          : 'Saving paused'
                        : selectedDate !== todayStr
                        ? formatThreadDateLabel(selectedDate)
                        : chatHistoryEnabled
                        ? 'Today'
                        : 'Temporary'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {/* History Toggle Button */}
                  <button
                    type="button"
                    onClick={() => {
                      sound.playClick();
                      setConfirmClearAll(false);
                      setShowHistory(v => !v);
                    }}
                    className={`ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl border flex items-center justify-center cursor-pointer ${
                      showHistory
                        ? 'ax-accent-pill'
                        : 'ax-well-chip ax-text hover:ax-text'
                    }`}
                    title="Chat History"
                    aria-label="Chat History"
                  >
                    <AxIcon name="history" className="w-4 h-4" />
                  </button>

                  {/* New Thread Button (#ax-resync) */}
                  <button
                    type="button"
                    onClick={handleNewThread}
                    className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip flex items-center justify-center ax-text cursor-pointer"
                    title="New Thread"
                    aria-label="New Thread"
                  >
                    <AxIcon name="resync" className="w-4 h-4" />
                  </button>

                  {/* Close Drawer Button */}
                  <button
                    type="button"
                    onClick={() => {
                      sound.playModalClose();
                      setIsOpen(false);
                    }}
                    className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip flex items-center justify-center ax-text-secondary hover:ax-text cursor-pointer"
                    title="Close"
                    aria-label="Close"
                  >
                    <AxIcon name="close" className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* 2. BODY: EITHER HISTORY PANEL OR ACTIVE MESSAGES STREAM */}
              {showHistory ? (
                <div className="ax-locked-modal-body p-4 flex flex-col gap-3">
                  {/* Inline History Setting Toggle */}
                  <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-3">
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <span className="text-xs font-semibold ax-text">Save Chat History</span>
                      <span className="text-[11px] ax-text-muted">
                        {chatHistoryEnabled
                          ? 'Daily threads saved to account & device'
                          : 'Off — messages stay in this session only'}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={chatHistoryEnabled}
                      aria-label="Save Chat History"
                      onClick={() => {
                        sound.playToggle();
                        onToggleChatHistory?.(!chatHistoryEnabled);
                      }}
                      className={`w-11 h-6 rounded-full p-1 cursor-pointer flex items-center border ax-border-glass shrink-0 ${
                        chatHistoryEnabled ? 'justify-end' : 'justify-start'
                      }`}
                      style={{
                        backgroundColor: chatHistoryEnabled
                          ? 'var(--accent-primary)'
                          : 'var(--surface-well-bg)'
                      }}
                    >
                      <span className="w-4 h-4 rounded-full bg-white shadow" />
                    </button>
                  </div>

                  {/* Saved Threads Header + Clear All */}
                  {historyThreads.length > 0 && (
                    <div className="flex items-center justify-between gap-2 px-0.5 pt-1">
                      <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                        Saved Conversations
                      </span>
                      <div className="flex items-center gap-1.5">
                        {confirmClearAll && (
                          <button
                            type="button"
                            onClick={() => {
                              sound.playClick();
                              setConfirmClearAll(false);
                            }}
                            disabled={clearingAll}
                            className="px-2.5 py-1 rounded-lg ax-well-chip text-[11px] font-semibold ax-text-secondary cursor-pointer"
                          >
                            Cancel
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleClearAllThreads}
                          disabled={clearingAll}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer disabled:opacity-50 ${
                            confirmClearAll
                              ? 'bg-rose-500/20 border-rose-500/40 ax-status-rose'
                              : 'ax-well-chip ax-border-glass ax-text-secondary hover:ax-status-rose'
                          }`}
                        >
                          {clearingAll
                            ? 'Clearing...'
                            : confirmClearAll
                            ? 'Confirm Clear All'
                            : 'Clear All'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Threads List */}
                  {threadsLoading ? (
                    <div className="flex items-center justify-center py-10 ax-text-muted text-xs font-mono">
                      Loading history...
                    </div>
                  ) : historyThreads.length === 0 ? (
                    <div className="axion-surface-l2 p-6 text-center flex flex-col items-center gap-2 my-4">
                      <AxIcon name="history" className="w-6 h-6 ax-text-muted" />
                      <p className="text-xs font-semibold ax-text">No saved chats yet</p>
                      <p className="text-[11px] ax-text-muted max-w-[260px]">
                        {chatHistoryEnabled
                          ? 'Your daily conversations will appear here automatically.'
                          : 'Enable Save Chat History above to keep future conversations.'}
                      </p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {historyThreads.map(thread => {
                        const isActive = thread.dateKey === selectedDate && loadFullThread;
                        const isDeleting = deletingDate === thread.dateKey;
                        return (
                          <div
                            key={thread.dateKey}
                            onClick={() => handleSelectHistoryThread(thread.dateKey)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={e => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                handleSelectHistoryThread(thread.dateKey);
                              }
                            }}
                            className={`axion-surface-l2 p-3 flex items-center justify-between gap-3 cursor-pointer border ${
                              isActive
                                ? 'border-[var(--accent-primary)]'
                                : 'border-[var(--border-glass-subtle)]'
                            }`}
                          >
                            <div className="min-w-0 flex-1 flex flex-col gap-1">
                              <div className="flex items-center gap-2">
                                <span
                                  className="text-xs font-bold ax-text"
                                  style={
                                    isActive ? { color: 'var(--accent-primary)' } : undefined
                                  }
                                >
                                  {formatThreadDateLabel(thread.dateKey)}
                                </span>
                                <span className="text-[10px] font-mono ax-text-muted tabular-nums">
                                  {thread.dateKey}
                                </span>
                                {typeof thread.messageCount === 'number' &&
                                  thread.messageCount > 0 && (
                                    <span className="text-[10px] font-mono ax-text-muted tabular-nums">
                                      · {thread.messageCount} msgs
                                    </span>
                                  )}
                              </div>
                              <p className="text-[11px] ax-text-secondary line-clamp-2 m-0">
                                {thread.summary}
                              </p>
                            </div>

                            <button
                              type="button"
                              onClick={e => handleDeleteThread(e, thread.dateKey)}
                              disabled={isDeleting}
                              className="ax-pressable min-w-[40px] min-h-[40px] w-10 h-10 rounded-xl ax-well-chip flex items-center justify-center ax-text-muted hover:ax-status-rose cursor-pointer shrink-0 disabled:opacity-40"
                              title={`Delete ${thread.dateKey}`}
                              aria-label={`Delete chat from ${thread.dateKey}`}
                            >
                              <AxIcon name="delete" className="w-4 h-4" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="ax-locked-modal-body p-4 flex flex-col gap-3.5">
                  {selectedDate !== todayStr && (
                    <div className="axion-surface-l2 px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono ax-text-secondary">
                        Viewing {formatThreadDateLabel(selectedDate)} ({selectedDate})
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          sound.playClick();
                          setLoadFullThread(false);
                          setSelectedDate(todayStr);
                        }}
                        className="font-semibold cursor-pointer"
                        style={{ color: 'var(--accent-primary)' }}
                      >
                        Back to Today
                      </button>
                    </div>
                  )}

                  {historyLoading ? (
                    <div className="flex items-center justify-center h-full ax-text-muted text-xs font-mono">
                      Loading...
                    </div>
                  ) : (
                    messages.map((m, i) => (
                      <div
                        key={i}
                        className={`flex flex-col gap-1.5 ${
                          m.role === 'user' ? 'items-end' : 'items-start'
                        }`}
                      >
                        {(m.content || m.isError) && (
                          <div
                            className={`max-w-[92%] min-w-0 px-3.5 py-2.5 rounded-2xl text-xs leading-relaxed ${
                              m.role === 'user'
                                ? 'ax-accent-btn font-semibold rounded-br-sm border'
                                : m.isError
                                ? 'bg-rose-500/15 border border-rose-500/35 ax-status-rose rounded-bl-sm'
                                : 'axion-surface-l2 ax-text rounded-bl-sm w-fit'
                            }`}
                          >
                            {m.role === 'assistant' ? (
                              m.isError ? (
                                <div className="flex flex-col gap-1">
                                  <span className="text-[10px] font-mono uppercase tracking-wider ax-status-rose font-bold">
                                    Error
                                  </span>
                                  <span className="whitespace-pre-wrap break-words ax-text">
                                    {m.content}
                                  </span>
                                </div>
                              ) : (
                                <div className="markdown-body break-words min-w-0">
                                  <ReactMarkdown
                                    remarkPlugins={[remarkGfm]}
                                    components={MARKDOWN_COMPONENTS}
                                  >
                                    {formatMathAndMarkdown(m.content)}
                                  </ReactMarkdown>
                                </div>
                              )
                            ) : (
                              <span className="whitespace-pre-wrap break-words">{m.content}</span>
                            )}
                          </div>
                        )}

                        {m.diagramData && m.diagramData.steps?.length > 0 && (
                          <DiagramCard diagram={m.diagramData} />
                        )}

                        {m.actionCard && (
                          <div
                            className="max-w-[92%] w-full axion-surface-l2 p-3 flex flex-col gap-1.5"
                            style={{ borderColor: 'var(--border-tint)' }}
                          >
                            <div
                              className="flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider"
                              style={{ color: 'var(--accent-primary)' }}
                            >
                              <AxIcon name="tick" className="w-3.5 h-3.5" />
                              <span>{m.actionCard.title}</span>
                            </div>
                            <ul className="flex flex-col gap-1">
                              {m.actionCard.items.map((item, idx) => (
                                <li
                                  key={idx}
                                  className="text-[11px] ax-text-secondary font-mono flex items-start gap-1.5"
                                >
                                  <span style={{ color: 'var(--accent-primary)' }}>•</span>
                                  <span>{item}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    ))
                  )}

                  {loading && messages[messages.length - 1]?.role !== 'assistant' && (
                    <div className="self-start axion-surface-l2 px-3.5 py-2.5 rounded-2xl rounded-bl-sm flex items-center gap-1.5">
                      <span
                        className="w-1.5 h-1.5 rounded-full animate-bounce"
                        style={{ backgroundColor: 'var(--accent-primary)' }}
                      />
                      <span
                        className="w-1.5 h-1.5 rounded-full animate-bounce [animation-delay:120ms]"
                        style={{ backgroundColor: 'var(--accent-primary)' }}
                      />
                      <span
                        className="w-1.5 h-1.5 rounded-full animate-bounce [animation-delay:240ms]"
                        style={{ backgroundColor: 'var(--accent-primary)' }}
                      />
                    </div>
                  )}
                  <div ref={messagesEndRef} />
                </div>
              )}

              {/* 3. CONFIGURABLE SHORTCUTS TOOLBAR */}
              <div className="px-3.5 py-2 border-t ax-border-subtle ax-header-glass flex flex-col gap-2 shrink-0">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 flex-1">
                    {shortcuts.map(sc => (
                      <button
                        key={sc.id}
                        type="button"
                        onClick={() => handleShortcutClick(sc)}
                        disabled={loading}
                        className="ax-tap px-2.5 py-1 rounded-full ax-well-chip hover:border-[var(--accent-primary)] text-[11px] font-mono ax-text-secondary hover:ax-text whitespace-nowrap flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-40"
                        title={sc.promptTemplate}
                      >
                        <span className="font-bold" style={{ color: 'var(--accent-primary)' }}>
                          {sc.symbol || '+'}
                        </span>
                        <span>{sc.label}</span>
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={handleOpenAddShortcut}
                      className="ax-tap w-7 h-7 rounded-lg ax-well-chip flex items-center justify-center ax-text-secondary hover:ax-text cursor-pointer"
                      title="Add Shortcut"
                    >
                      <AxIcon name="plus" className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        sound.playClick();
                        setIsManagingShortcuts(!isManagingShortcuts);
                        if (isManagingShortcuts) resetShortcutEditor();
                      }}
                      className={`ax-tap w-7 h-7 rounded-lg border flex items-center justify-center cursor-pointer ${
                        isManagingShortcuts
                          ? 'ax-accent-pill'
                          : 'ax-well-chip ax-text-muted hover:ax-text'
                      }`}
                      title="Edit Shortcuts"
                    >
                      <AxIcon name="settings" className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Inline Shortcut Manager Drawer */}
                {isManagingShortcuts && (
                  <div className="axion-surface-l2 p-3 flex flex-col gap-2.5 max-h-56 overflow-y-auto">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-mono uppercase tracking-wider ax-text-secondary font-semibold">
                        Shortcuts
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setIsManagingShortcuts(false);
                          resetShortcutEditor();
                        }}
                        className="ax-text-muted hover:ax-text cursor-pointer"
                      >
                        <AxIcon name="close" className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      {shortcuts.map((sc, idx) => (
                        <div
                          key={sc.id}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl glass-inner-well"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="text-xs font-mono shrink-0"
                              style={{ color: 'var(--accent-primary)' }}
                            >
                              {sc.symbol || '+'}
                            </span>
                            <span className="text-xs ax-text truncate">{sc.label}</span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => handleReorderShortcut(sc.id, 'left')}
                              className="p-1 ax-text-muted hover:ax-text disabled:opacity-30 cursor-pointer"
                            >
                              <AxIcon name="chevron-left" className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === shortcuts.length - 1}
                              onClick={() => handleReorderShortcut(sc.id, 'right')}
                              className="p-1 ax-text-muted hover:ax-text disabled:opacity-30 cursor-pointer"
                            >
                              <AxIcon name="chevron-right" className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleStartEditShortcut(sc)}
                              className="p-1 ax-text-muted hover:ax-status-emerald cursor-pointer"
                            >
                              <AxIcon name="edit" className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteShortcut(sc.id)}
                              className="p-1 ax-text-muted hover:ax-status-rose cursor-pointer"
                            >
                              <AxIcon name="delete" className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>

                    {editingShortcutId && (
                      <form
                        onSubmit={handleSaveShortcutForm}
                        className="flex flex-col gap-2 pt-2 border-t ax-border-subtle"
                      >
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            value={shortcutSymbolInput}
                            onChange={e => setShortcutSymbolInput(e.target.value)}
                            maxLength={3}
                            placeholder="+"
                            className="w-10 ios-glass-input px-2 py-1.5 text-xs text-center font-mono ax-text"
                          />
                          <input
                            type="text"
                            required
                            value={shortcutLabelInput}
                            onChange={e => setShortcutLabelInput(e.target.value)}
                            placeholder="Label (e.g. Focus Advice)"
                            className="flex-1 ios-glass-input px-2.5 py-1.5 text-xs ax-text"
                          />
                        </div>
                        <textarea
                          rows={2}
                          required
                          value={shortcutPromptInput}
                          onChange={e => setShortcutPromptInput(e.target.value)}
                          placeholder="Prompt..."
                          className="ios-glass-input px-2.5 py-1.5 text-xs ax-text resize-none"
                        />
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={resetShortcutEditor}
                            className="px-2.5 py-1 rounded-lg ax-well-chip text-[11px] ax-text-secondary cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={shortcutSaving}
                            className="px-3 py-1 rounded-lg ax-accent-btn font-bold text-[11px] cursor-pointer"
                          >
                            Save
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
              </div>

              {/* 4. PINNED INPUT COMPOSER */}
              <div className="p-3 ax-header-glass border-t ax-border-subtle flex items-center gap-2 shrink-0">
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={input}
                  onChange={e => setInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                  placeholder="Ask Assistant..."
                  className="flex-1 ios-glass-input rounded-full px-4 py-2.5 min-h-[44px] text-xs ax-text resize-none max-h-24"
                />
                <button
                  onClick={() => handleSend()}
                  disabled={loading || !input.trim()}
                  className="ax-pressable ax-accent-btn w-11 h-11 min-w-[44px] min-h-[44px] rounded-full font-bold text-xs flex items-center justify-center disabled:opacity-40 cursor-pointer shrink-0 border"
                  title="Send"
                  aria-label="Send"
                >
                  <AxIcon name="send" className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
