import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useModalViewportGuard } from '../hooks/useViewportProfile';
import {
  PlanItem,
  LogItem,
  getLocalDateString,
  ChatShortcut
} from '../types';
import ReactMarkdown from 'react-markdown';
import { auth, onAuthStateChanged } from '../firebase';
import {
  getDailyPlan,
  getRecentStudyLogs
} from '../services/dbService';
import {
  getDailyChatMessages,
  saveDailyChatMessage,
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
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
  isError?: boolean;
  actionCard?: {
    title: string;
    items: string[];
  };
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

/**
 * Formats LaTeX/math notation ($...$, $$...$$, \frac, Greek symbols, superscripts)
 * into clean typographic math so formulas never display raw backslashes or delimiters.
 */
function formatMathAndMarkdown(raw: string): string {
  if (!raw) return '';

  const replaceLatexTokens = (expr: string): string => {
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
  };

  // Block math $$...$$
  let formatted = raw.replace(/\$\$([\s\S]*?)\$\$/g, (_, mathBlock) => {
    const cleaned = replaceLatexTokens(mathBlock.trim());
    return `\n\`${cleaned}\`\n`;
  });

  // Inline math $...$
  formatted = formatted.replace(/\$([^\n$]+?)\$/g, (_, mathInline) => {
    const cleaned = replaceLatexTokens(mathInline.trim());
    return `\`${cleaned}\``;
  });

  return replaceLatexTokens(formatted);
}

export default function Chatbot({
  morningPlan,
  setMorningPlan,
  loggedSessions,
  setLoggedSessions
}: Props) {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedDate] = useState<string>(() => getLocalDateString(0));
  const [messages, setMessages] = useState<Message[]>([DEFAULT_GREETING]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);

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
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, isOpen]);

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

  // Strictly close Assistant drawer on tab switch, screen rotation, viewport resize, or Escape
  useModalViewportGuard(isOpen, () => setIsOpen(false));

  // Hydrate recent logs only if App state is empty when opening drawer
  useEffect(() => {
    if (!isOpen || loggedSessions.length > 0) return;
    let active = true;
    const todayStr = getLocalDateString(0);
    Promise.all([getRecentStudyLogs(7, 150), getDailyPlan(todayStr)])
      .then(([recentPage, dbPlan]) => {
        if (!active) return;
        if (recentPage.logs && recentPage.logs.length > 0) setLoggedSessions(recentPage.logs);
        if (dbPlan && dbPlan.length > 0 && selectedDate === todayStr) setMorningPlan(dbPlan);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isOpen, selectedDate, loggedSessions.length, setLoggedSessions, setMorningPlan]);

  // Load daily chat history and shortcuts
  useEffect(() => {
    let isMounted = true;

    const fetchHistoryForDate = async (dateStr: string) => {
      setHistoryLoading(true);
      try {
        const history = await getDailyChatMessages(dateStr);
        if (!isMounted) return;
        if (history && history.length > 0) {
          setMessages(
            history.map(m => ({
              role: m.sender === 'user' ? 'user' : 'assistant',
              content: m.text,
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

    fetchHistoryForDate(selectedDate);
    fetchShortcutsList();

    const unsubscribe = onAuthStateChanged(auth, user => {
      if (user) {
        fetchHistoryForDate(selectedDate);
        fetchShortcutsList();
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [selectedDate]);

  // Start a new thread for the current date
  const handleNewThread = () => {
    sound.playClick();
    setViewportClearedTimestamp(selectedDate, Date.now());
    setMessages([DEFAULT_GREETING]);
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
    setInput(promptText);
    handleSend(promptText);
  };

  const handleSend = async (overrideMessage?: string) => {
    const userMsg = (overrideMessage !== undefined ? overrideMessage : input).trim();
    if (!userMsg || loading) return;

    sound.playClick();
    setInput('');
    const updatedMessages: Message[] = [...messages, { role: 'user', content: userMsg }];
    setMessages(updatedMessages);
    setLoading(true);

    // Persist user message silently
    saveDailyChatMessage(selectedDate, {
      sender: 'user',
      text: userMsg
    }).catch(() => {});

    try {
      const todayStr = getLocalDateString(0);

      let freshLogs = loggedSessions;
      let freshPlan = morningPlan;

      let contextFilter = selectChatContextFilter(userMsg, messages, freshLogs, todayStr);

      // Only query recent logs when in-memory App state isn't populated yet
      if (contextFilter.mode !== 'minimal' && (!freshLogs || freshLogs.length === 0)) {
        try {
          const quickFetch = Promise.all([getRecentStudyLogs(7, 150), getDailyPlan(todayStr)]);
          const softTimeout = new Promise<null>(resolve => setTimeout(() => resolve(null), 1500));
          const fetched = await Promise.race([quickFetch, softTimeout]);
          if (fetched) {
            const [recentPage, dbPlan] = fetched;
            if (recentPage?.logs && recentPage.logs.length > 0) {
              freshLogs = recentPage.logs;
              setLoggedSessions(recentPage.logs);
              contextFilter = selectChatContextFilter(userMsg, messages, freshLogs, todayStr);
            }
            if (dbPlan && dbPlan.length > 0 && selectedDate === todayStr) {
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
          'You are Axion Assistant, a fast, helpful academic study companion. Reply concisely and clearly. Format math cleanly if needed.';
        userPrompt = multiTurnBuffer ? `Recent Chat:\n${multiTurnBuffer}\n\nUser: ${userMsg}` : userMsg;
      } else {
        const workspaceContext =
          contextFilter.mode === 'overview'
            ? buildWorkspaceOverviewContext(freshLogs, freshPlan, todayStr)
            : buildFilteredSessionContext(freshLogs, freshPlan, todayStr, contextFilter);

        systemInstruction = `You are Axion Assistant, a fast, accurate academic study companion. Active Date: ${todayStr}.
Rules:
- Ground all session counts, dates, MCQs, retention, and progress answers strictly in the scoped workspace data provided.
- Study and Revise sessions advance spaced repetition; Exercise sessions track practice & errors only and never schedule revisions.
- If the user asks to log a session or plan tasks, include a JSON command block wrapped in :::{"operations":[...]}::: where each operation has: {"command":"add_log"|"add_plan"|"schedule_revision","date":"${selectedDate}","subject":"phys"|"chem"|"math"|"bio","chapter":"...","topic":"...","sessionType":"Study"|"Revise"|"Exercise","activeMins":45,"targetMins":45,"mcqCount":20,"retentionScore":8}
- Format formulas cleanly and use concise markdown bullets or tables.`;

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

      const { cleanedText, commands } = extractEmbeddedCommands(rawAiText);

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
        (actionItems.length > 0 ? 'Updated your workspace.' : 'Done.');

      const finalAssistantMsg: Message = {
        role: 'assistant',
        content: assistantReply,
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

      saveDailyChatMessage(selectedDate, {
        sender: 'assistant',
        text: assistantReply,
        operationsExecuted
      }).catch(() => {});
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
              className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[440px] lg:w-[460px] rounded-none sm:rounded-l-[24px] ax-window border-l ax-border-glass"
            >
              {/* 1. PINNED HEADER */}
              <div className="px-4 py-3.5 border-b ax-border-subtle ax-header-glass flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-xl ax-accent-pill border flex items-center justify-center relative">
                    <AxIcon name="chat" className="w-4 h-4" />
                    <span
                      className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full animate-pulse"
                      style={{ backgroundColor: 'var(--accent-primary)' }}
                    />
                  </div>
                  <h3 className="text-sm font-bold tracking-tight ax-text">Assistant</h3>
                </div>

                <div className="flex items-center gap-1.5">
                  {/* New Thread Button (#ax-resync) */}
                  <button
                    onClick={handleNewThread}
                    className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip flex items-center justify-center ax-text cursor-pointer"
                    title="New Thread"
                  >
                    <AxIcon name="resync" className="w-4 h-4" />
                  </button>

                  {/* Close Drawer Button */}
                  <button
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

              {/* 2. INNER-ONLY SCROLLABLE MESSAGES STREAM */}
              <div className="ax-locked-modal-body p-4 flex flex-col gap-3.5">
                {historyLoading ? (
                  <div className="flex items-center justify-center h-full ax-text-muted text-xs font-mono gap-2">
                    <span
                      className="w-2 h-2 rounded-full animate-ping"
                      style={{ backgroundColor: 'var(--accent-primary)' }}
                    />
                    <span>Loading...</span>
                  </div>
                ) : (
                  messages.map((m, i) => (
                    <div
                      key={i}
                      className={`flex flex-col gap-1.5 ${
                        m.role === 'user' ? 'items-end' : 'items-start'
                      }`}
                    >
                      <div
                        className={`max-w-[88%] px-3.5 py-2.5 rounded-2xl text-xs leading-relaxed ${
                          m.role === 'user'
                            ? 'ax-accent-btn font-semibold rounded-br-sm border'
                            : m.isError
                            ? 'bg-rose-500/15 border border-rose-500/35 ax-status-rose rounded-bl-sm'
                            : 'axion-surface-l2 ax-text rounded-bl-sm'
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
                            <div className="markdown-body space-y-2 break-words [&_p]:leading-relaxed [&_ul]:list-disc [&_ul]:pl-4 [&_ol]:list-decimal [&_ol]:pl-4 [&_li]:my-0.5 [&_strong]:font-semibold [&_strong]:text-[var(--accent-primary)] [&_code]:font-mono [&_code]:text-[11px] [&_code]:bg-[var(--surface-well-bg)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:text-[var(--accent-primary)] [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-[var(--border-glass)] [&_th]:bg-[var(--surface-well-bg)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_td]:border [&_td]:border-[var(--border-glass-subtle)] [&_td]:px-2 [&_td]:py-1">
                              <ReactMarkdown>{formatMathAndMarkdown(m.content)}</ReactMarkdown>
                            </div>
                          )
                        ) : (
                          <span className="whitespace-pre-wrap break-words">{m.content}</span>
                        )}
                      </div>

                      {m.actionCard && (
                        <div
                          className="max-w-[88%] w-full axion-surface-l2 p-3 flex flex-col gap-1.5"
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
