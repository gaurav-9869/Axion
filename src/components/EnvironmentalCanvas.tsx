import React, { useEffect, useState } from 'react';
import { UserSettings } from '../types';
import {
  loadLocalWallpaperSync,
  loadLocalWallpaperAsync,
  WALLPAPER_MARKER_IDB,
  WALLPAPER_MARKER_LOCAL
} from '../utils/wallpaperPalette';

interface EnvironmentalCanvasProps {
  userSettings?: UserSettings;
  bgGlowEnabled?: boolean;
  dimmed?: boolean;
}

function unwrapWallpaperSource(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed === WALLPAPER_MARKER_IDB || trimmed === WALLPAPER_MARKER_LOCAL) {
    return '';
  }
  if (trimmed.startsWith('url(')) {
    return trimmed.replace(/^url\(["']?/, '').replace(/["']?\)$/, '').trim();
  }
  return trimmed;
}

export default function EnvironmentalCanvas({
  userSettings,
  bgGlowEnabled,
  dimmed = false
}: EnvironmentalCanvasProps) {
  const [wallpaperSrc, setWallpaperSrc] = useState<string>(() =>
    unwrapWallpaperSource(loadLocalWallpaperSync())
  );
  const [localGlow, setLocalGlow] = useState<boolean>(() => {
    try {
      return localStorage.getItem('axion_bg_glow') === 'true';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let active = true;

    const applyNextSource = (rawCandidate: string) => {
      const unwrapped = unwrapWallpaperSource(rawCandidate);
      if (!unwrapped) {
        loadLocalWallpaperAsync()
          .then(cached => {
            if (!active || !cached) return;
            const next = unwrapWallpaperSource(cached);
            setWallpaperSrc(prev => (prev === next ? prev : next));
          })
          .catch(() => {});
        return;
      }
      setWallpaperSrc(prev => (prev === unwrapped ? prev : unwrapped));
    };

    const syncWallpaper = (e?: Event) => {
      const eventDetail =
        e && 'detail' in e && typeof (e as CustomEvent).detail === 'string'
          ? (e as CustomEvent<string>).detail
          : '';
      const candidate =
        eventDetail ||
        loadLocalWallpaperSync() ||
        userSettings?.customWallpaper ||
        '';
      applyNextSource(candidate);

      const glowPref = localStorage.getItem('axion_bg_glow');
      if (glowPref !== null) {
        setLocalGlow(glowPref === 'true');
      }
    };

    syncWallpaper();
    window.addEventListener('axion-wallpaper-change', syncWallpaper);
    window.addEventListener('storage', syncWallpaper);
    return () => {
      active = false;
      window.removeEventListener('axion-wallpaper-change', syncWallpaper);
      window.removeEventListener('storage', syncWallpaper);
    };
  }, [userSettings?.customWallpaper]);

  const showGlow = bgGlowEnabled ?? userSettings?.bgGlowEnabled ?? localGlow;

  const isSafeGradient =
    wallpaperSrc.startsWith('radial-gradient(') ||
    wallpaperSrc.startsWith('linear-gradient(');
  const isSafeImageUrl =
    /^https?:\/\//i.test(wallpaperSrc) ||
    /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(wallpaperSrc) ||
    /^\//.test(wallpaperSrc);
  const isGradient = isSafeGradient;
  const isImage = Boolean(wallpaperSrc) && !isGradient && isSafeImageUrl;

  return (
    <div
      className="fixed inset-0 z-0 pointer-events-none overflow-hidden select-none"
      aria-hidden="true"
    >
      {/* Level 0: Environmental Substrate with Live --bg-brightness Filter */}
      {isImage ? (
        <img
          src={wallpaperSrc}
          alt=""
          referrerPolicy="no-referrer"
          className="fixed inset-0 w-full h-full object-cover scale-[1.02]"
          style={{
            filter: 'brightness(var(--bg-brightness, 100%))'
          }}
        />
      ) : (
        <div
          className="ios-wallpaper-canvas wallpaper-layer"
          style={{
            ...(isGradient ? { backgroundImage: wallpaperSrc } : {}),
            filter: 'brightness(var(--bg-brightness, 100%))'
          }}
        />
      )}

      {/* Optional Background Tint / Soft Radial Glow Overlay */}
      {showGlow && (
        <div
          className="fixed inset-0 pointer-events-none"
          style={{
            background:
              'radial-gradient(circle at 18% 18%, var(--accent-soft, rgba(16, 185, 129, 0.20)) 0%, transparent 55%), radial-gradient(circle at 82% 82%, color-mix(in srgb, var(--accent-secondary, var(--accent-primary, #0ea5e9)) 22%, transparent) 0%, transparent 58%)'
          }}
        />
      )}

      {/* Adaptive Radial Scrim */}
      <div
        className="ios-wallpaper-dimmer wallpaper-scrim"
        style={
          dimmed
            ? {
                background:
                  'radial-gradient(ellipse at center, rgba(6, 10, 18, 0.56) 0%, rgba(4, 8, 16, 0.84) 100%)'
              }
            : undefined
        }
      />
    </div>
  );
}
