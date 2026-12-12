import React, { useState, useEffect } from 'react';
import { UserSettings } from '../types';
import { useSubjects } from '../context/SubjectContext';
import { auth, onAuthStateChanged, syncGoogleAuthWithFirebase } from '../firebase';
import { migrateLocalLogsToFirestore, migrateLocalStorageToFirestore, getStudyLogs, saveUserSettings } from '../services/dbService';
import {
  saveOAuthTokens,
  clearOAuthTokens,
  generateOAuthState,
  GOOGLE_IDENTITY_SCOPES,
  hasGrantedCalendarScope,
  requestIncrementalCalendarAccess,
  getGoogleClientId
} from '../lib/auth';
import { AxIcon } from './AxionIcons';

declare var google: any;

interface AccountViewProps {
  userSettings: UserSettings;
  setUserSettings: React.Dispatch<React.SetStateAction<UserSettings>>;
}

export default function AccountView({ userSettings, setUserSettings }: AccountViewProps) {
  const { subjects, getSubjectConfig } = useSubjects();
  const [hasToken, setHasToken] = useState(false);
  const [calendarConnected, setCalendarConnected] = useState(() => hasGrantedCalendarScope());
  const [userProfile, setUserProfile] = useState<{ name: string; picture: string; email: string } | null>(null);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  const fetchUserProfile = async (token: string) => {
    try {
      const res = await fetch('https://www.googleapis.com/oauth2/v1/userinfo?alt=json', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setUserProfile(data);
        localStorage.setItem('gcal_profile', JSON.stringify(data));
        window.dispatchEvent(new CustomEvent('axion-profile-updated', { detail: data }));
      }
    } catch (err) {
      console.error("Failed to fetch profile", err);
    }
  };

  useEffect(() => {
    const token = localStorage.getItem('gcal_token');
    const expires = localStorage.getItem('gcal_token_expires');
    setCalendarConnected(hasGrantedCalendarScope());

    if (token && expires && Number(expires) > Date.now()) {
      setHasToken(true);
      const profile = localStorage.getItem('gcal_profile');
      if (profile) {
        try {
          setUserProfile(JSON.parse(profile));
        } catch (e) {}
      } else {
        fetchUserProfile(token);
      }
    } else if (auth.currentUser) {
      setHasToken(true);
      const profile = localStorage.getItem('gcal_profile');
      if (profile) {
        try {
          setUserProfile(JSON.parse(profile));
        } catch (e) {}
      } else {
        setUserProfile({
          name: auth.currentUser.displayName || 'Connected',
          picture: auth.currentUser.photoURL || '',
          email: auth.currentUser.email || ''
        });
      }
    } else {
      clearOAuthTokens();
      setHasToken(false);
    }

    const unsub = onAuthStateChanged(auth, (user) => {
      if (user) {
        setHasToken(true);
        const savedProfile = localStorage.getItem('gcal_profile');
        if (savedProfile) {
          try {
            setUserProfile(JSON.parse(savedProfile));
            return;
          } catch (e) {}
        }
        setUserProfile({
          name: user.displayName || 'Connected',
          picture: user.photoURL || '',
          email: user.email || ''
        });
      }
    });
    return () => unsub();
  }, []);

  const handleConnect = () => {
    try {
      const clientId = getGoogleClientId();
      if (!clientId) return;
      if (typeof google === 'undefined' || !google.accounts?.oauth2) return;

      const expectedState = generateOAuthState();

      const client = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: GOOGLE_IDENTITY_SCOPES,
        include_granted_scopes: true,
        state: expectedState,
        prompt: 'consent',
        callback: async (response: any) => {
          if (response.error) {
            console.error("[Google OAuth] Authorization failed:", response);
            return;
          }
          if (response.state !== expectedState) {
            console.error("[Google OAuth] Rejected OAuth response due to state mismatch.");
            return;
          }
          saveOAuthTokens(response.access_token, response.expires_in || 3600, response.scope);
          setHasToken(true);
          setCalendarConnected(hasGrantedCalendarScope());
          fetchUserProfile(response.access_token);

          try {
            const firebaseUser = await syncGoogleAuthWithFirebase(null, response.access_token);
            if (firebaseUser) {
              await migrateLocalLogsToFirestore(firebaseUser.uid);
              await migrateLocalStorageToFirestore(firebaseUser.uid);
            }
          } catch (fbErr: any) {
            console.error("Auth sync failed:", fbErr);
          }
        },
        error_callback: (nonOAuthErr: any) => {
          if (nonOAuthErr?.type !== 'popup_closed') {
            console.warn("[Google OAuth] Authorization client notice:", nonOAuthErr?.type || nonOAuthErr?.message || nonOAuthErr);
          }
        }
      });
      client.requestAccessToken();
    } catch (err: any) {
      console.error("Error setting up Google Auth:", err);
    }
  };

  const handleGrantCalendarAccess = async () => {
    const token = await requestIncrementalCalendarAccess();
    if (token) {
      setCalendarConnected(true);
    }
  };

  const handleDisconnect = async () => {
    clearOAuthTokens();
    localStorage.removeItem('gcal_profile');
    window.dispatchEvent(new CustomEvent('axion-profile-updated', { detail: null }));
    setHasToken(false);
    setCalendarConnected(false);
    setUserProfile(null);
    try {
      await auth.signOut();
    } catch (err: any) {
      console.error("Signout error:", err);
    }
  };

  const handleManualSaveProfile = async () => {
    setIsSavingProfile(true);
    try {
      await saveUserSettings(userSettings);
    } catch (err) {
      console.warn("Saved locally:", err);
    } finally {
      setIsSavingProfile(false);
    }
  };

  const exportData = async () => {
    let logsList = [];
    try {
      logsList = await getStudyLogs(500);
    } catch (err) {
      console.warn("Error fetching logs for export:", err);
    }

    const data: Record<string, any> = {
      userSettings,
      cloudLogs: logsList
    };
    const excludedExportKeys = new Set([
      'axion_gemini_api_key',
      'gemini_api_key',
      'gcal_token',
      'gcal_token_expires'
    ]);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        !excludedExportKeys.has(key) &&
        (key.startsWith('pcbm_') || key.startsWith('axion_'))
      ) {
        try {
          data[key] = JSON.parse(localStorage.getItem(key) || '');
        } catch (e) {
          data[key] = localStorage.getItem(key);
        }
      }
    }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `axion-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const allKnownSubjects = Array.from(new Set(subjects.map(s => s.id)));
  const displayName = userSettings.name?.trim() || userProfile?.name || 'Profile';
  const displaySubtitle = [userSettings.className?.trim(), hasToken ? userProfile?.email : '']
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="flex flex-col gap-6 w-full max-w-5xl mx-auto ax-text">
      {/* Profile Card */}
      <div className="axion-surface-l2 p-6 flex flex-col gap-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b ax-border-subtle pb-5">
          <div className="flex items-center gap-4 min-w-0">
            <div className="w-14 h-14 rounded-2xl border ax-border-glass ax-well-chip overflow-hidden flex items-center justify-center shrink-0 text-xl font-bold ax-status-emerald">
              {userProfile?.picture ? (
                <img
                  src={userProfile.picture}
                  alt="Profile"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                userSettings.name ? userSettings.name.charAt(0).toUpperCase() : 'A'
              )}
            </div>
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 className="text-lg font-bold ax-text tracking-tight truncate">
                  {displayName}
                </h2>
                <span
                  className={`px-2.5 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase border shrink-0 ${
                    hasToken
                      ? 'ax-accent-pill'
                      : 'ax-well-chip ax-text-muted'
                  }`}
                >
                  {hasToken ? 'Connected' : 'Local'}
                </span>
              </div>
              {displaySubtitle && (
                <p className="text-xs ax-text-muted truncate mt-0.5">{displaySubtitle}</p>
              )}
            </div>
          </div>

          <button
            onClick={handleManualSaveProfile}
            disabled={isSavingProfile}
            className="ax-pressable ax-accent-btn border px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-2 cursor-pointer self-start sm:self-center"
          >
            <AxIcon name="tick" className="w-5 h-5" />
            <span>{isSavingProfile ? 'Saving...' : 'Save'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="flex flex-col gap-1.5">
            <label className="text-[10px] font-bold ax-text-muted uppercase tracking-wider">
              Name
            </label>
            <input
              type="text"
              value={userSettings.name}
              onChange={e => setUserSettings(prev => ({ ...prev, name: e.target.value }))}
              className="w-full ios-glass-input p-3 text-xs ax-text"
              placeholder="e.g., Rahul Sharma"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-[10px] font-bold ax-text-muted uppercase tracking-wider">
              Track
            </label>
            <input
              type="text"
              value={userSettings.className}
              onChange={e => setUserSettings(prev => ({ ...prev, className: e.target.value }))}
              className="w-full ios-glass-input p-3 text-xs ax-text"
              placeholder="e.g., 11th PCBM"
            />
          </div>
        </div>
      </div>

      {/* Syllabus Card */}
      <div className="axion-surface-l2 p-6 flex flex-col gap-5">
        <div className="border-b ax-border-subtle pb-3.5 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <AxIcon name="pages" className="w-5 h-5 ax-status-sky" />
            <h3 className="text-sm font-bold ax-text tracking-tight">Syllabus</h3>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {allKnownSubjects.map(sub => {
            const conf = getSubjectConfig(sub);
            const currentVal = userSettings.subjectPageTotals?.[sub] || '';
            const currentGoal = userSettings.subjectGoals?.[sub] || '';
            return (
              <div
                key={sub}
                className="glass-inner-well p-4 rounded-2xl flex flex-col gap-3"
              >
                <div className="flex items-center justify-between">
                  <span
                    className="text-xs font-bold uppercase tracking-wider"
                    style={{ color: conf.color }}
                  >
                    {conf.name}
                  </span>
                  <span
                    className="w-2.5 h-2.5 rounded-full"
                    style={{ backgroundColor: conf.color }}
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold ax-text-muted uppercase">
                    Total Pages
                  </label>
                  <div className="relative">
                    <input
                      type="number"
                      min="0"
                      value={currentVal}
                      onChange={e =>
                        setUserSettings(prev => ({
                          ...prev,
                          subjectPageTotals: {
                            ...prev.subjectPageTotals,
                            [sub]: Number(e.target.value)
                          }
                        }))
                      }
                      className="w-full ios-glass-input p-2.5 pr-8 text-xs font-mono ax-text tabular-nums"
                      placeholder="650"
                    />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] ax-text-muted font-mono uppercase">
                      pg
                    </span>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold ax-text-muted uppercase">
                    Target
                  </label>
                  <input
                    type="text"
                    value={currentGoal}
                    onChange={e =>
                      setUserSettings(prev => ({
                        ...prev,
                        subjectGoals: {
                          ...prev.subjectGoals,
                          [sub]: e.target.value
                        }
                      }))
                    }
                    className="w-full ios-glass-input p-2.5 text-xs ax-text"
                    placeholder="Nov"
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Calendar & Backup */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="axion-surface-l2 p-6 flex flex-col justify-between gap-5">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AxIcon name="calendar" className="w-5 h-5 ax-status-emerald" />
                <h3 className="text-sm font-bold ax-text tracking-tight">Calendar</h3>
              </div>
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  hasToken ? 'animate-pulse' : 'opacity-40'
                }`}
                style={{ backgroundColor: hasToken ? 'var(--accent-primary)' : 'var(--ink-muted)' }}
              />
            </div>

            <div className="glass-inner-well p-4 rounded-2xl flex items-center gap-3.5">
              {userProfile?.picture ? (
                <img
                  src={userProfile.picture}
                  alt="Profile"
                  referrerPolicy="no-referrer"
                  className="w-11 h-11 rounded-full border ax-border-glass"
                />
              ) : (
                <div className="w-11 h-11 ax-well-chip flex items-center justify-center rounded-full">
                  <AxIcon name="account" className="w-5 h-5 ax-text" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="font-bold ax-text text-sm truncate">
                  {userProfile ? userProfile.name : 'Not Connected'}
                </div>
                <div className="text-xs ax-text-muted truncate mt-0.5 font-mono">
                  {hasToken ? userProfile?.email : 'Google Account'}
                </div>
              </div>
            </div>
          </div>

          {hasToken ? (
            <div className="flex flex-col gap-2">
              {!calendarConnected && (
                <button
                  onClick={handleGrantCalendarAccess}
                  className="ax-tap ax-accent-btn border w-full text-xs px-5 py-3 rounded-xl cursor-pointer font-bold flex items-center justify-center gap-2"
                >
                  <AxIcon name="calendar" className="w-4 h-4" />
                  <span>Connect Calendar</span>
                </button>
              )}
              <button
                onClick={handleDisconnect}
                className="ax-tap w-full text-xs px-5 py-3 rounded-xl border border-rose-500/40 bg-rose-500/10 ax-status-rose hover:bg-rose-500/20 cursor-pointer font-bold"
              >
                Disconnect
              </button>
            </div>
          ) : (
            <button
              onClick={handleConnect}
              className="ax-tap ax-accent-btn border w-full text-xs px-5 py-3 rounded-xl cursor-pointer font-bold flex items-center justify-center gap-2"
            >
              <AxIcon name="resync" className="w-5 h-5" />
              <span>Sign In with Google</span>
            </button>
          )}
        </div>

        <div className="axion-surface-l2 p-6 flex flex-col justify-between gap-5">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AxIcon name="export" className="w-5 h-5 ax-status-sky" />
                <h3 className="text-sm font-bold ax-text tracking-tight">Backup</h3>
              </div>
              <span className="ax-accent-pill border text-[10px] font-mono px-2 py-0.5 rounded">
                Active
              </span>
            </div>

            <div className="glass-inner-well p-4 rounded-2xl flex items-center justify-between text-xs">
              <span className="ax-text-muted">Account Backup</span>
              <span className="font-mono ax-status-emerald font-semibold">Ready</span>
            </div>
          </div>

          <button
            onClick={exportData}
            className="ax-tap ax-well-chip w-full text-xs px-5 py-3 rounded-xl hover:opacity-90 cursor-pointer flex items-center justify-center gap-2 font-bold ax-text"
          >
            <AxIcon name="export" className="w-5 h-5 ax-status-emerald" />
            <span>Export Data</span>
          </button>
        </div>
      </div>
    </div>
  );
}
