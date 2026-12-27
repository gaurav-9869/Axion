import { audioManager } from "./lib/audio";
import { ensureValidToken } from './lib/auth';
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { PlanItem, LogItem, UserSettings, getLocalDateString, getTotalStudyTime, deduplicateLogs } from './types';
import {
  useViewportProfile,
  useModalViewportGuard,
  MODAL_CLOSE_ALL_EVENT
} from './hooks/useViewportProfile';
import Tracker from './components/Tracker';
import Revision from './components/Revision';
import ArchiveView from './components/ArchiveView';
import AccountView from './components/AccountView';
import AnalysisView from './components/AnalysisView';
import SettingsView from './components/SettingsView';
import SundayReviewView from './components/SundayReviewView';
import NavigationDock from './components/NavigationDock';
import EnvironmentalCanvas from './components/EnvironmentalCanvas';
import Chatbot from './components/Chatbot';
import { OfflineIndicator } from './components/OfflineIndicator';
import { AxionIconSprite, AxIcon } from './components/AxionIcons';
import { nanoid } from 'nanoid';
import { generateAdaptiveRecommendations } from './lib/revision/revisionEngine';
import { auth, onAuthStateChanged } from './firebase';
import { 
  getDailyPlan, 
  getDailyPlanRecord,
  saveDailyPlan, 
  getRecentStudyLogs,
  getStudyLogsPage,
  saveStudyLogsBatch,
  getUserSettings, 
  saveUserSettings, 
  migrateLocalStorageToFirestore,
  migrateLocalLogsToFirestore,
  getSubjectPreferences,
  getCachedDailyPlanSync,
  getCachedRecentLogsSync,
  getCachedUserSettingsSync,
  getCachedDismissedRevisionsSync,
  buildPlanRevisionKey,
  cacheRecentLogsLocally
} from './services/dbService';
import { syncDailyMasterBlocksToCalendar } from './services/calendarService';
import { useSubjects } from './context/SubjectContext';
import { loadGeminiKeyFromFirestore, clearInMemoryGeminiKey } from './lib/gemini';
import { fetchRevisionPolicyFromFirestore } from './services/settingsService';
import {
  applyWallpaperPaletteToCSS,
  loadStoredWallpaperPalette,
  extractPaletteFromWallpaper,
  hasCachedPaletteForSource,
  saveWallpaperSourceSignature,
  loadLocalWallpaperSync,
  loadLocalWallpaperAsync,
  saveLocalWallpaperCache
} from './utils/wallpaperPalette';

interface AnimatedCounterProps {
  value: number;
  suffix?: string;
  duration?: number;
}

function AnimatedCounter({ value, suffix = '', duration = 1000 }: AnimatedCounterProps) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (value <= 0) {
      setCount(0);
      return;
    }
    const end = value;
    const totalFrames = 60;
    const stepTime = duration / totalFrames;
    let frame = 0;

    const timer = setInterval(() => {
      frame++;
      const progress = frame / totalFrames;
      const easeVal = progress * (2 - progress);
      const current = Math.round(easeVal * end);
      setCount(current);

      if (frame >= totalFrames) {
        setCount(end);
        clearInterval(timer);
      }
    }, stepTime);

    return () => clearInterval(timer);
  }, [value, duration]);

  return <span>{count}{suffix}</span>;
}

