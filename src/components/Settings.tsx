import React, { useState, useRef, useEffect, useMemo } from 'react';
import { UserSettings, getLocalDateString } from '../types';
import { useSubjects } from '../context/SubjectContext';
import { audioManager, AudioVerificationReport } from '../lib/audio';
import { sound } from '../utils/sound';
import { AxIcon } from './AxionIcons';
import { auth, onAuthStateChanged } from '../firebase';
import {
  getSessionGeminiKey,
  loadGeminiKeyFromFirestore,
  saveGeminiKeyToFirestore,
  clearGeminiKeyInFirestore
} from '../lib/gemini';
import {
  IntervalSettings,
  loadRevisionPolicy,
  fetchRevisionPolicyFromFirestore,
  saveRevisionPolicy,
  resetRevisionPolicy,
  suggestPolicyWithGemini,
  getDaysUntilExam,
  applyWallpaperToEnvironment,
  syncSubjectsToFirestore
} from '../services/settingsService';
import {
  MIN_POLICY_STAGES,
  MAX_POLICY_STAGES,
  validateStagesDraft
} from '../lib/revision/policy';
import {
  WallpaperPalette,
  loadStoredWallpaperPalette,
  loadLocalWallpaperSync,
  loadLocalWallpaperAsync
} from '../utils/wallpaperPalette';
import {
  deleteAllDailyChatThreads,
  setChatHistoryEnabledLocally
} from '../services/chatService';

interface Props {
  userSettings: UserSettings;
  setUserSettings: React.Dispatch<React.SetStateAction<UserSettings>>;
  surfaceMode: 'dark' | 'light';
  setSurfaceMode: (val: 'dark' | 'light') => void;
  glassBlur: number;
  setGlassBlur: (val: number) => void;
  panelOpacity: number;
  setPanelOpacity: (val: number) => void;
  bgBrightness: number;
  setBgBrightness: (val: number) => void;
  bgGlowEnabled: boolean;
  setBgGlowEnabled: (val: boolean) => void;
}

const WALLPAPER_PRESETS = [
  {
    id: 'obsidian-emerald',
    name: 'Emerald Mesh',
    url: 'radial-gradient(circle at 20% 20%, rgba(16, 185, 129, 0.34) 0%, rgba(14, 116, 144, 0.24) 38%, #060a12 88%)',
    color: '#10b981',
    previewBg: 'linear-gradient(135deg, #065f46 0%, #0e7490 50%, #060a12 100%)'
  },
  {
    id: 'cobalt-horizon',
    name: 'Cobalt Horizon',
    url: 'radial-gradient(circle at 80% 15%, rgba(56, 189, 248, 0.34) 0%, rgba(37, 99, 235, 0.24) 42%, #060a12 88%)',
    color: '#38bdf8',
    previewBg: 'linear-gradient(135deg, #0284c7 0%, #1d4ed8 52%, #060a12 100%)'
  },
  {
    id: 'amethyst-void',
    name: 'Amethyst Dusk',
    url: 'radial-gradient(circle at 50% 18%, rgba(168, 85, 247, 0.32) 0%, rgba(236, 72, 153, 0.20) 45%, #090d1a 90%)',
    color: '#a855f7',
    previewBg: 'linear-gradient(135deg, #7e22ce 0%, #be185d 52%, #090d1a 100%)'
  },
  {
    id: 'amber-dusk',
    name: 'Solar Amber',
    url: 'radial-gradient(circle at 25% 75%, rgba(245, 158, 11, 0.30) 0%, rgba(234, 88, 12, 0.22) 45%, #0b0f19 90%)',
    color: '#f59e0b',
    previewBg: 'linear-gradient(135deg, #d97706 0%, #c2410c 52%, #0b0f19 100%)'
  },
  {
    id: 'alpine-mist',
    name: 'Alpine Mist',
    url: 'linear-gradient(135deg, #bae6fd 0%, #a7f3d0 48%, #ddd6fe 100%)',
    color: '#0284c7',
    previewBg: 'linear-gradient(135deg, #bae6fd 0%, #a7f3d0 50%, #ddd6fe 100%)'
  }
];

