/**
 * LifeSync Alarm Sound Catalog & Web Audio Synthesizer.
 * Provides curated preset sounds, audio preview capability, and tone definitions
 * for both desktop and mobile platforms.
 */

export interface AlarmSoundItem {
  id: string;
  name: string;
  category: 'preset' | 'system' | 'custom';
  description: string;
  uri?: string;
  windowsAudioSrc?: string;
}

export const PRESET_ALARM_SOUNDS: AlarmSoundItem[] = [
  {
    id: 'default',
    name: 'Default Chime',
    category: 'preset',
    description: 'Warm harmonic chime sequence',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm',
  },
  {
    id: 'classic_bell',
    name: 'Classic Bell',
    category: 'preset',
    description: 'Traditional ringing alarm bell',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm2',
  },
  {
    id: 'digital_pulse',
    name: 'Digital Beep',
    category: 'preset',
    description: 'Crisp electronic digital timer pulse',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm3',
  },
  {
    id: 'morning_breeze',
    name: 'Morning Breeze',
    category: 'preset',
    description: 'Gentle, uplifting melodic acoustic bells',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm4',
  },
  {
    id: 'radar_alert',
    name: 'Radar Alert',
    category: 'preset',
    description: 'Pulsing modern sonar sweep',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm5',
  },
  {
    id: 'cosmic_sunrise',
    name: 'Cosmic Sunrise',
    category: 'preset',
    description: 'Ambient synthesizer harmony swell',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm6',
  },
  {
    id: 'forest_birds',
    name: 'Forest Birds',
    category: 'preset',
    description: 'Peaceful dawn birdsong warbles',
    windowsAudioSrc: 'ms-winsoundevent:Notification.Looping.Alarm7',
  },
];

export function findSound(id: string): AlarmSoundItem {
  return PRESET_ALARM_SOUNDS.find((s) => s.id === id) ?? PRESET_ALARM_SOUNDS[0];
}

/**
 * Universal Audio Previewer for Web/Desktop environments using the Web Audio API.
 * Synthesizes crystal-clear acoustic and electronic alarm sounds without requiring
 * external MP3 assets, and plays custom song blobs/URLs if provided.
 */
class SoundPreviewPlayer {
  private ctx: AudioContext | null = null;
  private currentStop: (() => void) | null = null;
  private customAudio: HTMLAudioElement | null = null;

  private getAudioContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  stop() {
    if (this.currentStop) {
      this.currentStop();
      this.currentStop = null;
    }
    if (this.customAudio) {
      this.customAudio.pause();
      this.customAudio.currentTime = 0;
      this.customAudio = null;
    }
  }

  playCustomUri(uri: string, onEnded?: () => void) {
    this.stop();
    try {
      const audio = new Audio(uri);
      this.customAudio = audio;
      audio.onended = () => {
        this.customAudio = null;
        onEnded?.();
      };
      void audio.play();
    } catch (e) {
      console.warn('Failed to play custom audio uri:', e);
      onEnded?.();
    }
  }

