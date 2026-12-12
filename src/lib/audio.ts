import { sound, SoundCueName, AudioVerificationReport } from '../utils/sound';

class AudioManager {
  get enabled() {
    return sound.enabled;
  }
  set enabled(val: boolean) {
    sound.setEnabled(val);
  }

  get volume() {
    return sound.getVolume();
  }
  set volume(val: number) {
    sound.setVolume(val);
  }

  play(name: SoundCueName, force = false) {
    void sound.play(name, { force });
  }
  verifyAllAudioFiles(): Promise<AudioVerificationReport> {
    return sound.verifyAllAudioFiles();
  }

  playNav(force = false) { sound.playNav(force); }
  playTap(force = false) { sound.playTap(force); }
  playToggle(force = false) { sound.playToggle(force); }
  playModalOpen(force = false) { sound.playModalOpen(force); }
  playModalClose(force = false) { sound.playModalClose(force); }
  playLogSave(force = false) { sound.playLogSave(force); }
  playMilestone(force = false) { sound.playMilestone(force); }

  playPop() { sound.playTap(); }
  playClick() { sound.playTap(); }
  playSwoosh() { sound.playModalOpen(); }
  playChime() { sound.playLogSave(); }
  playSuccess() { sound.playLogSave(); }
  playError() { sound.playModalClose(); }
  playDigitalTick() { sound.playToggle(); }
  playSubtleTap() { sound.playTap(); }
  playHologramOpen() { sound.playModalOpen(); }
}

export const audioManager = new AudioManager();
export type { AudioVerificationReport };