export default function Settings({
  userSettings,
  setUserSettings,
  surfaceMode,
  setSurfaceMode,
  glassBlur,
  setGlassBlur,
  panelOpacity,
  setPanelOpacity,
  bgBrightness,
  setBgBrightness,
  bgGlowEnabled,
  setBgGlowEnabled
}: Props) {
  const { subjects, updateSubjectPreferences } = useSubjects();
  const todayStr = useMemo(() => getLocalDateString(0), []);

  const updateSubject = async (id: string, name: string, color: string) => {
    const updated = subjects.map(s => (s.id === id ? { ...s, name, color } : s));
    await updateSubjectPreferences(updated);
    await syncSubjectsToFirestore(updated);
  };

  const addSubject = async (name: string, color: string) => {
    const baseId = name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || `sub${Date.now()}`;
    let id = baseId;
    if (subjects.some(s => s.id === id)) {
      id = `${baseId.slice(0, 5)}${String(Date.now()).slice(-3)}`;
    }
    const updated = [
      ...subjects,
      {
        id,
        name,
        color,
        bg: 'bg-emerald-500/20',
        text: 'text-emerald-400',
        border: 'border-emerald-500/30'
      }
    ];
    await updateSubjectPreferences(updated);
    setUserSettings(prev => ({ ...prev, activeSubjects: updated.map(s => s.id) }));
    await syncSubjectsToFirestore(updated);
  };

  const deleteSubject = async (id: string) => {
    if (subjects.length <= 1) return;
    const updated = subjects.filter(s => s.id !== id);
    await updateSubjectPreferences(updated);
    setUserSettings(prev => ({ ...prev, activeSubjects: updated.map(s => s.id) }));
    await syncSubjectsToFirestore(updated);
  };

  const [confirmClearChats, setConfirmClearChats] = useState(false);
  const [clearingChatsBusy, setClearingChatsBusy] = useState(false);
  const [chatHistoryFeedback, setChatHistoryFeedback] = useState<string | null>(null);

  // Wallpaper & Extracted Palette State
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() => {
    const saved = loadLocalWallpaperSync();
    if (!saved) {
      const marker = localStorage.getItem('axion_custom_wallpaper');
      if (marker === '__idb__') return 'custom';
      return 'obsidian-emerald';
    }
    const match = WALLPAPER_PRESETS.find(p => p.url === saved);
    if (match) return match.id;
    return 'custom';
  });
  const [customWallpaperPreview, setCustomWallpaperPreview] = useState<string | null>(() => {
    const saved = loadLocalWallpaperSync();
    const unwrapped = saved.startsWith('url(')
      ? saved.replace(/^url\(["']?/, '').replace(/["']?\)$/, '')
      : saved;
    if (/^(data:image|https?:\/\/|\/)/i.test(unwrapped)) return unwrapped;
    return null;
  });
  const [wallpaperUrlInput, setWallpaperUrlInput] = useState<string>('');
  const [activePalette, setActivePalette] = useState<WallpaperPalette>(() =>
    loadStoredWallpaperPalette()
  );

  useEffect(() => {
    let active = true;
    if (!customWallpaperPreview) {
      loadLocalWallpaperAsync()
        .then(cached => {
          if (!active || !cached) return;
          const unwrapped = cached.startsWith('url(')
            ? cached.replace(/^url\(["']?/, '').replace(/["']?\)$/, '')
            : cached;
          if (/^(data:image|https?:\/\/|\/)/i.test(unwrapped)) {
            setCustomWallpaperPreview(unwrapped);
            setSelectedPresetId('custom');
          }
        })
        .catch(() => {});
    }

    const onPaletteChange = (e: Event) => {
      const detail = (e as CustomEvent<WallpaperPalette>).detail;
      if (detail) setActivePalette(detail);
    };
    window.addEventListener('axion-palette-change', onPaletteChange);
    return () => {
      active = false;
      window.removeEventListener('axion-palette-change', onPaletteChange);
    };
  }, [customWallpaperPreview]);

  // Protected Gemini API Key State (fetched into memory from users/{uid}/secrets/config after Auth; never in localStorage)
  const [isSignedIn, setIsSignedIn] = useState<boolean>(() => Boolean(auth.currentUser));
  const [geminiApiKey, setGeminiApiKey] = useState<string>(() => getSessionGeminiKey());
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [apiKeyStatus, setApiKeyStatus] = useState<{ text: string; isError?: boolean } | null>(null);

  // Exam-Date Dynamic Spaced Repetition Policy State
  const [policy, setPolicy] = useState<IntervalSettings>(() => loadRevisionPolicy());
  const [stageDrafts, setStageDrafts] = useState<string[]>(() =>
    loadRevisionPolicy().stages.map(String)
  );
  const [stageErrors, setStageErrors] = useState<Record<number, string>>({});
  const [stageSaveError, setStageSaveError] = useState<string | null>(null);
  const [stageSaveSuccess, setStageSaveSuccess] = useState(false);
  const [isSuggesting, setIsSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState<string | null>(null);

  // Audio Buffer Verification Badge State
  const [isTestingAudio, setIsTestingAudio] = useState(false);
  const [audioReport, setAudioReport] = useState<AudioVerificationReport | null>(null);

  const stagesDirty = useMemo(
    () =>
      stageDrafts.length !== policy.stages.length ||
      stageDrafts.some((draft, idx) => draft.trim() !== String(policy.stages[idx])),
    [stageDrafts, policy.stages]
  );

  const stagesDirtyRef = useRef(stagesDirty);
  stagesDirtyRef.current = stagesDirty;

  const daysUntilExam = useMemo(
    () => getDaysUntilExam(policy.targetExamDate, todayStr),
    [policy.targetExamDate, todayStr]
  );

  useEffect(() => {
    let active = true;

    const hydrate = async (uid?: string) => {
      const loadedPolicy = await fetchRevisionPolicyFromFirestore();
      if (active && loadedPolicy) {
        setPolicy(loadedPolicy);
        if (!stagesDirtyRef.current) {
          setStageDrafts(loadedPolicy.stages.map(String));
          setStageErrors({});
          setStageSaveError(null);
        }
      }
      if (uid) {
        const key = await loadGeminiKeyFromFirestore(uid);
        if (active) {
          setGeminiApiKey(key);
        }
      }
    };

    hydrate(auth.currentUser?.uid);

    const unsubscribe = onAuthStateChanged(auth, user => {
      if (!active) return;
      setIsSignedIn(Boolean(user));
      if (user) {
        hydrate(user.uid);
      } else {
        setGeminiApiKey('');
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Subject Add Modal State
  const [isAddSubjectOpen, setIsAddSubjectOpen] = useState(false);
  const [newSubjectName, setNewSubjectName] = useState('');
  const [newSubjectColor, setNewSubjectColor] = useState('#10b981');

  const wallpaperInputRef = useRef<HTMLInputElement>(null);

  const handleSaveGeminiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (apiKeyBusy) return;
    sound.playClick();
    setApiKeyBusy(true);
    setApiKeyStatus(null);
    try {
      await saveGeminiKeyToFirestore(geminiApiKey);
      const clean = geminiApiKey.trim();
      setGeminiApiKey(clean);
      setApiKeyStatus({ text: clean ? 'Protected' : 'Cleared' });
      sound.playSuccess();
      setTimeout(() => setApiKeyStatus(null), 2500);
    } catch (err: any) {
      sound.playError();
      setApiKeyStatus({
        text: err?.message || 'Unable to save key.',
        isError: true
      });
    } finally {
      setApiKeyBusy(false);
    }
  };

  const handleClearGeminiKey = async () => {
    if (apiKeyBusy) return;
    sound.playClick();
    setApiKeyBusy(true);
    setApiKeyStatus(null);
    try {
      await clearGeminiKeyInFirestore();
      setGeminiApiKey('');
      setApiKeyStatus({ text: 'Cleared' });
      setTimeout(() => setApiKeyStatus(null), 2000);
    } catch (err: any) {
      sound.playError();
      setApiKeyStatus({
        text: err?.message || 'Unable to clear key.',
        isError: true
      });
    } finally {
      setApiKeyBusy(false);
    }
  };

  // Select Preset Wallpaper & Extract Dynamic Color Palette
  const handleSelectPreset = async (preset: (typeof WALLPAPER_PRESETS)[0]) => {
    sound.playClick();
    setSelectedPresetId(preset.id);
    const palette = await applyWallpaperToEnvironment(preset.url, preset.color);
    setActivePalette(palette);
    setUserSettings(prev => ({
      ...prev,
      customWallpaper: preset.url,
      wallpaperColor: palette.primary
    }));
  };

  // Upload Custom Wallpaper & Extract Dynamic Color Palette via <canvas>
  const handleCustomWallpaperUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'];
    if (!allowedTypes.includes(file.type) || file.size > 4 * 1024 * 1024) {
      e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = async ev => {
      const dataUrl = ev.target?.result;
      if (typeof dataUrl === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(dataUrl)) {
        setCustomWallpaperPreview(dataUrl);
        setSelectedPresetId('custom');
        const palette = await applyWallpaperToEnvironment(dataUrl, activePalette.primary);
        setActivePalette(palette);
        setUserSettings(prev => ({
          ...prev,
          customWallpaper: dataUrl,
          wallpaperColor: palette.primary
        }));
        sound.playSuccess();
      }
    };
    reader.readAsDataURL(file);
  };

  // Apply External Wallpaper URL (Graceful CORS palette fallback)
  const handleApplyWallpaperUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = wallpaperUrlInput.trim();
    if (!/^https:\/\//i.test(trimmed)) return;
    sound.playClick();
    setCustomWallpaperPreview(trimmed);
    setSelectedPresetId('custom');
    const palette = await applyWallpaperToEnvironment(trimmed, activePalette.primary);
    setActivePalette(palette);
    setUserSettings(prev => ({
      ...prev,
      customWallpaper: trimmed,
      wallpaperColor: palette.primary
    }));
    setWallpaperUrlInput('');
    sound.playSuccess();
  };

  const handleSurfaceModeChange = (mode: 'dark' | 'light') => {
    sound.playToggle();
    setSurfaceMode(mode);
    setUserSettings(prev => ({ ...prev, surfaceMode: mode }));
  };

  const handleBlurChange = (val: number) => {
    const clamped = Math.max(0, Math.min(40, val));
    document.documentElement?.style.setProperty('--glass-blur', `${clamped}px`);
    setGlassBlur(clamped);
    setUserSettings(prev => ({ ...prev, glassBlur: clamped }));
  };

  const handlePanelOpacityChange = (val: number) => {
    const clamped = Math.max(0.25, Math.min(0.95, val));
    document.documentElement?.style.setProperty('--panel-alpha', String(clamped));
    setPanelOpacity(clamped);
    setUserSettings(prev => ({ ...prev, panelAlpha: clamped }));
  };

  const handleBgBrightnessChange = (val: number) => {
    const clamped = Math.max(50, Math.min(150, val));
    document.documentElement?.style.setProperty('--bg-brightness', `${clamped}%`);
    setBgBrightness(clamped);
    setUserSettings(prev => ({ ...prev, bgBrightness: clamped }));
  };

  const handleToggleBgGlow = () => {
    sound.playToggle();
    const next = !bgGlowEnabled;
    setBgGlowEnabled(next);
    setUserSettings(prev => ({ ...prev, bgGlowEnabled: next }));
  };

  const syncStageDraftsFromPolicy = (nextPolicy: IntervalSettings) => {
    setStageDrafts(nextPolicy.stages.map(String));
    setStageErrors({});
    setStageSaveError(null);
    setStageSaveSuccess(false);
  };

  // Exam-date & dynamic stage handlers
  const handleExamDateChange = (nextDate: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) return;
    setSuggestError(null);
    setPolicy(saveRevisionPolicy({ targetExamDate: nextDate }));
  };

  const handleStageDraftChange = (index: number, rawVal: string) => {
    setStageDrafts(prev => prev.map((d, idx) => (idx === index ? rawVal : d)));
    setStageErrors(prev => {
      if (!(index in prev)) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });
    setStageSaveError(null);
    setStageSaveSuccess(false);
  };

  const handleAddStage = () => {
    if (stageDrafts.length >= MAX_POLICY_STAGES) return;
    sound.playClick();
    setStageDrafts(prev => [...prev, '']);
    setStageSaveError(null);
    setStageSaveSuccess(false);
  };

  const handleRemoveStage = (index: number) => {
    if (stageDrafts.length <= MIN_POLICY_STAGES) return;
    sound.playClick();
    setStageDrafts(prev => prev.filter((_, idx) => idx !== index));
    setStageErrors({});
    setStageSaveError(null);
    setStageSaveSuccess(false);
  };

  const handleSaveStages = () => {
    const validation = validateStagesDraft(stageDrafts);
    if (!validation.valid) {
      sound.playError();
      setStageErrors(validation.stageErrors);
      setStageSaveError(validation.summaryError);
      setStageSaveSuccess(false);
      return;
    }
    const saved = saveRevisionPolicy({ stages: validation.stages });
    setPolicy(saved);
    setStageDrafts(saved.stages.map(String));
    setStageErrors({});
    setStageSaveError(null);
    setStageSaveSuccess(true);
    sound.playSuccess();
    setTimeout(() => setStageSaveSuccess(false), 2200);
  };

  const handleDiscardStages = () => {
    sound.playClick();
    syncStageDraftsFromPolicy(policy);
  };

  const handlePolicyNumberChange = (
    field:
      | 'masteryRetentionThreshold'
      | 'advanceRetentionThreshold'
      | 'holdRetentionThreshold'
      | 'fragileRetentionThreshold'
      | 'masteryStageSkip'
      | 'weakRetentionDropStages'
      | 'lowRetentionResetStage'
      | 'preExamCompressionDays'
      | 'preExamMaxInterval',
    rawVal: string
  ) => {
    const parsed = Number(rawVal);
    if (!Number.isFinite(parsed)) return;
    setPolicy(saveRevisionPolicy({ [field]: parsed }));
  };

  const handleResetDefaultPolicy = () => {
    sound.playClick();
    setSuggestError(null);
    const reset = resetRevisionPolicy();
    setPolicy(reset);
    syncStageDraftsFromPolicy(reset);
  };

  const handleSuggestWithGemini = async () => {
    if (isSuggesting) return;
    sound.playClick();
    setIsSuggesting(true);
    setSuggestError(null);
    try {
      const suggested = await suggestPolicyWithGemini(policy.targetExamDate);
      setPolicy(suggested);
      syncStageDraftsFromPolicy(suggested);
      sound.playSuccess();
    } catch (err: any) {
      sound.playError();
      setSuggestError(err?.message || 'Unable to generate schedule with Gemini.');
    } finally {
      setIsSuggesting(false);
    }
  };

  const soundVolume =
    typeof userSettings.soundVolume === 'number' && Number.isFinite(userSettings.soundVolume)
      ? Math.max(0, Math.min(1, userSettings.soundVolume))
      : audioManager.volume;

  // Toggle UI Sounds
  const toggleUiSounds = () => {
    const nextVal = userSettings.uiSounds === false ? true : false;
    audioManager.enabled = nextVal;
    localStorage.setItem('axion_ui_sounds', String(nextVal));
    setUserSettings(prev => ({ ...prev, uiSounds: nextVal }));
    if (nextVal) audioManager.playToggle();
  };

  // Live Sound Volume (0% to 100%, default 45%)
  const handleSoundVolumeChange = (percent: number) => {
    const clamped = Math.max(0, Math.min(100, percent)) / 100;
    audioManager.volume = clamped;
    setUserSettings(prev => ({ ...prev, soundVolume: clamped }));
  };

  // Verify all 7 audio files decoded into Web Audio buffers and log any missing path
  const handleTestAllAudio = async () => {
    if (isTestingAudio) return;
    setIsTestingAudio(true);
    try {
      const report = await audioManager.verifyAllAudioFiles();
      setAudioReport(report);
      if (report.missing.length === 0) {
        audioManager.playMilestone(true);
      } else {
        audioManager.playTap(true);
      }
    } finally {
      setIsTestingAudio(false);
    }
  };

  // Toggle Chatbot Conversation History saving
  const toggleChatHistory = () => {
    const nextVal = userSettings.chatHistoryEnabled === false ? true : false;
    setChatHistoryEnabledLocally(nextVal);
    setUserSettings(prev => ({ ...prev, chatHistoryEnabled: nextVal }));
    audioManager.playToggle();
  };

  // Clear all stored Chatbot History (with inline two-step confirmation)
  const handleClearAllChatHistory = async () => {
    if (clearingChatsBusy) return;
    if (!confirmClearChats) {
      sound.playClick();
      setConfirmClearChats(true);
      return;
    }
    setClearingChatsBusy(true);
    setChatHistoryFeedback(null);
    try {
      await deleteAllDailyChatThreads();
      setConfirmClearChats(false);
      setChatHistoryFeedback('Cleared');
      window.dispatchEvent(new CustomEvent('axion-chat-history-cleared'));
      sound.playSuccess();
    } catch {
      sound.playError();
      setChatHistoryFeedback('Failed');
    } finally {
      setClearingChatsBusy(false);
    }
  };

  // Add Custom Subject
  const handleCreateSubject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSubjectName.trim()) return;
    await addSubject(newSubjectName.trim(), newSubjectColor);
    setNewSubjectName('');
    setIsAddSubjectOpen(false);
    sound.playSuccess();
  };

  return (
    <div className="w-full flex flex-col gap-6 select-none">
      {/* 1. APPEARANCE, SURFACE MODE & WALLPAPER ENGINE */}
      <section className="axion-surface-l1 p-5 sm:p-6 md:p-7 flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b ax-border-subtle pb-4">
          <div className="flex items-center gap-2.5">
            <AxIcon name="settings" className="w-5 h-5 ax-text" />
            <h2 className="text-lg font-bold tracking-tight ax-text">Appearance</h2>
          </div>

          {/* Surface Mode Segmented Control: Dark Glass vs Light Frosted Glass */}
          <div
            className="relative grid grid-cols-2 gap-1 p-1 rounded-xl ax-pill-track border min-w-[236px]"
            role="group"
            aria-label="Surface Mode"
          >
            <div
              aria-hidden="true"
              className="ax-glider-pill absolute top-1 bottom-1 left-1 w-[calc((100%-12px)/2)] rounded-lg ax-accent-pill border pointer-events-none"
              style={{
                transform: `translateX(${surfaceMode === 'light' ? 'calc(100% + 4px)' : '0px'})`
              }}
            />
            <button
              type="button"
              onClick={() => handleSurfaceModeChange('dark')}
              className={`relative z-10 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer text-center min-h-[36px] ${
                surfaceMode === 'dark' ? 'ax-text' : 'ax-text-muted'
              }`}
            >
              Dark Glass
            </button>
            <button
              type="button"
              onClick={() => handleSurfaceModeChange('light')}
              className={`relative z-10 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer text-center min-h-[36px] ${
                surfaceMode === 'light' ? 'ax-text' : 'ax-text-muted'
              }`}
            >
              Light Frosted
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 7 Cols: Wallpaper Selector, Custom Upload, URL Input & Extracted Palette */}
          <div className="lg:col-span-7 flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-mono uppercase tracking-wider ax-text-muted">
                Wallpaper
              </span>
              <div className="flex items-center gap-2 text-[11px] font-mono ax-text-muted">
                <span>Palette</span>
                <span
                  className="w-3.5 h-3.5 rounded-full border ax-border-glass"
                  style={{ backgroundColor: activePalette.primary }}
                  title={`Primary ${activePalette.primary}`}
                />
                <span
                  className="w-3.5 h-3.5 rounded-full border ax-border-glass"
                  style={{ backgroundColor: activePalette.secondary }}
                  title={`Secondary ${activePalette.secondary}`}
                />
                <span
                  className="w-3.5 h-3.5 rounded-full border ax-border-glass"
                  style={{ backgroundColor: activePalette.accent }}
                  title={`Accent ${activePalette.accent}`}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {WALLPAPER_PRESETS.map(preset => {
                const isSelected = selectedPresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleSelectPreset(preset)}
                    className="group relative h-24 rounded-2xl overflow-hidden cursor-pointer border-2"
                    style={{
                      borderColor: isSelected ? 'var(--accent-primary)' : 'var(--border-glass)'
                    }}
                  >
                    <div
                      className="w-full h-full transition-transform duration-150 group-hover:scale-105"
                      style={{ background: preset.previewBg }}
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent flex items-end p-2.5 justify-between">
                      <span className="text-[11px] font-semibold text-white truncate">
                        {preset.name}
                      </span>
                      {isSelected && (
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0 border border-white/60"
                          style={{ backgroundColor: 'var(--accent-primary)' }}
                        />
                      )}
                    </div>
                  </button>
                );
              })}

              {/* Custom Upload Tile */}
              <input
                ref={wallpaperInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={handleCustomWallpaperUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => wallpaperInputRef.current?.click()}
                className="group relative h-24 rounded-2xl overflow-hidden cursor-pointer border-2 border-dashed flex flex-col items-center justify-center gap-1.5"
                style={{
                  borderColor:
                    selectedPresetId === 'custom' ? 'var(--accent-primary)' : 'var(--border-glass)',
                  backgroundColor:
                    selectedPresetId === 'custom' ? 'var(--accent-soft)' : 'var(--surface-well-bg)'
                }}
              >
                {customWallpaperPreview ? (
                  <>
                    <img
                      src={customWallpaperPreview}
                      alt="Custom Wallpaper"
                      referrerPolicy="no-referrer"
                      className="absolute inset-0 w-full h-full object-cover opacity-80"
                    />
                    <div
                      className="relative z-10 px-2.5 py-0.5 rounded-md text-[10px] font-mono font-bold"
                      style={{
                        backgroundColor: 'var(--accent-primary)',
                        color: 'var(--accent-contrast)'
                      }}
                    >
                      Custom Image
                    </div>
                  </>
                ) : (
                  <>
                    <AxIcon name="plus" className="w-5 h-5 ax-text-muted" />
                    <span className="text-[11px] font-medium ax-text-secondary">Upload Image</span>
                  </>
                )}
              </button>
            </div>

            {/* External Image URL Input (Optional CORS-safe Wallpaper Link) */}
            <form onSubmit={handleApplyWallpaperUrl} className="flex items-center gap-2">
              <input
                type="url"
                value={wallpaperUrlInput}
                onChange={e => setWallpaperUrlInput(e.target.value)}
                placeholder="Paste HTTPS wallpaper image URL..."
                className="flex-1 ios-glass-input px-3.5 py-2 min-h-[44px] text-xs font-mono"
              />
              <button
                type="submit"
                disabled={!wallpaperUrlInput.trim()}
                className="ax-pressable ax-accent-btn min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold border cursor-pointer disabled:opacity-40"
              >
                Apply
              </button>
            </form>
          </div>

          {/* Right 5 Cols: Live Visual Engine Sliders & Glow Toggle */}
          <div className="lg:col-span-5 axion-surface-l2 p-5 flex flex-col gap-5">
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium ax-text-secondary">Glass Blur</span>
                <span className="text-xs font-mono font-bold ax-accent-pill px-2 py-0.5 rounded border tabular-nums">
                  {glassBlur}px
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={40}
                step={1}
                value={glassBlur}
                onChange={e => handleBlurChange(Number(e.target.value))}
                className="w-full axion-slider"
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium ax-text-secondary">Panel Opacity</span>
                <span className="text-xs font-mono font-bold ax-accent-pill px-2 py-0.5 rounded border tabular-nums">
                  {Math.round(panelOpacity * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.25}
                max={0.95}
                step={0.01}
                value={panelOpacity}
                onChange={e => handlePanelOpacityChange(Number(e.target.value))}
                className="w-full axion-slider"
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium ax-text-secondary">Background Brightness</span>
                <span className="text-xs font-mono font-bold ax-accent-pill px-2 py-0.5 rounded border tabular-nums">
                  {bgBrightness}%
                </span>
              </div>
              <input
                type="range"
                min={50}
                max={150}
                step={1}
                value={bgBrightness}
                onChange={e => handleBgBrightnessChange(Number(e.target.value))}
                className="w-full axion-slider"
              />
            </div>

            <div className="pt-2 border-t ax-border-subtle flex items-center justify-between gap-3">
              <span className="text-xs font-medium ax-text-secondary">Background Tint / Glow</span>
              <button
                type="button"
                role="switch"
                aria-checked={bgGlowEnabled}
                onClick={handleToggleBgGlow}
                className={`w-12 h-6 rounded-full p-1 cursor-pointer flex items-center border ax-border-glass ${
                  bgGlowEnabled ? 'justify-end' : 'justify-start'
                }`}
                style={{
                  backgroundColor: bgGlowEnabled ? 'var(--accent-primary)' : 'var(--surface-well-bg)'
                }}
              >
                <span className="w-4 h-4 rounded-full bg-white shadow" />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* 2. EXAM-DATE DYNAMIC SPACED REPETITION INTERVALS */}
      <section className="axion-surface-l1 p-5 sm:p-6 md:p-7 flex flex-col gap-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b ax-border-subtle pb-4">
          <div className="flex items-center gap-2.5 flex-wrap">
            <AxIcon name="revise" className="w-5 h-5" style={{ color: 'var(--accent-primary)' } as any} />
            <h2 className="text-lg font-bold tracking-tight ax-text">Intervals</h2>
            <span className="px-2.5 py-0.5 rounded-lg ax-accent-pill border font-mono text-[11px] font-semibold tabular-nums">
              {stageDrafts.length} {stageDrafts.length === 1 ? 'stage' : 'stages'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Target Exam Date Picker */}
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl axion-surface-l2 border ax-border-glass">
              <label
                htmlFor="ax-target-exam-date"
                className="text-[10px] font-mono uppercase tracking-wider ax-text-muted whitespace-nowrap"
              >
                Target Exam Date
              </label>
              <input
                id="ax-target-exam-date"
                type="date"
                value={policy.targetExamDate}
                min={todayStr}
                max="2035-12-31"
                onChange={e => handleExamDateChange(e.target.value)}
                className="bg-transparent text-xs font-mono font-semibold ax-text outline-none cursor-pointer"
                style={{ colorScheme: surfaceMode }}
              />
              <span className="px-2 py-0.5 rounded-md ax-accent-pill border font-mono text-[10px] font-bold tabular-nums">
                {daysUntilExam > 0 ? `${daysUntilExam}d` : 'Today'}
              </span>
            </div>

            <button
              type="button"
              onClick={handleSuggestWithGemini}
              disabled={isSuggesting}
              className="ax-tap ax-accent-pill min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-semibold border flex items-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <AxIcon
                name="resync"
                className={`w-3.5 h-3.5 ${isSuggesting ? 'animate-spin' : ''}`}
              />
              <span>{isSuggesting ? 'Generating...' : 'Suggest with Gemini'}</span>
            </button>

            <button
              type="button"
              onClick={handleResetDefaultPolicy}
              className="ax-tap min-h-[40px] px-3 py-2 rounded-xl text-xs font-mono ax-well-chip cursor-pointer"
            >
              Reset
            </button>
          </div>
        </div>

        {suggestError && (
          <div className="px-4 py-3 rounded-xl bg-rose-500/15 border border-rose-500/30 ax-status-rose text-xs flex items-center justify-between gap-3">
            <span>{suggestError}</span>
            <button
              type="button"
              onClick={() => setSuggestError(null)}
              className="ax-status-rose cursor-pointer shrink-0"
            >
              <AxIcon name="close" className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {policy.geminiRationale && (
          <div className="axion-surface-l2 p-4 border flex flex-col gap-2" style={{ borderColor: 'var(--border-tint)' }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                className="text-[11px] font-mono uppercase tracking-wider font-semibold"
                style={{ color: 'var(--accent-primary)' }}
              >
                Gemini Schedule Strategy
              </span>
              <span className="text-[11px] font-mono ax-text-muted tabular-nums">
                {policy.stages.length} stages • Day {policy.stages[0]} → Day {policy.stages[policy.stages.length - 1]}
              </span>
            </div>
            <p className="text-xs ax-text-secondary leading-relaxed select-text">
              {policy.geminiRationale}
            </p>
          </div>
        )}

        {/* Dynamic Variable-Length Stage List (supports 1 to MAX_POLICY_STAGES stages; validates only on Save) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-2.5">
          {stageDrafts.map((draftVal, idx) => {
            const isMastery = idx === stageDrafts.length - 1;
            const isFirst = idx === 0;
            const isResetTarget = idx === policy.lowRetentionResetStage;
            const fieldError = stageErrors[idx];
            return (
              <div
                key={`stage-${idx}`}
                className="group p-3 rounded-xl border flex flex-col items-center text-center relative axion-surface-l2"
                style={{
                  borderColor: fieldError
                    ? 'rgba(244, 63, 94, 0.7)'
                    : isMastery || isFirst
                    ? 'var(--border-tint)'
                    : undefined,
                  backgroundColor: isMastery && !fieldError ? 'var(--accent-soft)' : undefined
                }}
              >
                {stageDrafts.length > MIN_POLICY_STAGES && (
                  <button
                    type="button"
                    onClick={() => handleRemoveStage(idx)}
                    className="absolute top-1.5 right-1.5 w-6 h-6 rounded-md ax-text-muted hover:text-rose-500 flex items-center justify-center opacity-70 group-hover:opacity-100 cursor-pointer"
                    title="Remove Stage"
                  >
                    <AxIcon name="close" className="w-3 h-3" />
                  </button>
                )}

                <span
                  className={`text-[10px] font-mono uppercase tracking-wider mb-1 ${
                    fieldError
                      ? 'ax-status-rose'
                      : isResetTarget
                      ? 'ax-status-amber'
                      : isMastery
                      ? ''
                      : 'ax-text-muted'
                  }`}
                  style={isMastery && !fieldError ? { color: 'var(--accent-primary)', fontWeight: 600 } : undefined}
                >
                  Stage {idx + 1}
                </span>

                <div className="flex items-baseline justify-center gap-1">
                  <span className="text-[11px] font-mono ax-text-muted">Day</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={draftVal}
                    placeholder="—"
                    aria-label={`Stage ${idx + 1} interval days`}
                    onChange={e => handleStageDraftChange(idx, e.target.value)}
                    className="w-14 bg-transparent text-center font-mono text-base font-bold outline-none border-b border-transparent focus:border-[var(--accent-primary)] tabular-nums ax-text"
                    style={isMastery && !fieldError ? { color: 'var(--accent-primary)' } : undefined}
                  />
                </div>

                {fieldError ? (
                  <span className="mt-1.5 text-[10px] font-mono ax-status-rose leading-tight">
                    {fieldError}
                  </span>
                ) : (
                  <div
                    className="mt-2 w-full h-1 rounded-full"
                    style={{
                      backgroundColor: isMastery || isFirst ? 'var(--accent-primary)' : 'var(--border-glass)'
                    }}
                  />
                )}
              </div>
            );
          })}

          {stageDrafts.length < MAX_POLICY_STAGES && (
            <button
              type="button"
              onClick={handleAddStage}
              className="ax-tap p-3 rounded-xl border-2 border-dashed ax-border-glass ax-well-chip flex flex-col items-center justify-center gap-1 ax-text-muted cursor-pointer min-h-[84px]"
            >
              <AxIcon name="plus" className="w-4 h-4" />
              <span className="text-[11px] font-mono font-semibold">Add Stage</span>
            </button>
          )}
        </div>

        {(stagesDirty || stageSaveError || stageSaveSuccess) && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl axion-surface-l2 border ax-border-glass">
            <div className="text-xs font-mono">
              {stageSaveError ? (
                <span className="ax-status-rose">{stageSaveError}</span>
              ) : stageSaveSuccess ? (
                <span className="ax-status-emerald">Stages saved.</span>
              ) : (
                <span className="ax-status-amber">
                  Unsaved stage edits ({stageDrafts.length} {stageDrafts.length === 1 ? 'stage' : 'stages'})
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {stagesDirty && (
                <button
                  type="button"
                  onClick={handleDiscardStages}
                  className="ax-tap px-3 py-1.5 rounded-lg text-xs font-mono ax-well-chip cursor-pointer"
                >
                  Discard
                </button>
              )}
              <button
                type="button"
                onClick={handleSaveStages}
                className="ax-tap px-3.5 py-1.5 rounded-lg text-xs font-semibold ax-accent-btn border cursor-pointer"
              >
                Save Stages
              </button>
            </div>
          </div>
        )}

        {/* All Linked Revision Engine Parameters */}
        <div className="flex flex-col gap-3 pt-1">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Mastery Score
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-[11px] font-mono ax-text-muted">≥</span>
                <input
                  type="number"
                  min={7.5}
                  max={10}
                  step={0.1}
                  value={policy.masteryRetentionThreshold}
                  onChange={e => handlePolicyNumberChange('masteryRetentionThreshold', e.target.value)}
                  className="w-12 bg-transparent text-right font-mono text-sm font-bold ax-status-emerald outline-none border-b border-transparent tabular-nums"
                />
              </div>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Advance Score
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-[11px] font-mono ax-text-muted">≥</span>
                <input
                  type="number"
                  min={5}
                  max={9}
                  step={0.1}
                  value={policy.advanceRetentionThreshold}
                  onChange={e => handlePolicyNumberChange('advanceRetentionThreshold', e.target.value)}
                  className="w-12 bg-transparent text-right font-mono text-sm font-bold ax-status-sky outline-none border-b border-transparent tabular-nums"
                />
              </div>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Hold Score
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-[11px] font-mono ax-text-muted">≥</span>
                <input
                  type="number"
                  min={3}
                  max={7.5}
                  step={0.1}
                  value={policy.holdRetentionThreshold}
                  onChange={e => handlePolicyNumberChange('holdRetentionThreshold', e.target.value)}
                  className="w-12 bg-transparent text-right font-mono text-sm font-bold ax-status-amber outline-none border-b border-transparent tabular-nums"
                />
              </div>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Fragile Score
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-[11px] font-mono ax-text-muted">&lt;</span>
                <input
                  type="number"
                  min={1}
                  max={5.5}
                  step={0.1}
                  value={policy.fragileRetentionThreshold}
                  onChange={e => handlePolicyNumberChange('fragileRetentionThreshold', e.target.value)}
                  className="w-12 bg-transparent text-right font-mono text-sm font-bold ax-status-rose outline-none border-b border-transparent tabular-nums"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Mastery Skip
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-[11px] font-mono ax-text-muted">+</span>
                <input
                  type="number"
                  min={1}
                  max={3}
                  step={1}
                  value={policy.masteryStageSkip}
                  onChange={e => handlePolicyNumberChange('masteryStageSkip', e.target.value)}
                  className="w-10 bg-transparent text-right font-mono text-sm font-bold ax-status-emerald outline-none border-b border-transparent tabular-nums"
                />
              </div>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Weak Drop
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-[11px] font-mono ax-text-muted">-</span>
                <input
                  type="number"
                  min={1}
                  max={4}
                  step={1}
                  value={policy.weakRetentionDropStages}
                  onChange={e => handlePolicyNumberChange('weakRetentionDropStages', e.target.value)}
                  className="w-10 bg-transparent text-right font-mono text-sm font-bold ax-status-rose outline-none border-b border-transparent tabular-nums"
                />
              </div>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Reset Stage
              </span>
              <select
                value={policy.lowRetentionResetStage}
                onChange={e => handlePolicyNumberChange('lowRetentionResetStage', e.target.value)}
                className="bg-transparent font-mono text-sm font-bold ax-status-amber outline-none cursor-pointer"
              >
                {policy.stages.map((_, idx) => (
                  <option key={idx} value={idx}>
                    S{idx + 1}
                  </option>
                ))}
              </select>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Final Stretch
              </span>
              <div className="flex items-baseline gap-1">
                <input
                  type="number"
                  min={1}
                  max={365}
                  step={1}
                  value={policy.preExamCompressionDays}
                  onChange={e => handlePolicyNumberChange('preExamCompressionDays', e.target.value)}
                  className="w-12 bg-transparent text-right font-mono text-sm font-bold ax-status-sky outline-none border-b border-transparent tabular-nums"
                />
                <span className="text-[11px] font-mono ax-text-muted">d</span>
              </div>
            </div>

            <div className="axion-surface-l2 p-3.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                Max Gap
              </span>
              <div className="flex items-baseline gap-1">
                <input
                  type="number"
                  min={1}
                  max={90}
                  step={1}
                  value={policy.preExamMaxInterval}
                  onChange={e => handlePolicyNumberChange('preExamMaxInterval', e.target.value)}
                  className="w-12 bg-transparent text-right font-mono text-sm font-bold ax-status-sky outline-none border-b border-transparent tabular-nums"
                />
                <span className="text-[11px] font-mono ax-text-muted">d</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. SUBJECTS & AUDIO ROW */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-8 axion-surface-l1 p-5 sm:p-6 flex flex-col gap-4">
          <div className="flex items-center justify-between border-b ax-border-subtle pb-3.5">
            <div className="flex items-center gap-2.5">
              <AxIcon name="tasks" className="w-5 h-5" style={{ color: 'var(--accent-primary)' } as any} />
              <h2 className="text-base font-bold tracking-tight ax-text">Subjects</h2>
            </div>

            <button
              type="button"
              onClick={() => setIsAddSubjectOpen(!isAddSubjectOpen)}
              className="ax-tap ax-accent-pill min-h-[38px] px-3 py-1.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <AxIcon name="plus" className="w-3.5 h-3.5" />
              <span>Add Subject</span>
            </button>
          </div>

          {isAddSubjectOpen && (
            <form
              onSubmit={handleCreateSubject}
              className="axion-surface-l2 p-3.5 flex flex-wrap items-center gap-3"
            >
              <input
                type="color"
                value={newSubjectColor}
                onChange={e => setNewSubjectColor(e.target.value)}
                className="w-8 h-8 rounded-lg bg-transparent border ax-border-glass cursor-pointer"
              />
              <input
                type="text"
                required
                value={newSubjectName}
                onChange={e => setNewSubjectName(e.target.value)}
                placeholder="Subject name..."
                className="flex-1 ios-glass-input px-3 py-1.5 text-xs"
              />
              <button
                type="submit"
                className="ax-pressable ax-accent-btn px-3.5 py-2 rounded-xl font-bold text-xs cursor-pointer border"
              >
                Save
              </button>
            </form>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {subjects.map(sub => {
              const canDelete = subjects.length > 1;
              return (
                <div
                  key={sub.id}
                  className="axion-surface-l2 p-3.5 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <input
                      type="color"
                      value={sub.color}
                      onChange={e => updateSubject(sub.id, sub.name, e.target.value)}
                      className="w-7 h-7 rounded-md bg-transparent border-0 cursor-pointer shrink-0"
                    />
                    <input
                      type="text"
                      value={sub.name}
                      onChange={e => updateSubject(sub.id, e.target.value, sub.color)}
                      className="bg-transparent text-xs font-semibold ax-text outline-none border-b border-transparent truncate w-full min-h-[36px]"
                    />
                  </div>
                  {canDelete && (
                    <button
                      type="button"
                      onClick={() => deleteSubject(sub.id)}
                      className="ax-pressable min-w-[40px] min-h-[40px] p-2 rounded-lg ax-text-muted hover:text-rose-500 cursor-pointer shrink-0 flex items-center justify-center"
                      title="Delete Subject"
                    >
                      <svg className="ax-icon w-4 h-4">
                        <use href="#ax-delete" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Audio Preferences (4 Cols) */}
        <section className="lg:col-span-4 axion-surface-l1 p-5 sm:p-6 flex flex-col justify-between gap-4">
          <div className="flex items-center gap-2.5 border-b ax-border-subtle pb-3.5">
            <AxIcon name="active" className="w-5 h-5" style={{ color: 'var(--accent-primary)' } as any} />
            <h2 className="text-base font-bold tracking-tight ax-text">Audio</h2>
          </div>

          <div className="flex flex-col gap-3.5">
            {/* Tactile Sounds Toggle */}
            <div className="axion-surface-l2 p-4 flex items-center justify-between gap-3">
              <span className="text-xs font-semibold ax-text">Tactile Sounds</span>
              <button
                type="button"
                role="switch"
                aria-checked={userSettings.uiSounds !== false}
                onClick={toggleUiSounds}
                className={`w-12 h-6 rounded-full p-1 cursor-pointer flex items-center border ax-border-glass ${
                  userSettings.uiSounds !== false ? 'justify-end' : 'justify-start'
                }`}
                style={{
                  backgroundColor:
                    userSettings.uiSounds !== false
                      ? 'var(--accent-primary)'
                      : 'var(--surface-well-bg)'
                }}
              >
                <span className="w-4 h-4 rounded-full bg-white shadow" />
              </button>
            </div>

            {/* Sound Volume Slider (0% to 100%, default 45%) */}
            <div className="axion-surface-l2 p-4 flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium ax-text-secondary">Sound Volume</span>
                <span className="text-xs font-mono font-bold ax-accent-pill px-2 py-0.5 rounded border tabular-nums">
                  {Math.round(soundVolume * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={Math.round(soundVolume * 100)}
                onChange={e => handleSoundVolumeChange(Number(e.target.value))}
                aria-label="Sound Volume"
                className="w-full axion-slider"
              />
            </div>

            {/* Test Sounds & File Load Verification Badge */}
            <div className="axion-surface-l2 p-4 flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-mono uppercase tracking-wider ax-text-muted">
                  Test Sounds
                </span>
                <button
                  type="button"
                  onClick={handleTestAllAudio}
                  disabled={isTestingAudio}
                  className="ax-pressable ax-accent-btn border px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                >
                  {isTestingAudio ? 'Checking...' : 'Test Audio'}
                </button>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => audioManager.playTap(true)}
                  className="ax-pressable ax-well-chip hover:opacity-90 min-h-[40px] px-2.5 py-2 rounded-xl text-xs font-semibold ax-text cursor-pointer"
                >
                  Tap
                </button>
                <button
                  type="button"
                  onClick={() => audioManager.playLogSave(true)}
                  className="ax-pressable ax-well-chip hover:opacity-90 min-h-[40px] px-2.5 py-2 rounded-xl text-xs font-semibold ax-text cursor-pointer"
                >
                  Log Save
                </button>
                <button
                  type="button"
                  onClick={() => audioManager.playMilestone(true)}
                  className="ax-pressable ax-accent-pill border hover:opacity-90 min-h-[40px] px-2.5 py-2 rounded-xl text-xs font-semibold cursor-pointer"
                >
                  Milestone
                </button>
              </div>

              {audioReport && (
                <div
                  className={`mt-1 px-2.5 py-2 rounded-xl border text-[11px] font-mono leading-snug ${
                    audioReport.missing.length === 0
                      ? 'ax-accent-pill'
                      : 'bg-rose-500/15 border-rose-500/35 ax-status-rose'
                  }`}
                >
                  {audioReport.missing.length === 0 ? (
                    <span>
                      Audio OK: {audioReport.loaded.length}/{audioReport.total} files decoded
                    </span>
                  ) : (
                    <div className="flex flex-col gap-1">
                      <span>
                        Missing ({audioReport.missing.length}/{audioReport.total}):
                      </span>
                      {audioReport.missing.map(m => (
                        <span key={m.cue} className="break-all opacity-90">
                          • {m.path} ({m.reason})
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* 4. ASSISTANT CHAT HISTORY & GEMINI API KEY */}
      <section className="axion-surface-l1 p-5 sm:p-6 md:p-7 flex flex-col gap-5">
        <div className="flex items-center justify-between border-b ax-border-subtle pb-4">
          <div className="flex items-center gap-2.5">
            <AxIcon name="chat" className="w-5 h-5 ax-text" />
            <h2 className="text-lg font-bold tracking-tight ax-text">Assistant & Gemini API</h2>
          </div>
          <div className="flex items-center gap-2">
            {!isSignedIn && (
              <span className="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/30 ax-status-amber font-mono text-xs font-semibold">
                Sign In
              </span>
            )}
            {apiKeyStatus && (
              <span
                className={`px-2.5 py-1 rounded-lg border font-mono text-xs font-semibold ${
                  apiKeyStatus.isError
                    ? 'bg-rose-500/15 border-rose-500/30 ax-status-rose'
                    : 'ax-accent-pill'
                }`}
              >
                {apiKeyStatus.text}
              </span>
            )}
          </div>
        </div>

        {/* Chat History Toggle + Clear All */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="axion-surface-l2 p-4 flex items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-semibold ax-text">Chat History</span>
              <span className="text-[11px] ax-text-muted">
                {userSettings.chatHistoryEnabled !== false
                  ? 'Save daily assistant conversations'
                  : 'Off — new chats stay temporary'}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={userSettings.chatHistoryEnabled !== false}
              aria-label="Chat History"
              onClick={toggleChatHistory}
              className={`w-12 h-6 rounded-full p-1 cursor-pointer flex items-center border ax-border-glass shrink-0 ${
                userSettings.chatHistoryEnabled !== false ? 'justify-end' : 'justify-start'
              }`}
              style={{
                backgroundColor:
                  userSettings.chatHistoryEnabled !== false
                    ? 'var(--accent-primary)'
                    : 'var(--surface-well-bg)'
              }}
            >
              <span className="w-4 h-4 rounded-full bg-white shadow" />
            </button>
          </div>

          <div className="axion-surface-l2 p-4 flex items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-semibold ax-text">Stored Chats</span>
              <span className="text-[11px] ax-text-muted">
                {chatHistoryFeedback === 'Cleared'
                  ? 'All saved chats removed'
                  : chatHistoryFeedback === 'Failed'
                  ? 'Could not clear all chats'
                  : 'Delete all saved assistant threads'}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {confirmClearChats && (
                <button
                  type="button"
                  onClick={() => {
                    sound.playClick();
                    setConfirmClearChats(false);
                  }}
                  disabled={clearingChatsBusy}
                  className="ax-pressable ax-well-chip px-3 py-2 min-h-[40px] rounded-xl text-xs font-semibold ax-text-secondary cursor-pointer"
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                onClick={handleClearAllChatHistory}
                disabled={clearingChatsBusy}
                className={`ax-pressable px-3.5 py-2 min-h-[40px] rounded-xl text-xs font-semibold border cursor-pointer disabled:opacity-50 ${
                  confirmClearChats
                    ? 'bg-rose-500/20 border-rose-500/40 ax-status-rose'
                    : 'ax-well-chip ax-border-glass ax-text hover:ax-status-rose'
                }`}
              >
                {clearingChatsBusy
                  ? 'Clearing...'
                  : confirmClearChats
                  ? 'Confirm Delete'
                  : 'Clear Chats'}
              </button>
            </div>
          </div>
        </div>

        <form onSubmit={handleSaveGeminiKey} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          <div className="flex-1 relative">
            <input
              type={showApiKey ? 'text' : 'password'}
              value={geminiApiKey}
              onChange={e => setGeminiApiKey(e.target.value)}
              disabled={!isSignedIn || apiKeyBusy}
              placeholder={isSignedIn ? 'Enter Gemini API key (AIza...)' : 'Sign in under Account first'}
              className="w-full ios-glass-input px-4 py-2.5 pr-20 text-xs font-mono disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => setShowApiKey(!showApiKey)}
              className="absolute right-3 top-1/2 -translate-y-1/2 ax-text-muted text-[11px] font-mono cursor-pointer"
            >
              {showApiKey ? 'Hide' : 'Show'}
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={!isSignedIn || apiKeyBusy}
              className="ax-pressable ax-accent-btn px-5 py-2.5 min-h-[44px] rounded-xl font-bold text-xs cursor-pointer border disabled:opacity-40"
            >
              {apiKeyBusy ? 'Saving...' : 'Save Key'}
            </button>
            {geminiApiKey && (
              <button
                type="button"
                disabled={!isSignedIn || apiKeyBusy}
                onClick={handleClearGeminiKey}
                className="ax-pressable ax-well-chip px-3 py-2.5 min-h-[44px] rounded-xl hover:text-rose-500 text-xs cursor-pointer disabled:opacity-40"
              >
                Clear
              </button>
            )}
          </div>
        </form>
      </section>
    </div>
  );
}