  playPreset(soundId: string, onEnded?: () => void) {
    this.stop();
    if (typeof window === 'undefined' || (!window.AudioContext && !(window as unknown as { webkitAudioContext: unknown }).webkitAudioContext)) {
      onEnded?.();
      return;
    }

    try {
      const ctx = this.getAudioContext();
      let isCancelled = false;

      const scheduleTone = (freq: number, start: number, duration: number, type: OscillatorType = 'sine', gainVal = 0.25) => {
        if (isCancelled) return;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, ctx.currentTime + start);

        gain.gain.setValueAtTime(0.001, ctx.currentTime + start);
        gain.gain.exponentialRampToValueAtTime(gainVal, ctx.currentTime + start + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + duration);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start(ctx.currentTime + start);
        osc.stop(ctx.currentTime + start + duration);
      };

      let totalDuration = 2.0;

      switch (soundId) {
        case 'classic_bell':
          // Rapid alternating brass bell pulses
          totalDuration = 2.4;
          for (let i = 0; i < 4; i++) {
            const t = i * 0.55;
            scheduleTone(880, t, 0.45, 'triangle', 0.35);
            scheduleTone(1760, t, 0.35, 'sine', 0.15);
            scheduleTone(920, t + 0.22, 0.30, 'triangle', 0.3);
            scheduleTone(1840, t + 0.22, 0.25, 'sine', 0.12);
          }
          break;

        case 'digital_pulse':
          // Electronic digital clock chirp sequence
          totalDuration = 2.2;
          for (let i = 0; i < 4; i++) {
            const t = i * 0.5;
            scheduleTone(1046, t, 0.08, 'square', 0.15);
            scheduleTone(1046, t + 0.12, 0.08, 'square', 0.15);
            scheduleTone(1046, t + 0.24, 0.08, 'square', 0.15);
          }
          break;

        case 'morning_breeze':
          // 4-note ascending warm melodic chord
          totalDuration = 2.8;
          [349.23, 440.0, 523.25, 659.25, 783.99].forEach((freq, idx) => {
            scheduleTone(freq, idx * 0.35, 1.2, 'triangle', 0.25);
            scheduleTone(freq * 2, idx * 0.35, 0.8, 'sine', 0.08);
          });
          break;

        case 'radar_alert':
          // Sonar sweep / chirp
          totalDuration = 2.5;
          for (let i = 0; i < 3; i++) {
            const startT = i * 0.75;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(440, ctx.currentTime + startT);
            osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + startT + 0.3);

            gain.gain.setValueAtTime(0.001, ctx.currentTime + startT);
            gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + startT + 0.05);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + startT + 0.45);

            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(ctx.currentTime + startT);
            osc.stop(ctx.currentTime + startT + 0.5);
          }
          break;

        case 'cosmic_sunrise':
          // Lush harmonic pad chords
          totalDuration = 3.0;
          [293.66, 369.99, 440.0, 554.37].forEach((f, i) => {
            scheduleTone(f, 0, 2.5, 'sine', 0.2);
            scheduleTone(f * 1.5, 0.4, 2.0, 'triangle', 0.12);
            scheduleTone(f * 2, 0.8 + i * 0.15, 1.8, 'sine', 0.08);
          });
          break;

        case 'forest_birds':
          // High warbling birdsong chimes
          totalDuration = 2.5;
          for (let i = 0; i < 6; i++) {
            const st = i * 0.35;
            const baseFreq = 2200 + (i % 2 === 0 ? 400 : 800);
            scheduleTone(baseFreq, st, 0.09, 'sine', 0.18);
            scheduleTone(baseFreq + 350, st + 0.1, 0.12, 'sine', 0.15);
          }
          break;

        case 'default':
        default:
          // Default: 3-note melodic bell chime (C5 -> E5 -> G5)
          totalDuration = 2.0;
          scheduleTone(523.25, 0.0, 0.9, 'sine', 0.3);
          scheduleTone(1046.5, 0.0, 0.5, 'triangle', 0.1);
          scheduleTone(659.25, 0.3, 0.9, 'sine', 0.3);
          scheduleTone(1318.5, 0.3, 0.5, 'triangle', 0.1);
          scheduleTone(783.99, 0.6, 1.3, 'sine', 0.35);
          scheduleTone(1567.98, 0.6, 0.8, 'triangle', 0.12);
          break;
      }

      const timer = setTimeout(() => {
        this.currentStop = null;
        onEnded?.();
      }, totalDuration * 1000);

      this.currentStop = () => {
        isCancelled = true;
        clearTimeout(timer);
        try {
          // Softly suspend or mute
        } catch {
          // ignore
        }
      };
    } catch (e) {
      console.warn('Web Audio synthesis error:', e);
      onEnded?.();
    }
  }
}

export const soundPreviewer = new SoundPreviewPlayer();
