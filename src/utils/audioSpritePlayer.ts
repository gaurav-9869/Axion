export type SoundCueName =
  | 'milestone'
  | 'log-save'
  | 'modal-open'
  | 'modal-close'
  | 'toggle'
  | 'tap'
  | 'nav';

export interface AudioSliceSpec {
  url: string;
  start: number;
  end: number;
  relativeGain: number;
  fallback?: {
    url: string;
    start: number;
    end: number;
    relativeGain: number;
  };
}

export const AUDIO_SPRITE_SLICES: Record<SoundCueName, AudioSliceSpec> = {
  milestone: {
    url: './sounds/milestone.mp3',
    start: 0.0,
    end: 1.4,
    relativeGain: 1.0
  },
  'log-save': {
    url: './sounds/log-save.mp3',
    start: 0.0,
    end: 0.9,
    relativeGain: 1.0
  },
  'modal-open': {
    url: './sounds/modal-open.mp3',
    start: 0.0,
    end: 0.6,
    relativeGain: 0.65
  },
  'modal-close': {
    url: './sounds/modal-close.mp3',
    start: 0.2,
    end: 0.65,
    relativeGain: 0.45
  },
  toggle: {
    url: './sounds/toggle.mp3',
    start: 0.0,
    end: 0.35,
    relativeGain: 1.0
  },
  tap: {
    url: './sounds/tap.mp3',
    start: 0.0,
    end: 0.3,
    relativeGain: 1.0
  },
  nav: {
    url: './sounds/tap.mp3',
    start: 2.2,
    end: 2.5,
    relativeGain: 1.0,
    fallback: {
      url: './sounds/nav.mp3',
      start: 0.0,
      end: 0.8,
      relativeGain: 1.0
    }
  }
};

const FADE_OUT_SEC = 0.04; // 40ms exponential fade-out at end of every slice
const INTERRUPT_FADE_SEC = 0.012; // 12ms de-click fade when preempting previous voice
const DEFAULT_VOLUME = 0.45;
const STORAGE_VOLUME_KEY = 'axion_sound_volume';
const STORAGE_ENABLED_KEY = 'axion_ui_sounds';
const LEGACY_DISABLED_KEY = 'axion_ui_sounds_disabled';

interface ActiveWebAudioVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

interface ActiveHtmlVoice {
  audio: HTMLAudioElement;
  fadeTimer: number | null;
  stopTimer: number | null;
}

export class AudioSpritePlayer {
  private ctx: AudioContext | null = null;
  private bufferCache = new Map<string, Promise<AudioBuffer | null>>();
  private activeWebVoice: ActiveWebAudioVoice | null = null;
  private activeHtmlVoice: ActiveHtmlVoice | null = null;
  private playGeneration = 0;
  private hasPreloaded = false;

  public enabled: boolean = true;
  public volume: number = DEFAULT_VOLUME;

