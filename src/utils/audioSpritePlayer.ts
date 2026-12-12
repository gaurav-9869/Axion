export type SoundType =
  | 'milestone'
  | 'logSave'
  | 'modalOpen'
  | 'modalClose'
  | 'toggle'
  | 'tap'
  | 'nav';

export type SoundCueName =
  | SoundType
  | 'log-save'
  | 'modal-open'
  | 'modal-close';

export interface AudioSliceSpec {
  file: string;
  start: number;
  end: number;
  relativeGain: number;
  fallback?: {
    file: string;
    start: number;
    end: number;
    relativeGain: number;
  };
}

export interface AudioVerificationReport {
  total: number;
  loaded: string[];
  missing: Array<{ cue: SoundType; path: string; reason: string }>;
}

function getBaseSoundUrl(file: string): string {
  const base = ((import.meta as unknown as { env?: { BASE_URL?: string } })?.env?.BASE_URL || '/').replace(
    /\/?$/,
    '/'
  );
  return `${base}sounds/${file}`;
}

function getRelativeSoundUrl(file: string): string {
  return `./sounds/${file}`;
}

export const AUDIO_SPRITE_SLICES: Record<SoundType, AudioSliceSpec> = {
  milestone: {
    file: 'milestone.mp3',
    start: 0.0,
    end: 1.4,
    relativeGain: 1.0
  },
  logSave: {
    file: 'log-save.mp3',
    start: 0.0,
    end: 0.9,
    relativeGain: 1.0
  },
  modalOpen: {
    file: 'modal-open.mp3',
    start: 0.0,
    end: 0.6,
    relativeGain: 0.65
  },
  modalClose: {
    file: 'modal-close.mp3',
    start: 0.2,
    end: 0.65,
    relativeGain: 0.45
  },
  toggle: {
    file: 'toggle.mp3',
    start: 0.0,
    end: 0.35,
    relativeGain: 1.0
  },
  tap: {
    file: 'tap.mp3',
    start: 0.0,
    end: 0.3,
    relativeGain: 1.0
  },
  nav: {
    file: 'nav.mp3',
    start: 0.0,
    end: 0.75,
    relativeGain: 1.0,
    fallback: {
      file: 'tap.mp3',
      start: 2.2,
      end: 2.5,
      relativeGain: 1.0
    }
  }
};

function normalizeCueName(name: SoundCueName): SoundType {
  switch (name) {
    case 'log-save':
      return 'logSave';
    case 'modal-open':
      return 'modalOpen';
    case 'modal-close':
      return 'modalClose';
    default:
      return name;
  }
}

const FADE_OUT_SEC = 0.04; // 40ms exponential fade-out at end of every slice
const DEFAULT_VOLUME = 0.45;
const STORAGE_VOLUME_KEY = 'axion_sound_volume';
const STORAGE_ENABLED_KEY = 'axion_ui_sounds';
const LEGACY_DISABLED_KEY = 'axion_ui_sounds_disabled';

interface LoadResult {
  buffer: AudioBuffer | null;
  resolvedUrl: string;
  error?: string;
}

export class AudioSpritePlayer {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private decodedBuffers = new Map<string, AudioBuffer>();
  private loadTasks = new Map<string, Promise<LoadResult>>();
  private resolvedUrls = new Map<string, string>();
  private loadErrors = new Map<string, string>();
  private hasPreloaded = false;

  public enabled: boolean = true;
  public volume: number = DEFAULT_VOLUME;

  constructor() {
    this.hydrateFromStorage();
    this.attachFirstPointerDecode();
  }

  private hydrateFromStorage() {
    if (typeof window === 'undefined') return;
    try {
      const uiSounds = localStorage.getItem(STORAGE_ENABLED_KEY);
      const legacyDisabled = localStorage.getItem(LEGACY_DISABLED_KEY);
      if (uiSounds !== null) {
        this.enabled = uiSounds !== 'false';
      } else if (legacyDisabled !== null) {
        this.enabled = legacyDisabled !== 'true';
      }

      const rawVol = localStorage.getItem(STORAGE_VOLUME_KEY);
      if (rawVol !== null) {
        const parsed = Number(rawVol);
        if (Number.isFinite(parsed)) {
          this.volume = Math.max(0, Math.min(1, parsed));
        }
      }
    } catch {}
  }

