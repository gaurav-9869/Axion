import { useState, useEffect, useRef } from 'react';

/**
 * Exact three screen profiles for Axion responsive layout:
 * - 'mobile': Smartphone (9:19.5 / 9:20, < 500px width, e.g. 360px-430px)
 * - 'tablet-compact': Xiaomi Pad 8 Portrait (~712x1067) & Split-Screen (~530x712)
 * - 'landscape': Xiaomi Pad 8 Landscape (3:2, ~1067x712) & Desktop (>= 900px landscape / >= 1024px)
 */
export type ViewportProfile = 'mobile' | 'tablet-compact' | 'landscape';

export const MODAL_CLOSE_ALL_EVENT = 'axion-close-all-modals';

export function resolveViewportProfile(width: number, height: number): ViewportProfile {
  if (width < 500) return 'mobile';
  if (width >= 900 && (width >= height || width >= 1024)) return 'landscape';
  return 'tablet-compact';
}

export function useViewportProfile(): ViewportProfile {
  const [profile, setProfile] = useState<ViewportProfile>(() => {
    if (typeof window === 'undefined') return 'landscape';
    return resolveViewportProfile(window.innerWidth, window.innerHeight);
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const updateProfile = () => {
      const next = resolveViewportProfile(window.innerWidth, window.innerHeight);
      setProfile(prev => (prev === next ? prev : next));
    };

    updateProfile();
    window.addEventListener('resize', updateProfile);
    window.addEventListener('orientationchange', updateProfile);
    return () => {
      window.removeEventListener('resize', updateProfile);
      window.removeEventListener('orientationchange', updateProfile);
    };
  }, []);

  return profile;
}

/**
 * Ensures any popup modal or full-height sheet strictly closes on:
 * - Tab switches (global MODAL_CLOSE_ALL_EVENT dispatched by App)
 * - Screen rotation (orientationchange / aspect-ratio flip)
 * - Meaningful viewport resize (width delta >= 40px, ignoring soft-keyboard height shifts)
 * - Escape key press
 */
export function useModalViewportGuard(isOpen: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;

    const initialWidth = window.innerWidth;
    const initialIsLandscape = window.innerWidth >= window.innerHeight;

    const handleCloseAll = () => {
      onCloseRef.current();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
      }
    };

    const handleOrientationChange = () => {
      onCloseRef.current();
    };

    const handleResize = () => {
      const currentWidth = window.innerWidth;
      const currentIsLandscape = window.innerWidth >= window.innerHeight;
      const widthChanged = Math.abs(currentWidth - initialWidth) >= 40;
      const orientationFlipped = currentIsLandscape !== initialIsLandscape;

      if (widthChanged || orientationFlipped) {
        onCloseRef.current();
      }
    };

    window.addEventListener(MODAL_CLOSE_ALL_EVENT, handleCloseAll);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('orientationchange', handleOrientationChange);
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener(MODAL_CLOSE_ALL_EVENT, handleCloseAll);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('orientationchange', handleOrientationChange);
      window.removeEventListener('resize', handleResize);
    };
  }, [isOpen]);
}
