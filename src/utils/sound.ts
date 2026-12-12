import { audioSpritePlayer, AudioSpritePlayer, SoundCueName, AUDIO_SPRITE_SLICES } from './audioSpritePlayer';

export type { SoundCueName };
export { AudioSpritePlayer, AUDIO_SPRITE_SLICES, audioSpritePlayer };

export const audioManager = audioSpritePlayer;
export const sound = audioSpritePlayer;

if (typeof window !== 'undefined') {
  (window as unknown as { sound?: AudioSpritePlayer }).sound = audioSpritePlayer;
}