  constructor() {
    this.hydrateFromStorage();
    this.attachUnlockGesture();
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

  private attachUnlockGesture() {
    if (typeof window === 'undefined') return;
    const onFirstGesture = () => {
      this.ensureContext();
      if (!this.hasPreloaded) {
        this.hasPreloaded = true;
        void this.preloadAll();
      }
      window.removeEventListener('pointerdown', onFirstGesture);
      window.removeEventListener('keydown', onFirstGesture);
    };
    window.addEventListener('pointerdown', onFirstGesture, { passive: true, once: true });
    window.addEventListener('keydown', onFirstGesture, { passive: true, once: true });
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtxClass =
        window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtxClass) {
        this.ctx = new AudioCtxClass();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public setEnabled(val: boolean) {
    this.enabled = Boolean(val);
    if (!this.enabled) {
      this.stopActiveVoice();
    }
    try {
      localStorage.setItem(STORAGE_ENABLED_KEY, String(this.enabled));
      localStorage.setItem(LEGACY_DISABLED_KEY, String(!this.enabled));
    } catch {}
  }

  public setVolume(val: number) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(val) ? val : DEFAULT_VOLUME));
    this.volume = clamped;
    if (clamped <= 0) {
      this.stopActiveVoice();
    }
    try {
      localStorage.setItem(STORAGE_VOLUME_KEY, String(clamped));
    } catch {}
  }

  public getVolume(): number {
    return this.volume;
  }

  private async loadBuffer(url: string): Promise<AudioBuffer | null> {
    const existing = this.bufferCache.get(url);
    if (existing) return existing;

    const task = (async () => {
      try {
        const ctx = this.ensureContext();
        if (!ctx) return null;
        const response = await fetch(url);
        if (!response.ok) return null;
        const arrayBuffer = await response.arrayBuffer();
        if (!arrayBuffer || arrayBuffer.byteLength === 0) return null;
        return await ctx.decodeAudioData(arrayBuffer.slice(0));
      } catch {
        return null;
      }
    })();

    this.bufferCache.set(url, task);
    return task;
  }

  public async preloadAll(): Promise<void> {
    const urls = new Set<string>();
    Object.values(AUDIO_SPRITE_SLICES).forEach(spec => {
      urls.add(spec.url);
      if (spec.fallback) urls.add(spec.fallback.url);
    });
    await Promise.all(Array.from(urls).map(url => this.loadBuffer(url)));
  }

  public stopActiveVoice() {
    if (this.activeWebVoice && this.ctx) {
      const { source, gain } = this.activeWebVoice;
      this.activeWebVoice = null;
      try {
        const now = this.ctx.currentTime;
        const currentVal = Math.max(0.0001, gain.gain.value);
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(currentVal, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + INTERRUPT_FADE_SEC);
        source.stop(now + INTERRUPT_FADE_SEC + 0.005);
      } catch {
        try {
          source.stop();
        } catch {}
      }
    }

    if (this.activeHtmlVoice) {
      const { audio, fadeTimer, stopTimer } = this.activeHtmlVoice;
      this.activeHtmlVoice = null;
      if (fadeTimer !== null) window.clearInterval(fadeTimer);
      if (stopTimer !== null) window.clearTimeout(stopTimer);
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {}
    }
  }

  public async play(name: SoundCueName, options?: { force?: boolean }): Promise<void> {
    if ((!this.enabled && !options?.force) || this.volume <= 0.001) return;

    const spec = AUDIO_SPRITE_SLICES[name];
    if (!spec) return;

    const generation = ++this.playGeneration;
    this.stopActiveVoice();

    const ctx = this.ensureContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {}
      }

      let targetUrl = spec.url;
      let start = spec.start;
      let end = spec.end;
      let relativeGain = spec.relativeGain;

      let buffer = await this.loadBuffer(targetUrl);
      if ((!buffer || buffer.duration <= start + 0.03) && spec.fallback) {
        targetUrl = spec.fallback.url;
        start = spec.fallback.start;
        end = spec.fallback.end;
        relativeGain = spec.fallback.relativeGain;
        buffer = await this.loadBuffer(targetUrl);
      }

      // Abort if another sound was triggered while decoding
      if (generation !== this.playGeneration) return;

      if (buffer && buffer.duration > start + 0.02) {
        this.playWebAudioSlice(ctx, buffer, start, end, relativeGain);
        return;
      }
    }

    // Fallback to controlled HTMLAudioElement with 40ms fade-out
    if (generation !== this.playGeneration) return;
    this.playHtmlAudioFallback(spec.fallback && spec.start > 0 ? spec.fallback : spec);
  }

  private playWebAudioSlice(
    ctx: AudioContext,
    buffer: AudioBuffer,
    start: number,
    end: number,
    relativeGain: number
  ) {
    try {
      const clampedStart = Math.max(0, Math.min(start, Math.max(0, buffer.duration - 0.02)));
      const clampedEnd = Math.min(end, buffer.duration);
      const duration = Math.max(0.05, clampedEnd - clampedStart);
      const fadeDuration = Math.min(FADE_OUT_SEC, duration * 0.45);
      const peakGain = Math.max(0.0001, Math.min(1.0, this.volume * relativeGain));

      const source = ctx.createBufferSource();
      source.buffer = buffer;

      const gain = ctx.createGain();
      const now = ctx.currentTime;
      const attackSec = Math.min(0.004, duration * 0.1);
      const fadeStartAt = now + Math.max(attackSec, duration - fadeDuration);
      const sliceEndAt = now + duration;

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peakGain, now + attackSec);
      gain.gain.setValueAtTime(peakGain, fadeStartAt);
      gain.gain.exponentialRampToValueAtTime(0.0001, sliceEndAt);

      source.connect(gain);
      gain.connect(ctx.destination);

      const voice: ActiveWebAudioVoice = { source, gain };
      this.activeWebVoice = voice;

      source.onended = () => {
        if (this.activeWebVoice === voice) {
          this.activeWebVoice = null;
        }
        try {
          source.disconnect();
          gain.disconnect();
        } catch {}
      };

      source.start(now, clampedStart, duration + 0.01);
      source.stop(sliceEndAt + 0.01);
    } catch {}
  }

  private playHtmlAudioFallback(slice: {
    url: string;
    start: number;
    end: number;
    relativeGain: number;
  }) {
    if (typeof Audio === 'undefined') return;
    try {
      const audio = new Audio(slice.url);
      const durationMs = Math.max(60, (slice.end - slice.start) * 1000);
      const fadeMs = Math.min(40, durationMs * 0.45);
      const peakVolume = Math.max(0, Math.min(1, this.volume * slice.relativeGain));

      audio.volume = peakVolume;
      audio.currentTime = slice.start;

      const voice: ActiveHtmlVoice = {
        audio,
        fadeTimer: null,
        stopTimer: null
      };
      this.activeHtmlVoice = voice;

      const beginTimers = () => {
        if (this.activeHtmlVoice !== voice) return;
        const fadeDelay = Math.max(0, durationMs - fadeMs);
        voice.stopTimer = window.setTimeout(() => {
          const steps = 4;
          const stepMs = Math.max(8, fadeMs / steps);
          let step = 0;
          voice.fadeTimer = window.setInterval(() => {
            step++;
            const ratio = Math.max(0, 1 - step / steps);
            // Approximate exponential decay curve
            audio.volume = peakVolume * ratio * ratio;
            if (step >= steps) {
              if (voice.fadeTimer !== null) window.clearInterval(voice.fadeTimer);
              audio.pause();
              if (this.activeHtmlVoice === voice) {
                this.activeHtmlVoice = null;
              }
            }
          }, stepMs);
        }, fadeDelay);
      };

      audio.play().then(beginTimers).catch(() => {
        if (this.activeHtmlVoice === voice) {
          this.activeHtmlVoice = null;
        }
      });
    } catch {}
  }

  // Semantic Cue Helpers
  public playMilestone(force = false) {
    void this.play('milestone', { force });
  }

  public playLogSave(force = false) {
    void this.play('log-save', { force });
  }

  public playModalOpen(force = false) {
    void this.play('modal-open', { force });
  }

  public playModalClose(force = false) {
    void this.play('modal-close', { force });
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

  // Legacy Compatibility Aliases mapped cleanly onto the 7 sprite slices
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