  private attachFirstPointerDecode() {
    if (typeof window === 'undefined') return;
    const onFirstPointerDown = () => {
      const ctx = this.ensureContext();
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      if (!this.hasPreloaded) {
        this.hasPreloaded = true;
        void this.preloadAll();
      }
      window.removeEventListener('pointerdown', onFirstPointerDown, true);
      window.removeEventListener('keydown', onFirstPointerDown, true);
    };
    window.addEventListener('pointerdown', onFirstPointerDown, { passive: true, capture: true });
    window.addEventListener('keydown', onFirstPointerDown, { passive: true, capture: true });
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxClass) return null;
      try {
        this.ctx = new AudioCtxClass({ latencyHint: 'interactive' });
      } catch {
        this.ctx = new AudioCtxClass();
      }
    }
    if (this.ctx && !this.masterGain) {
      const master = this.ctx.createGain();
      master.gain.setValueAtTime(this.enabled ? this.volume : 0, this.ctx.currentTime);
      master.connect(this.ctx.destination);
      this.masterGain = master;
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private syncMasterGain() {
    if (!this.ctx || !this.masterGain) return;
    const target = this.enabled ? this.volume : 0;
    try {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(Math.max(0, Math.min(1, target)), now, 0.008);
    } catch {
      this.masterGain.gain.value = Math.max(0, Math.min(1, target));
    }
  }

  public setEnabled(val: boolean) {
    this.enabled = Boolean(val);
    this.syncMasterGain();
    try {
      localStorage.setItem(STORAGE_ENABLED_KEY, String(this.enabled));
      localStorage.setItem(LEGACY_DISABLED_KEY, String(!this.enabled));
    } catch {}
  }

  public setVolume(val: number) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(val) ? val : DEFAULT_VOLUME));
    this.volume = clamped;
    this.syncMasterGain();
    try {
      localStorage.setItem(STORAGE_VOLUME_KEY, String(clamped));
    } catch {}
  }

  public getVolume(): number {
    return this.volume;
  }

  private async loadFileBuffer(file: string, forceRetry = false): Promise<LoadResult> {
    if (!forceRetry) {
      const cached = this.decodedBuffers.get(file);
      if (cached) {
        return { buffer: cached, resolvedUrl: this.resolvedUrls.get(file) || getBaseSoundUrl(file) };
      }
      const existing = this.loadTasks.get(file);
      if (existing) return existing;
    }

    const primaryUrl = getBaseSoundUrl(file);
    const relativeUrl = getRelativeSoundUrl(file);
    const candidateUrls = primaryUrl === relativeUrl ? [primaryUrl] : [primaryUrl, relativeUrl];

    const task = (async (): Promise<LoadResult> => {
      const ctx = this.ensureContext();
      if (!ctx) {
        this.loadErrors.set(file, 'Web Audio API unavailable');
        return { buffer: null, resolvedUrl: primaryUrl, error: 'Web Audio API unavailable' };
      }

      let lastError = 'HTTP fetch failed';
      for (const url of candidateUrls) {
        try {
          const response = await fetch(url);
          if (!response.ok) {
            lastError = `HTTP ${response.status}`;
            continue;
          }
          const arrayBuffer = await response.arrayBuffer();
          if (!arrayBuffer || arrayBuffer.byteLength === 0) {
            lastError = 'Empty audio file';
            continue;
          }
          const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
          this.decodedBuffers.set(file, decoded);
          this.resolvedUrls.set(file, url);
          this.loadErrors.delete(file);
          return { buffer: decoded, resolvedUrl: url };
        } catch (err) {
          lastError = err instanceof Error ? err.message : 'Decode failed';
        }
      }

      this.loadErrors.set(file, lastError);
      return { buffer: null, resolvedUrl: primaryUrl, error: lastError };
    })();

    this.loadTasks.set(file, task);
    const result = await task;
    if (!result.buffer) {
      // Allow retrying on next verification / trigger if network recovered
      this.loadTasks.delete(file);
    }
    return result;
  }

  public async preloadAll(): Promise<void> {
    const files = new Set<string>();
    Object.values(AUDIO_SPRITE_SLICES).forEach(spec => {
      files.add(spec.file);
      if (spec.fallback) files.add(spec.fallback.file);
    });
    await Promise.all(Array.from(files).map(file => this.loadFileBuffer(file)));
  }

  /**
   * Verifies all 7 uploaded audio files load and decode cleanly; reports any missing file paths.
   */
  public async verifyAllAudioFiles(): Promise<AudioVerificationReport> {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {}
    }

    const entries = Object.entries(AUDIO_SPRITE_SLICES) as Array<[SoundType, AudioSliceSpec]>;
    const loaded: string[] = [];
    const missing: Array<{ cue: SoundType; path: string; reason: string }> = [];

    await Promise.all(
      entries.map(async ([cue, spec]) => {
        const res = await this.loadFileBuffer(spec.file, !this.decodedBuffers.has(spec.file));
        if (res.buffer) {
          loaded.push(res.resolvedUrl);
        } else {
          missing.push({
            cue,
            path: res.resolvedUrl,
            reason: res.error || 'Not found'
          });
        }
      })
    );

    return {
      total: entries.length,
      loaded,
      missing
    };
  }

  public async play(name: SoundCueName, options?: { force?: boolean }): Promise<void> {
    const force = Boolean(options?.force);
    if ((!this.enabled && !force) || this.volume <= 0.001) return;

    const key = normalizeCueName(name);
    const spec = AUDIO_SPRITE_SLICES[key];
    if (!spec) return;

    const ctx = this.ensureContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      // Fast synchronous path if already decoded in memory
      const cachedPrimary = this.decodedBuffers.get(spec.file);
      if (cachedPrimary && cachedPrimary.duration > spec.start + 0.02) {
        this.playWebAudioSlice(ctx, cachedPrimary, spec.start, spec.end, spec.relativeGain, force);
        return;
      }

      let res = await this.loadFileBuffer(spec.file);
      let start = spec.start;
      let end = spec.end;
      let relativeGain = spec.relativeGain;

      if ((!res.buffer || res.buffer.duration <= start + 0.02) && spec.fallback) {
        res = await this.loadFileBuffer(spec.fallback.file);
        start = spec.fallback.start;
        end = spec.fallback.end;
        relativeGain = spec.fallback.relativeGain;
      }

      if (res.buffer && res.buffer.duration > start + 0.02) {
        this.playWebAudioSlice(ctx, res.buffer, start, end, relativeGain, force);
        return;
      }
    }

    // Fallback to HTMLAudioElement if Web Audio decoding is unavailable
    this.playHtmlAudioFallback(spec);
  }

  private playWebAudioSlice(
    ctx: AudioContext,
    buffer: AudioBuffer,
    start: number,
    end: number,
    relativeGain: number,
    force = false
  ) {
    if (!this.masterGain) return;
    try {
      const now = ctx.currentTime;
      const clampedStart = Math.max(0, Math.min(start, Math.max(0, buffer.duration - 0.02)));
      const clampedEnd = Math.min(end, buffer.duration);
      const duration = Math.max(0.05, clampedEnd - clampedStart);
      const fadeDuration = Math.min(FADE_OUT_SEC, duration * 0.45);
      const attackSec = Math.min(0.006, duration * 0.15);

      const destNode: AudioNode = force && !this.enabled ? ctx.destination : this.masterGain;
      const peakGain =
        force && !this.enabled
          ? Math.max(0.0001, Math.min(1.0, this.volume * relativeGain))
          : Math.max(0.0001, Math.min(1.0, relativeGain));

      if (!force || this.enabled) {
        this.masterGain.gain.setValueAtTime(this.volume, now);
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;

      const gain = ctx.createGain();
      const fadeStartAt = now + Math.max(attackSec, duration - fadeDuration);
      const sliceEndAt = now + duration;

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peakGain, now + attackSec);
      gain.gain.setValueAtTime(peakGain, fadeStartAt);
      gain.gain.exponentialRampToValueAtTime(0.0001, sliceEndAt);

      source.connect(gain);
      gain.connect(destNode);

      source.onended = () => {
        try {
          source.disconnect();
          gain.disconnect();
        } catch {}
      };

      source.start(now, clampedStart, duration + 0.01);
      source.stop(sliceEndAt + 0.01);
    } catch {}
  }

  private playHtmlAudioFallback(spec: AudioSliceSpec) {
    if (typeof Audio === 'undefined') return;
    try {
      const url = this.resolvedUrls.get(spec.file) || getBaseSoundUrl(spec.file);
      const audio = new Audio(url);
      const durationMs = Math.max(60, (spec.end - spec.start) * 1000);
      const fadeMs = Math.min(40, durationMs * 0.45);
      const peakVolume = Math.max(0, Math.min(1, this.volume * spec.relativeGain));

      audio.volume = peakVolume;
      audio.currentTime = spec.start;

      audio.play().then(() => {
        const fadeDelay = Math.max(0, durationMs - fadeMs);
        window.setTimeout(() => {
          const steps = 4;
          const stepMs = Math.max(8, fadeMs / steps);
          let step = 0;
          const fadeTimer = window.setInterval(() => {
            step++;
            const ratio = Math.max(0, 1 - step / steps);
            audio.volume = peakVolume * ratio * ratio;
            if (step >= steps) {
              window.clearInterval(fadeTimer);
              audio.pause();
            }
          }, stepMs);
        }, fadeDelay);
      }).catch(() => {});
    } catch {}
  }

  // Semantic Cue Helpers
  public playMilestone(force = false) {
    void this.play('milestone', { force });
  }

  public playLogSave(force = false) {
    void this.play('logSave', { force });
  }

  public playModalOpen(force = false) {
    void this.play('modalOpen', { force });
  }

  public playModalClose(force = false) {
    void this.play('modalClose', { force });
  }

  public playToggle(force = false) {
    void this.play('toggle', { force });
  }

  public playTap(force = false) {
    void this.play('tap', { force });
  }

  public playNav(force = false) {
    void this.play('nav', { force });
  }

  // Legacy Compatibility Aliases
  public playClick() {
    this.playTap();
  }

  public playTick() {
    this.playToggle();
  }

  public playSwoosh() {
    this.playModalOpen();
  }

  public playChime() {
    this.playLogSave();
  }

  public playSuccess() {
    this.playLogSave();
  }

  public playError() {
    this.playModalClose();
  }
}

export const audioSpritePlayer = new AudioSpritePlayer();