export default function App() {
  const { subjects } = useSubjects();
  const profile = useViewportProfile();
  const isMobile = profile === 'mobile';
  const isLandscape = profile === 'landscape';
  const [currentTab, setCurrentTab] = useState('command');
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [activeDate] = useState(() => getLocalDateString(0));
  const [morningPlan, setMorningPlan] = useState<PlanItem[]>(() =>
    getCachedDailyPlanSync(getLocalDateString(0))
  );
  const [loggedSessions, setLoggedSessions] = useState<LogItem[]>(() =>
    getCachedRecentLogsSync()
  );
  const [userSettings, setUserSettings] = useState<UserSettings>(() => {
    const cached = getCachedUserSettingsSync();
    const localWp = loadLocalWallpaperSync();
    const rawVol = localStorage.getItem('axion_sound_volume');
    const parsedVol = rawVol !== null ? Number(rawVol) : 0.45;
    const defaultVol = Number.isFinite(parsedVol) ? Math.max(0, Math.min(1, parsedVol)) : 0.45;
    return {
      name: cached?.name || '',
      className: cached?.className || '',
      activeSubjects:
        Array.isArray(cached?.activeSubjects) && cached.activeSubjects.length > 0
          ? cached.activeSubjects
          : subjects.map(s => s.id),
      subjectGoals: cached?.subjectGoals || {},
      subjectPageTotals: cached?.subjectPageTotals || {},
      uiSounds:
        cached?.uiSounds !== undefined
          ? cached.uiSounds
          : localStorage.getItem('axion_ui_sounds') !== 'false',
      soundVolume:
        typeof cached?.soundVolume === 'number' && Number.isFinite(cached.soundVolume)
          ? Math.max(0, Math.min(1, cached.soundVolume))
          : defaultVol,
      customWallpaper: localWp || cached?.customWallpaper,
      wallpaperColor: cached?.wallpaperColor,
      surfaceMode: cached?.surfaceMode,
      glassBlur: cached?.glassBlur,
      panelAlpha: cached?.panelAlpha,
      bgBrightness: cached?.bgBrightness,
      bgGlowEnabled: cached?.bgGlowEnabled
    };
  });

  const [isLoaded, setIsLoaded] = useState(false);
  const [isLoadingHistoryChunks, setIsLoadingHistoryChunks] = useState(false);
  const [profileImg, setProfileImg] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);

  const lastSyncedPlanJsonRef = useRef<string>('');
  const lastSyncedSettingsJsonRef = useRef<string>('');
  const pendingPlanSyncTimerRef = useRef<number | null>(null);
  const dismissedRevisionsRef = useRef<Set<string>>(
    new Set(getCachedDismissedRevisionsSync(activeDate))
  );

  // Core Visual Engine States
  const [surfaceMode, setSurfaceMode] = useState<'dark' | 'light'>('dark');
  const [glassBlur, setGlassBlur] = useState(24);
  const [panelOpacity, setPanelOpacity] = useState(0.72);
  const [bgBrightness, setBgBrightness] = useState(100);
  const [bgGlowEnabled, setBgGlowEnabled] = useState(true);

  // Day Summary celebration modal state (defaults strictly to null/closed)
  const [victoryData, setVictoryData] = useState<{
    focusTime: number;
    pagesCovered: number;
    questionsSolved: number;
    quote: string;
  } | null>(null);

  // Strictly close all modals on tab switch
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(MODAL_CLOSE_ALL_EVENT));
    setVictoryData(null);
  }, [currentTab]);

  // Close Day Summary modal on screen rotation, viewport resize, or Escape
  useModalViewportGuard(Boolean(victoryData), () => setVictoryData(null));

  useEffect(() => {
    audioManager.enabled = userSettings.uiSounds !== false;
    if (typeof userSettings.soundVolume === 'number' && Number.isFinite(userSettings.soundVolume)) {
      audioManager.volume = Math.max(0, Math.min(1, userSettings.soundVolume));
    }
  }, [userSettings.uiSounds, userSettings.soundVolume]);

  useLayoutEffect(() => {
    const customUrl = loadLocalWallpaperSync();
    const savedMode = localStorage.getItem('axion_surface_mode') === 'light' ? 'light' : 'dark';
    const savedBlurRaw = localStorage.getItem('ios_glass_blur');
    const savedPanelRaw = localStorage.getItem('ios_panel_opacity');
    const savedBrightnessRaw = localStorage.getItem('axion_bg_brightness');
    const savedGlowRaw = localStorage.getItem('axion_bg_glow');

    const initBlur = savedBlurRaw !== null ? Math.max(0, Math.min(40, Number(savedBlurRaw))) : 24;
    const initAlpha = savedPanelRaw !== null ? Math.max(0.25, Math.min(0.95, Number(savedPanelRaw))) : 0.72;
    const initBrightness =
      savedBrightnessRaw !== null ? Math.max(50, Math.min(150, Number(savedBrightnessRaw))) : 100;
    const initGlow = savedGlowRaw !== null ? savedGlowRaw === 'true' : true;

    setSurfaceMode(savedMode);
    setGlassBlur(initBlur);
    setPanelOpacity(initAlpha);
    setBgBrightness(initBrightness);
    setBgGlowEnabled(initGlow);

    const root = document.documentElement;
    if (!root) return;

    root.dataset.surfaceMode = savedMode;
    root.style.setProperty('--glass-blur', `${initBlur}px`);
    root.style.setProperty('--panel-alpha', String(initAlpha));
    root.style.setProperty('--bg-brightness', `${initBrightness}%`);

    const applyCssWallpaper = (src: string) => {
      if (!src) return;
      root.style.setProperty(
        '--wallpaper-url',
        src.startsWith('url(') ||
          src.startsWith('radial-gradient') ||
          src.startsWith('linear-gradient')
          ? src
          : `url("${src}")`
      );
    };

    const storedPalette = loadStoredWallpaperPalette();
    applyWallpaperPaletteToCSS(storedPalette);

    if (customUrl) {
      applyCssWallpaper(customUrl);
      if (!hasCachedPaletteForSource(customUrl)) {
        extractPaletteFromWallpaper(customUrl, storedPalette.primary)
          .then(palette => {
            applyWallpaperPaletteToCSS(palette);
            saveWallpaperSourceSignature(customUrl);
          })
          .catch(() => {});
      }
    } else {
      root.style.setProperty(
        '--wallpaper-url',
        'radial-gradient(circle at 20% 20%, rgba(16, 185, 129, 0.22) 0%, rgba(14, 116, 144, 0.14) 35%, #060a12 85%)'
      );
      // Resolve any large custom wallpaper stored locally in IndexedDB
      loadLocalWallpaperAsync()
        .then(idbWallpaper => {
          if (!idbWallpaper) return;
          applyCssWallpaper(idbWallpaper);
          if (!hasCachedPaletteForSource(idbWallpaper)) {
            extractPaletteFromWallpaper(idbWallpaper, storedPalette.primary)
              .then(palette => {
                applyWallpaperPaletteToCSS(palette);
                saveWallpaperSourceSignature(idbWallpaper);
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (!root) return;
    root.dataset.surfaceMode = surfaceMode;
    root.style.setProperty('--glass-blur', `${glassBlur}px`);
    root.style.setProperty('--panel-alpha', String(panelOpacity));
    root.style.setProperty('--bg-brightness', `${bgBrightness}%`);

    try {
      localStorage.setItem('axion_surface_mode', surfaceMode);
      localStorage.setItem('ios_glass_blur', String(glassBlur));
      localStorage.setItem('ios_panel_opacity', String(panelOpacity));
      localStorage.setItem('axion_bg_brightness', String(bgBrightness));
      localStorage.setItem('axion_bg_glow', String(bgGlowEnabled));
    } catch {}
  }, [surfaceMode, glassBlur, panelOpacity, bgBrightness, bgGlowEnabled]);

  useEffect(() => {
    const handleLogDeleted = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.logId) {
        setLoggedSessions(prev => prev.filter(l => l.id !== detail.logId));
      }
    };
    window.addEventListener('axion-log-deleted', handleLogDeleted);

    const handleLogCreated = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.log) {
        setLoggedSessions(prev => {
          const existingIdx = prev.findIndex(l => 
            l.id === detail.log.id || (detail.log.planId && l.planId === detail.log.planId)
          );
          if (existingIdx >= 0) {
            return prev.map((l, i) => i === existingIdx ? detail.log : l);
          }
          return [detail.log, ...prev];
        });
      }
    };
    window.addEventListener('axion-log-created', handleLogCreated);

    const handleLogUpdated = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.log) {
        setLoggedSessions(prev => {
          const existingIdx = prev.findIndex(l => 
            l.id === detail.log.id || (detail.log.planId && l.planId === detail.log.planId)
          );
          if (existingIdx >= 0) {
            return prev.map((l, i) => i === existingIdx ? detail.log : l);
          }
          return [detail.log, ...prev];
        });
      }
    };
    window.addEventListener('axion-log-updated', handleLogUpdated);

    const handlePlanCreated = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.plan && detail.date === activeDate) {
        setMorningPlan(prev => {
          const exists = prev.some(p => p.id === detail.plan.id);
          return exists ? prev : [...prev, detail.plan];
        });
      }
    };
    window.addEventListener('axion-plan-created', handlePlanCreated);

    const handlePlanUpdated = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.plan && detail.date === activeDate) {
        setMorningPlan(prev => prev.map(p => p.id === detail.plan.id ? detail.plan : p));
      }
    };
    window.addEventListener('axion-plan-updated', handlePlanUpdated);

    const handlePlanDeleted = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.planId && detail.date === activeDate) {
        setMorningPlan(prev => prev.filter(p => p.id !== detail.planId));
      }
    };
    window.addEventListener('axion-plan-deleted', handlePlanDeleted);

    const handlePlanPersisted = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.date === activeDate && typeof detail.planJson === 'string') {
        lastSyncedPlanJsonRef.current = detail.planJson;
        if (pendingPlanSyncTimerRef.current !== null) {
          window.clearTimeout(pendingPlanSyncTimerRef.current);
          pendingPlanSyncTimerRef.current = null;
        }
      }
    };
    window.addEventListener('axion-plan-persisted', handlePlanPersisted);

    const handleRevisionDismissed = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.date === activeDate && detail.key) {
        dismissedRevisionsRef.current.add(detail.key);
      }
    };
    window.addEventListener('axion-revision-dismissed', handleRevisionDismissed);

    const handleRevisionUndismissed = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && detail.date === activeDate && detail.key) {
        dismissedRevisionsRef.current.delete(detail.key);
      }
    };
    window.addEventListener('axion-revision-undismissed', handleRevisionUndismissed);

    const handleProfileUpdated = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      setProfileImg(detail?.picture || null);
    };
    window.addEventListener('axion-profile-updated', handleProfileUpdated);

    return () => {
      window.removeEventListener('axion-log-deleted', handleLogDeleted);
      window.removeEventListener('axion-log-created', handleLogCreated);
      window.removeEventListener('axion-log-updated', handleLogUpdated);
      window.removeEventListener('axion-plan-created', handlePlanCreated);
      window.removeEventListener('axion-plan-updated', handlePlanUpdated);
      window.removeEventListener('axion-plan-deleted', handlePlanDeleted);
      window.removeEventListener('axion-plan-persisted', handlePlanPersisted);
      window.removeEventListener('axion-revision-dismissed', handleRevisionDismissed);
      window.removeEventListener('axion-revision-undismissed', handleRevisionUndismissed);
      window.removeEventListener('axion-profile-updated', handleProfileUpdated);
    };
  }, [activeDate]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        loadGeminiKeyFromFirestore(user.uid).catch(() => {});
        try {
          const localLogs = localStorage.getItem("axion_local_logs");
          const migrated = localStorage.getItem("migrated_to_firebase");
          if (localLogs && migrated !== "true") {
            await migrateLocalLogsToFirestore(user.uid);
          }

          if (!localStorage.getItem('axion_firebase_migrated')) {
            await migrateLocalStorageToFirestore(user.uid);
            localStorage.setItem('axion_firebase_migrated', 'true');
          }
        } catch (err) {
          console.warn("Auth migration notice:", err);
        }
      } else {
        clearInMemoryGeminiKey();
      }
      setCurrentUser(user || null);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (currentUser === undefined) return;

    let isCancelled = false;
    setIsLoaded(false);
    setIsLoadingHistoryChunks(false);

    const mergeDueRevisionsIntoPlan = (
      basePlan: PlanItem[],
      logsPool: LogItem[],
      dismissedSet: Set<string> = dismissedRevisionsRef.current
    ): PlanItem[] => {
      try {
        const recommendations = generateAdaptiveRecommendations(logsPool, activeDate);
        const dueTodayRecs = recommendations.filter(
          r => r.urgency === 'due_today' || r.targetReviewDate === activeDate
        );

        let added: PlanItem[] | null = null;
        dueTodayRecs.forEach(rec => {
          const revKey = buildPlanRevisionKey(rec.subject, rec.topic);
          if (revKey && dismissedSet.has(revKey)) {
            return;
          }

          const listToCheck = added || basePlan;
          const alreadyInPlan = listToCheck.some(
            p =>
              p.subject === rec.subject &&
              p.topic.toLowerCase() === rec.topic.toLowerCase() &&
              p.sessionType === 'Revise'
          );

          if (!alreadyInPlan) {
            const isAlreadyLoggedToday = logsPool.some(l => {
              const isToday = l.timestamp
                ? getLocalDateString(0, new Date(l.timestamp)) === activeDate
                : l.nextReviewDate === activeDate;
              return (
                isToday &&
                l.sessionType === 'Revise' &&
                l.subject === rec.subject &&
                l.topic.toLowerCase() === rec.topic.toLowerCase()
              );
            });

            if (!added) added = [...basePlan];
            added.push({
              id: `sched-rev-${nanoid(8)}`,
              timestamp: Date.now(),
              subject: rec.subject as any,
              topic: rec.topic,
              chapter: rec.chapter,
              sessionType: 'Revise',
              targetMins: rec.retentionBand === 'Very Weak' || rec.retentionBand === 'Weak' ? 45 : 30,
              status: isAlreadyLoggedToday ? 'completed' : 'pending',
              isScheduledRevision: true
            });
          }
        });

        return added || basePlan;
      } catch (err) {
        console.warn("Error calculating today's scheduled revisions:", err);
        return basePlan;
      }
    };

    async function initializeData() {
      try {
        const savedProfile = localStorage.getItem('gcal_profile');
        if (savedProfile) {
          try {
            const parsedProfile = JSON.parse(savedProfile);
            if (parsedProfile?.picture) setProfileImg(parsedProfile.picture);
          } catch {}
        } else if (currentUser?.photoURL) {
          setProfileImg(currentUser.photoURL);
        }

        // PHASE 1: Load Preferences, Settings, Policy, Today's Tasks, and Last 7 Days in parallel
        const [, settingsRes, , planRes, recentLogsRes] = await Promise.allSettled([
          getSubjectPreferences(),
          getUserSettings(),
          fetchRevisionPolicyFromFirestore(),
          getDailyPlanRecord(activeDate),
          getRecentStudyLogs(7, 150)
        ]);

        if (isCancelled) return;

        const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : null;
        const planRecord =
          planRes.status === 'fulfilled'
            ? planRes.value
            : { plan: [], dismissedRevisions: getCachedDismissedRevisionsSync(activeDate) };
        const basePlan: PlanItem[] = planRecord.plan;
        dismissedRevisionsRef.current = new Set(planRecord.dismissedRevisions);
        const recentPage =
          recentLogsRes.status === 'fulfilled'
            ? recentLogsRes.value
            : { logs: [], lastDoc: null, hasMore: false };

        let accumulatedLogs = deduplicateLogs(recentPage.logs);
        if (accumulatedLogs.length > 0) {
          cacheRecentLogsLocally(accumulatedLogs);
        }

        const initialPlan = mergeDueRevisionsIntoPlan(
          [...basePlan],
          accumulatedLogs,
          dismissedRevisionsRef.current
        );

        if (settings) {
          let resolvedWallpaper =
            loadLocalWallpaperSync() || settings.customWallpaper || '';
          if (!resolvedWallpaper) {
            resolvedWallpaper = await loadLocalWallpaperAsync().catch(() => '');
          }
          if (isCancelled) return;

          const hydratedSettings: UserSettings = {
            name: settings.name || '',
            className: settings.className || '',
            activeSubjects:
              Array.isArray(settings.activeSubjects) && settings.activeSubjects.length > 0
                ? settings.activeSubjects
                : subjects.map(s => s.id),
            subjectGoals: settings.subjectGoals || {},
            subjectPageTotals: settings.subjectPageTotals || {},
            uiSounds:
              settings.uiSounds !== undefined
                ? settings.uiSounds
                : localStorage.getItem('axion_ui_sounds') !== 'false',
            soundVolume:
              typeof settings.soundVolume === 'number' && Number.isFinite(settings.soundVolume)
                ? Math.max(0, Math.min(1, settings.soundVolume))
                : audioManager.volume,
            customWallpaper: resolvedWallpaper || settings.customWallpaper,
            wallpaperColor: settings.wallpaperColor,
            surfaceMode: settings.surfaceMode,
            glassBlur: settings.glassBlur,
            panelAlpha: settings.panelAlpha,
            bgBrightness: settings.bgBrightness,
            bgGlowEnabled: settings.bgGlowEnabled
          };

          lastSyncedSettingsJsonRef.current = JSON.stringify(hydratedSettings);
          setUserSettings(hydratedSettings);

          if (settings.surfaceMode === 'light' || settings.surfaceMode === 'dark') {
            setSurfaceMode(settings.surfaceMode);
          }
          if (typeof settings.glassBlur === 'number') {
            setGlassBlur(Math.max(0, Math.min(40, settings.glassBlur)));
          }
          if (typeof settings.panelAlpha === 'number') {
            setPanelOpacity(Math.max(0.25, Math.min(0.95, settings.panelAlpha)));
          }
          if (typeof settings.bgBrightness === 'number') {
            setBgBrightness(Math.max(50, Math.min(150, settings.bgBrightness)));
          }
          if (typeof settings.bgGlowEnabled === 'boolean') {
            setBgGlowEnabled(settings.bgGlowEnabled);
          }
          if (
            resolvedWallpaper &&
            resolvedWallpaper !== '__local__' &&
            resolvedWallpaper !== '__idb__'
          ) {
            saveLocalWallpaperCache(resolvedWallpaper).catch(() => {});
            if (!hasCachedPaletteForSource(resolvedWallpaper)) {
              extractPaletteFromWallpaper(resolvedWallpaper, settings.wallpaperColor)
                .then(palette => {
                  applyWallpaperPaletteToCSS(palette);
                  saveWallpaperSourceSignature(resolvedWallpaper);
                })
                .catch(() => {});
            }
          }
        }

        lastSyncedPlanJsonRef.current = JSON.stringify(basePlan);
        setMorningPlan(initialPlan);
        if (accumulatedLogs.length > 0 || !recentPage.hasMore) {
          setLoggedSessions(accumulatedLogs);
        }
        setIsLoaded(true);

        // PHASE 2: Stream older historical logs in background chunks (40 per batch)
        if (recentPage.hasMore) {
          setIsLoadingHistoryChunks(true);
          let cursor = recentPage.lastDoc;
          let localOffset = recentPage.nextLocalOffset || 0;
          let hasMore = true;

          while (!isCancelled && hasMore) {
            await new Promise(resolve => setTimeout(resolve, 150));
            if (isCancelled) break;

            const page = await getStudyLogsPage(40, cursor, localOffset);
            if (isCancelled) break;

            if (page.logs.length > 0) {
              accumulatedLogs = deduplicateLogs([...accumulatedLogs, ...page.logs]);
              setLoggedSessions(prev => deduplicateLogs([...prev, ...page.logs]));
              setMorningPlan(prev =>
                mergeDueRevisionsIntoPlan(prev, accumulatedLogs, dismissedRevisionsRef.current)
              );
            } else if (accumulatedLogs.length === 0) {
              setLoggedSessions([]);
            }

            cursor = page.lastDoc;
            localOffset = page.nextLocalOffset || localOffset + page.logs.length;
            hasMore = page.hasMore;
          }

          if (!isCancelled) {
            setIsLoadingHistoryChunks(false);
          }
        }
      } catch (e) {
        console.error("Data load error:", e);
        if (!isCancelled) {
          setIsLoaded(true);
          setIsLoadingHistoryChunks(false);
        }
      }
    }

    initializeData();
    return () => {
      isCancelled = true;
    };
  }, [activeDate, currentUser]);

  useEffect(() => {
    if (!isLoaded) return;

    const planJson = JSON.stringify(morningPlan);
    const settingsJson = JSON.stringify(userSettings);
    const planDirty = planJson !== lastSyncedPlanJsonRef.current;
    const settingsDirty = settingsJson !== lastSyncedSettingsJsonRef.current;

    if (!planDirty && !settingsDirty) return;

    let isCancelled = false;

    const timer = window.setTimeout(async () => {
      pendingPlanSyncTimerRef.current = null;
      const latestPlanJson = JSON.stringify(morningPlan);
      if (latestPlanJson !== lastSyncedPlanJsonRef.current) {
        try {
          await saveDailyPlan(activeDate, morningPlan);
          lastSyncedPlanJsonRef.current = latestPlanJson;
        } catch (err) {
          console.log("saveDailyPlan deferred:", err);
        }
      }

      if (isCancelled) return;

      if (settingsDirty) {
        try {
          await saveUserSettings(userSettings);
          lastSyncedSettingsJsonRef.current = settingsJson;
        } catch (err) {
          console.log("saveUserSettings deferred:", err);
        }
      }
    }, 350);

    pendingPlanSyncTimerRef.current = timer;

    return () => {
      isCancelled = true;
      window.clearTimeout(timer);
      if (pendingPlanSyncTimerRef.current === timer) {
        pendingPlanSyncTimerRef.current = null;
      }
    };
  }, [morningPlan, userSettings, isLoaded, activeDate]);

  const [isSyncing, setIsSyncing] = useState(false);

  const handleCloseDay = async () => {
    setIsSyncing(true);
    try {
      const currentLogged = [...loggedSessions];
      const loggedPlanIds = new Set(currentLogged.map(l => l.planId).filter(Boolean));
      
      const missedLogsToSave: LogItem[] = [];

      morningPlan.forEach((plan) => {
        if (!loggedPlanIds.has(plan.id) && !currentLogged.some(l => l.planId === plan.id && l.isMissed)) {
          const missedLog: LogItem = {
            id: nanoid(),
            timestamp: Date.now(),
            planId: plan.id,
            subject: plan.subject,
            topic: plan.topic,
            sessionType: plan.sessionType,
            activeMins: 0,
            distractionMins: 0,
            recoveryMins: 0,
            notes: '',
            isMissed: true,
            synced: false
          };
          missedLogsToSave.push(missedLog);
        }
      });

      if (missedLogsToSave.length > 0) {
        try {
          await saveStudyLogsBatch(missedLogsToSave);
        } catch (err) {
          console.warn("Deferred batch save:", err);
        }
      }

      const finalLogs = deduplicateLogs([...currentLogged, ...missedLogsToSave]);
      
      const getLogDate = (log: LogItem) => {
        if (log.timestamp) {
          return getLocalDateString(0, new Date(log.timestamp));
        }
        return log.nextReviewDate || getLocalDateString(0);
      };
      
      const todayLogs = finalLogs.filter(l => getLogDate(l) === activeDate);

      let calendarSyncEnabled = true;
      try {
        const token = await ensureValidToken();
        if (!token) {
          calendarSyncEnabled = false;
        }
      } catch {
        calendarSyncEnabled = false;
      }

      if (calendarSyncEnabled) {
        try {
          await syncDailyMasterBlocksToCalendar(todayLogs, activeDate);
          todayLogs.forEach(l => {
            l.synced = true;
          });
          await saveStudyLogsBatch(todayLogs);
        } catch {
          await saveStudyLogsBatch(todayLogs);
        }
      } else {
        await saveStudyLogsBatch(todayLogs);
      }

      setLoggedSessions([...finalLogs]);

      const activeTodayLogs = todayLogs.filter(l => !l.isMissed);
      const missedTodayLogs = todayLogs.filter(l => l.isMissed);
      const focusTime = activeTodayLogs.reduce((acc, l) => acc + getTotalStudyTime(l), 0);
      const pagesCovered = activeTodayLogs.filter(l => l.sessionType === 'Study').reduce((acc, l) => acc + (l.endPage && l.startPage ? Math.max(0, l.endPage - l.startPage) : 0), 0);
      const questionsSolved = activeTodayLogs.reduce((acc, l) => acc + (l.mcqCount || 0) + (l.vsaCount || 0) + (l.saCount || 0) + (l.laCount || 0), 0);
      const missedCount = missedTodayLogs.length;
      
      let quoteFeedback = "Focus is a muscle, and you just gave it a world-class workout.";
      if (focusTime >= 120 || pagesCovered >= 25 || questionsSolved >= 20) {
        quoteFeedback = `Great focus today: ${focusTime} minutes across ${pagesCovered} pages and ${questionsSolved} questions.`;
      } else if (missedCount >= 2) {
        quoteFeedback = `Logged ${missedCount} unfinished tasks. Tomorrow's queue is ready.`;
      } else if (focusTime > 0) {
        quoteFeedback = `Completed ${pagesCovered} pages, ${questionsSolved} questions, and ${focusTime} minutes of focus.`;
      } else {
        quoteFeedback = "Rest day recorded. Ready for tomorrow.";
      }

      setVictoryData({
        focusTime,
        pagesCovered,
        questionsSolved,
        quote: quoteFeedback
      });

      audioManager.playMilestone();
    } catch (err: any) {
      console.error("Error in handleCloseDay:", err);
    } finally {
      setIsSyncing(false);
    }
  };

  const handleOpenNewTask = () => {
    if (currentTab !== 'command') {
      setCurrentTab('command');
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('axion-open-new-task'));
      }, 80);
    } else {
      window.dispatchEvent(new CustomEvent('axion-open-new-task'));
    }
  };

  const revisionDueCount = useMemo(() => {
    return morningPlan.filter(p => p.sessionType === 'Revise' && p.status !== 'completed').length;
  }, [morningPlan]);

  // Strictly 1-2 word headings with zero subtitles
  const renderHeaderMeta = () => {
    switch (currentTab) {
      case 'archive':
        return { title: 'Archive', icon: 'archive' };
      case 'account':
        return { title: 'Account', icon: 'account' };
      case 'analysis':
        return { title: 'Analysis', icon: 'analysis' };
      case 'revision':
        return { title: 'Revision', icon: 'revise' };
      case 'settings':
        return { title: 'Settings', icon: 'settings' };
      case 'weekly':
        return { title: 'Goals', icon: 'goals' };
      default:
        return { title: 'Tracker', icon: 'tasks' };
    }
  };

  const headerMeta = renderHeaderMeta();
  const isInnerScrollTab =
    currentTab === 'command' || currentTab === 'revision' || currentTab === 'archive';

  return (
    <div
      className={`h-[100dvh] max-h-[100dvh] w-full flex overflow-hidden box-border relative ax-text bg-transparent ${
        isMobile ? 'p-0 pb-[56px]' : isLandscape ? 'p-3.5 gap-3.5' : 'p-2 gap-2'
      }`}
    >
      {/* Canonical Axion 2px Vector Sprite */}
      <AxionIconSprite />

      {/* Level 0: Environmental Backdrop, Brightness Filter & Optional Radial Glow */}
      <EnvironmentalCanvas userSettings={userSettings} bgGlowEnabled={bgGlowEnabled} />

      {/* Screen-Size-Aware Navigation Dock (Landscape 220/68px, Portrait/Split 64px rail, Mobile 56px bottom bar) */}
      <NavigationDock
        currentTab={currentTab}
        setTab={setCurrentTab}
        isOpen={isSidebarOpen}
        setIsOpen={setIsSidebarOpen}
        profileImg={profileImg}
        userSettings={userSettings}
        revisionBadgeCount={revisionDueCount}
      />

      {/* Central Main Operational Window (Level 1 Surface, Locked Viewport Height) */}
      <main
        className={`flex-1 min-h-0 min-w-0 axion-surface-l1 flex flex-col overflow-hidden relative z-10 ${
          isMobile ? 'rounded-none border-x-0 border-t-0' : isLandscape ? 'rounded-[24px]' : 'rounded-[20px]'
        }`}
      >
        {/* Pinned Top Operational Header Bar */}
        <header
          className={`sticky top-0 z-20 border-b ax-header-glass flex items-center justify-between shrink-0 gap-3 ${
            isMobile ? 'px-3.5 py-2' : isLandscape ? 'px-7 py-3.5' : 'px-4 py-3'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex items-center gap-2.5 min-w-0">
              {!isMobile && (
                <div className="flex w-8 h-8 rounded-[10px] items-center justify-center border ax-well-chip shrink-0">
                  <AxIcon name={headerMeta.icon} className="w-5 h-5 ax-text" />
                </div>
              )}
              <h1 className="text-[17px] lg:text-[19px] font-bold tracking-tight ax-text truncate">
                {headerMeta.title}
              </h1>
            </div>
          </div>

          {/* Right Header Controls */}
          <div className="flex items-center gap-2 shrink-0">
            {currentTab === 'command' && (
              <button
                onClick={handleCloseDay}
                disabled={isSyncing}
                className="ax-pressable min-h-[44px] min-w-[44px] px-3 py-2 rounded-xl ax-well-chip hover:opacity-90 text-xs font-semibold ax-text flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                title="Close Day"
              >
                <AxIcon
                  name="resync"
                  className={`w-5 h-5 ax-text ${isSyncing ? 'animate-spin' : ''}`}
                />
                {!isMobile && (
                  <span>{isSyncing ? 'Closing...' : 'Close Day'}</span>
                )}
              </button>
            )}

            <button
              onClick={() => {
                audioManager.playNav();
                setCurrentTab('account');
              }}
              className="ax-pressable min-h-[44px] min-w-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-h-[36px] sm:min-w-[36px] rounded-xl ax-well-chip flex items-center justify-center relative cursor-pointer overflow-hidden shrink-0"
              title="Account"
            >
              {profileImg ? (
                <img
                  src={profileImg}
                  alt="Avatar"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                <AxIcon name="account" className="w-4 h-4 ax-text" />
              )}
            </button>
          </div>
        </header>

        {/* Operational Viewport:
            - Tracker / Revision / Archive own inner-only scroll containers with pinned sticky headers/search bars
            - Analysis / Goals / Account / Settings scroll cleanly within the locked main shell */}
        <div
          className={
            isInnerScrollTab
              ? `flex-1 min-h-0 flex flex-col overflow-hidden min-w-0 ${
                  isMobile ? 'px-3 py-2.5' : isLandscape ? 'px-6 py-4' : 'px-4 py-3.5'
                }`
              : `ax-scroll-container flex-1 min-h-0 overflow-y-auto overscroll-y-contain min-w-0 ${
                  isMobile ? 'px-3 py-3 pb-24' : isLandscape ? 'px-7 py-6 pb-24' : 'px-4 py-4 pb-24'
                }`
          }
        >
          <div
            key={currentTab}
            className={
              isInnerScrollTab
                ? 'ax-route-enter flex-1 min-h-0 max-w-7xl w-full mx-auto flex flex-col overflow-hidden'
                : 'ax-route-enter max-w-7xl w-full mx-auto flex flex-col gap-6'
            }
          >
            {currentTab === 'command' && (
              <Tracker
                morningPlan={morningPlan}
                setMorningPlan={setMorningPlan}
                loggedSessions={loggedSessions}
                setLoggedSessions={setLoggedSessions}
                userSettings={userSettings}
                setUserSettings={setUserSettings}
              />
            )}
            {currentTab === 'revision' && (
              <Revision
                logs={loggedSessions}
                setLogs={setLoggedSessions}
                currentPlan={morningPlan}
                setMorningPlan={setMorningPlan}
              />
            )}
            {currentTab === 'archive' && (
              <ArchiveView
                logs={loggedSessions}
                setLogs={setLoggedSessions}
                loadingMoreHistory={isLoadingHistoryChunks}
              />
            )}
            {currentTab === 'analysis' && (
              <AnalysisView
                loggedSessions={loggedSessions}
                userSettings={userSettings}
                setUserSettings={setUserSettings}
              />
            )}
            {currentTab === 'weekly' && (
              <SundayReviewView
                loggedSessions={loggedSessions}
                setLoggedSessions={setLoggedSessions}
              />
            )}
            {currentTab === 'account' && (
              <AccountView
                userSettings={userSettings}
                setUserSettings={setUserSettings}
              />
            )}
            {currentTab === 'settings' && (
              <SettingsView
                userSettings={userSettings}
                setUserSettings={setUserSettings}
                surfaceMode={surfaceMode}
                setSurfaceMode={setSurfaceMode}
                glassBlur={glassBlur}
                setGlassBlur={setGlassBlur}
                panelOpacity={panelOpacity}
                setPanelOpacity={setPanelOpacity}
                bgBrightness={bgBrightness}
                setBgBrightness={setBgBrightness}
                bgGlowEnabled={bgGlowEnabled}
                setBgGlowEnabled={setBgGlowEnabled}
              />
            )}
          </div>
        </div>
      </main>

      {/* Unified Fixed Floating Action Cluster (Clears 56px mobile bottom bar with >=44px tap targets) */}
      <div
        className={`fixed z-[80] flex items-center gap-2.5 pointer-events-auto ${
          isMobile ? 'bottom-[68px] right-3' : 'bottom-5 right-5 gap-3'
        }`}
      >
        <button
          onClick={handleOpenNewTask}
          className={`ax-pressable ax-accent-btn h-12 min-h-[48px] min-w-[48px] rounded-full font-bold text-xs flex items-center justify-center gap-2 shadow-lg cursor-pointer shrink-0 border ${
            isLandscape ? 'w-auto px-5' : 'w-12'
          }`}
          title="New Task"
          aria-label="New Task"
        >
          <AxIcon name="plus" className="w-5 h-5 shrink-0" />
          {isLandscape && <span className="font-bold">New Task</span>}
        </button>

        {/* Fixed Chatbot Assistant Launcher */}
        <Chatbot
          morningPlan={morningPlan}
          setMorningPlan={setMorningPlan}
          loggedSessions={loggedSessions}
          setLoggedSessions={setLoggedSessions}
        />
      </div>

      <OfflineIndicator />

      {/* Full-Viewport Locked Day Summary Overlay / Side Sheet */}
      {victoryData &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ax-locked-modal-backdrop z-[110] flex justify-end items-end sm:items-stretch">
            <div
              className="absolute inset-0"
              onClick={() => {
                audioManager.playModalClose();
                setVictoryData(null);
              }}
            />
            <div
              onClick={e => e.stopPropagation()}
              className="ax-locked-modal-sheet ax-modal-sheet-enter relative z-10 w-full sm:w-[440px] lg:w-[460px] rounded-none sm:rounded-l-[24px] ax-window border-l ax-border-glass ax-text"
            >
              <div className="px-5 py-4 border-b ax-border-subtle ax-header-glass flex items-center justify-between shrink-0">
                <h3 className="text-lg font-bold tracking-tight ax-text">Day Summary</h3>
                <button
                  type="button"
                  onClick={() => {
                    audioManager.playModalClose();
                    setVictoryData(null);
                  }}
                  className="ax-pressable min-w-[44px] min-h-[44px] w-11 h-11 sm:w-9 sm:h-9 sm:min-w-[36px] sm:min-h-[36px] rounded-xl ax-well-chip flex items-center justify-center ax-text cursor-pointer"
                  aria-label="Close"
                >
                  <AxIcon name="close" className="w-4 h-4" />
                </button>
              </div>

              <div className="ax-locked-modal-body px-5 py-6 flex flex-col justify-center gap-6">
                <div className="flex flex-col items-center text-center gap-2">
                  <div className="w-14 h-14 rounded-2xl ax-accent-pill flex items-center justify-center border mb-1">
                    <AxIcon name="tick" className="w-6 h-6" />
                  </div>
                  <h4 className="text-xl font-bold tracking-tight ax-text">Day Complete</h4>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="axion-surface-l2 p-3.5 flex flex-col items-center text-center">
                    <AxIcon name="time" className="w-5 h-5 ax-status-emerald mb-1.5" />
                    <span className="text-[10px] uppercase tracking-wider ax-text-muted font-semibold">
                      Focus
                    </span>
                    <span className="text-lg font-bold font-mono ax-status-emerald mt-1 tabular-nums">
                      <AnimatedCounter value={victoryData.focusTime} suffix="m" />
                    </span>
                  </div>
                  <div className="axion-surface-l2 p-3.5 flex flex-col items-center text-center">
                    <AxIcon name="pages" className="w-5 h-5 ax-status-sky mb-1.5" />
                    <span className="text-[10px] uppercase tracking-wider ax-text-muted font-semibold">
                      Pages
                    </span>
                    <span className="text-lg font-bold font-mono ax-status-sky mt-1 tabular-nums">
                      <AnimatedCounter value={victoryData.pagesCovered} />
                    </span>
                  </div>
                  <div className="axion-surface-l2 p-3.5 flex flex-col items-center text-center">
                    <AxIcon name="mcq" className="w-5 h-5 ax-status-amber mb-1.5" />
                    <span className="text-[10px] uppercase tracking-wider ax-text-muted font-semibold">
                      MCQs
                    </span>
                    <span className="text-lg font-bold font-mono ax-status-amber mt-1 tabular-nums">
                      <AnimatedCounter value={victoryData.questionsSolved} />
                    </span>
                  </div>
                </div>

                <div className="glass-inner-well p-4 text-center italic ax-text-secondary text-xs leading-relaxed">
                  "{victoryData.quote}"
                </div>
              </div>

              <div className="px-5 py-4 border-t ax-border-subtle ax-header-glass shrink-0">
                <button
                  onClick={() => {
                    audioManager.playModalClose();
                    setVictoryData(null);
                  }}
                  className="ax-pressable ax-accent-btn w-full min-h-[44px] py-3 font-bold rounded-xl text-xs cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
