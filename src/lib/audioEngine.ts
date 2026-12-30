import type { FollowMode, HandMode, PianoScore, PianoTuningProfile, ScoreEvent } from '../types/score';
import { AudioDsp, FFT_SIZE, midiToFreq } from './audioDsp';
import { computeBeatGrid, tickToWorldX, type BeatTick, type ScoreLayout } from './engraver';
import { ScoreFollower, type FollowerSnapshot } from './scoreFollower';

export interface AudioStatusUpdate {
  snapshot: FollowerSnapshot;
  rms: number;
  noiseFloor: number;
  topPitches: number[];
  isMicActive: boolean;
  isDemoActive: boolean;
  isSynthPlaying: boolean;
}

export interface PlaybackCursor {
  active: boolean;
  currentTick: number;
  eventIdx: number;
  measureIdx: number;
  measureNum: number;
  scrollX: number;
  activePitches: number[];
  finished: boolean;
}

const SCHEDULE_INTERVAL_MS = 25;
const SCHEDULE_AHEAD_SEC = 0.12;
const PLAYBACK_LEAD_IN_SEC = 0.06;

/**
 * Unified Web Audio engine supporting:
 *  1. Real-time acoustic microphone listening (AEC/NS/AGC disabled for piano fidelity)
 *  2. Hardware-clock lookahead piano synthesizer (AudioContext.currentTime) with real note durations
 *  3. Steady score-synced & standalone Web Audio metronome (decoupled from note onsets)
 *  4. Live Acoustic Demo mode: routes synth output through the real AudioDsp + ScoreFollower pipeline
 *     (while keeping metronome clicks out of the DSP path)
 *  5. Web MIDI API bonus input for digital pianos plugged into iPad/Mac/PC.
 */
export class PianoAudioEngine {
  private ctx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private zeroGain: GainNode | null = null;
  private synthBus: GainNode | null = null;
  private playbackBus: GainNode | null = null;
  private synthMaster: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private dsp: AudioDsp | null = null;
  private follower = new ScoreFollower();
  private ring = new Float32Array(FFT_SIZE);
  private ringWrite = 0;
  private hopCounter = 0;
  private hopSamples = 1102; // ~25 ms @ 44.1 kHz
  private onUpdate: ((u: AudioStatusUpdate) => void) | null = null;

  private isMicActive = false;
  private isDemoActive = false;
  private isSynthPlaying = false;
  private schedulerTimer: number | null = null;
  private scheduledNodes = new Set<AudioScheduledSourceNode>();

  // Hardware-clock playback anchor state
  private playAnchorAudioTime = 0;
  private playAnchorTick = 0;
  private playStartTick = 0;
  private playEndTick = 0;
  private playTempoBpm = 96;
  private divisions = 48;
  private beatGrid: BeatTick[] = [];
  private nextEventIdx = 0;
  private nextBeatIdx = 0;
  private activeLayout: ScoreLayout | null = null;
  private lastPushedEventIdx = -1;
  private lastPlayedPitches: number[] = [];

  // Standalone metronome state (active when NOT in synth/demo playback)
  private standaloneMetroTimer: number | null = null;
  private standaloneMetroEnabled = false;
  private standaloneBpm = 96;
  private standaloneBeatsPerBar = 4;
  private standaloneNextTime = 0;
  private standaloneBeatIdx = 0;

  private midiAccess: MIDIAccess | null = null;
  private activeMidiNotes = new Set<number>();
  private events: ScoreEvent[] = [];
  private bpm = 96;
  private handMode: HandMode = 'both';
  private followMode: FollowMode = 'flow';
  private sensitivity = 1.0;
  private metronomeEnabled = false;
  private tuningProfile: PianoTuningProfile | null = null;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AC();
      this.dsp = new AudioDsp(this.ctx.sampleRate, FFT_SIZE, this.tuningProfile);
      this.dsp.setSensitivity(this.sensitivity);
      this.hopSamples = Math.max(512, Math.round(this.ctx.sampleRate * 0.025));

      this.synthBus = this.ctx.createGain();
      this.synthBus.gain.value = 0.85;

      this.synthMaster = this.ctx.createGain();
      this.synthMaster.gain.value = 0.78;

      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -12;
      this.compressor.ratio.value = 4;
      this.compressor.knee.value = 18;
      this.compressor.attack.value = 0.005;
      this.compressor.release.value = 0.12;

      this.synthBus.connect(this.synthMaster);
      this.synthMaster.connect(this.compressor);
      this.compressor.connect(this.ctx.destination);
    }
    if (this.ctx.state !== 'running') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private recreatePlaybackBus(): GainNode {
    const ctx = this.ensureContext();
    this.teardownPlaybackBus();
    const bus = ctx.createGain();
    bus.gain.setValueAtTime(1.0, ctx.currentTime);
    bus.connect(this.synthBus!);
    this.playbackBus = bus;
    return bus;
  }

  private teardownPlaybackBus(): void {
    const oldBus = this.playbackBus;
    const ctx = this.ctx;
    this.playbackBus = null;

    if (oldBus && ctx) {
      const now = ctx.currentTime;
      try {
        oldBus.gain.cancelScheduledValues(now);
        oldBus.gain.setValueAtTime(Math.max(0.0001, oldBus.gain.value), now);
        oldBus.gain.linearRampToValueAtTime(0.0001, now + 0.015);
      } catch {
        // ignore
      }
      const nodes = Array.from(this.scheduledNodes);
      this.scheduledNodes.clear();
      for (const n of nodes) {
        try {
          n.stop(now + 0.02);
        } catch {
          // already stopped
        }
      }
      window.setTimeout(() => {
        try {
          oldBus.disconnect();
        } catch {
          // ignore
        }
      }, 40);
    } else {
      for (const n of this.scheduledNodes) {
        try {
          n.stop();
        } catch {
          // ignore
        }
      }
      this.scheduledNodes.clear();
    }
  }

  configure(opts: {
    events: ScoreEvent[];
    bpm: number;
    handMode: HandMode;
    followMode: FollowMode;
    sensitivity: number;
    metronomeEnabled: boolean;
    onUpdate: (u: AudioStatusUpdate) => void;
  }): void {
    this.events = opts.events;
    this.bpm = opts.bpm;
    this.handMode = opts.handMode;
    this.followMode = opts.followMode;
    this.sensitivity = opts.sensitivity;
    this.metronomeEnabled = opts.metronomeEnabled;
    this.onUpdate = opts.onUpdate;
    if (this.dsp) this.dsp.setSensitivity(this.sensitivity);
    this.follower.load(this.events, this.bpm, this.handMode, this.followMode);
  }

  updateLiveOptions(
    handMode: HandMode,
    followMode: FollowMode,
    sensitivity: number,
    metronomeEnabled: boolean
  ): void {
    this.handMode = handMode;
    this.followMode = followMode;
    this.sensitivity = sensitivity;
    this.metronomeEnabled = metronomeEnabled;
    this.follower.setOptions(handMode, followMode);
    if (this.dsp) this.dsp.setSensitivity(sensitivity);
  }

  setTuningProfile(profile: PianoTuningProfile | null): void {
    this.tuningProfile = profile ? { ...profile, points: [...profile.points] } : null;
    if (this.dsp && !this.isDemoActive) {
      this.dsp.setTuningProfile(this.tuningProfile);
    }
  }

  setTempoBpm(newBpm: number): void {
    const clamped = Math.max(30, Math.min(240, newBpm));
    this.bpm = clamped;
    this.standaloneBpm = clamped;
    if ((this.isSynthPlaying || this.isDemoActive) && this.ctx) {
      const now = this.ctx.currentTime;
      if (now >= this.playAnchorAudioTime) {
        const nowTick = this.audioTimeToTick(now);
        this.playAnchorTick = nowTick;
        this.playAnchorAudioTime = now;
      }
      this.playTempoBpm = clamped;
    }
  }

  jumpTo(eventIdx: number): void {
    this.follower.jumpTo(eventIdx);
  }

  private tickToAudioTime(absTick: number): number {
    const ticksPerSec = (Math.max(30, this.playTempoBpm) * Math.max(1, this.divisions)) / 60;
    return this.playAnchorAudioTime + (absTick - this.playAnchorTick) / ticksPerSec;
  }

  private audioTimeToTick(audioTime: number): number {
    const ticksPerSec = (Math.max(30, this.playTempoBpm) * Math.max(1, this.divisions)) / 60;
    return this.playAnchorTick + (audioTime - this.playAnchorAudioTime) * ticksPerSec;
  }

  private beatsPerBarFromTimeSig(timeSig: [number, number]): number {
    const [num, den] = timeSig;
    if (den === 8 && num >= 6 && num % 3 === 0) return Math.max(1, Math.round(num / 3));
    return Math.max(1, num || 4);
  }

  /**
   * Enable or disable the standalone hardware-clock metronome (for practicing
   * with microphone or silent reading). Automatically yields to the score-synced
   * beat grid during synth or demo playback.
   */
  setStandaloneMetronome(enabled: boolean, bpm: number, timeSig: [number, number]): void {
    this.standaloneMetroEnabled = enabled;
    this.metronomeEnabled = enabled;
    this.standaloneBpm = Math.max(30, Math.min(240, bpm || this.bpm));
    this.standaloneBeatsPerBar = this.beatsPerBarFromTimeSig(timeSig);

    if (!enabled || this.isSynthPlaying || this.isDemoActive) {
      this.stopStandaloneTimer();
      return;
    }

    const ctx = this.ensureContext();
    if (this.standaloneMetroTimer === null) {
      this.standaloneBeatIdx = 0;
      this.standaloneNextTime = ctx.currentTime + 0.05;
      const tick = () => {
        if (!this.standaloneMetroEnabled || this.isSynthPlaying || this.isDemoActive || !this.ctx) {
          this.stopStandaloneTimer();
          return;
        }
        const now = this.ctx.currentTime;
        // Guard against clock jump after tab suspension
        if (this.standaloneNextTime < now - 0.15) {
          this.standaloneNextTime = now + 0.03;
        }
        const secPerBeat = 60 / Math.max(30, this.standaloneBpm);
        while (this.standaloneNextTime <= now + SCHEDULE_AHEAD_SEC) {
          const isDownbeat = this.standaloneBeatIdx % this.standaloneBeatsPerBar === 0;
          this.playMetronomeClick(this.standaloneNextTime, isDownbeat);
          this.standaloneNextTime += secPerBeat;
          this.standaloneBeatIdx++;
        }
      };
      tick();
      this.standaloneMetroTimer = window.setInterval(tick, SCHEDULE_INTERVAL_MS);
    }
  }

  private stopStandaloneTimer(): void {
    if (this.standaloneMetroTimer !== null) {
      window.clearInterval(this.standaloneMetroTimer);
      this.standaloneMetroTimer = null;
    }
  }

  async startMicrophone(): Promise<{ ok: boolean; error?: string }> {
    this.stopPlaybackAndMic();
    const ctx = this.ensureContext();
    try {
      if (ctx.state !== 'running') await ctx.resume();
    } catch {
      // Retry after getUserMedia on iOS Safari
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return { ok: false, error: 'Le microphone n’est pas accessible sur ce navigateur.' };
    }
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      if (ctx.state !== 'running') {
        await ctx.resume().catch(() => {});
      }
      this.micStream = stream;
      for (const track of stream.getAudioTracks()) {
        track.onended = () => {
          if (this.isMicActive) {
            this.stopAll();
            const evIdx = this.follower.getCurrentIndex();
            const ev = this.events[evIdx];
            if (ev) {
              this.onUpdate?.({
                snapshot: {
                  eventIdx: evIdx,
                  measureIdx: ev.measureIdx,
                  measureNum: ev.measureNum,
                  confidence: 0,
                  tempoFactor: 1,
                  effectiveBpm: this.bpm,
                  isListeningActive: false,
                  isLocked: false,
                  didRelocalize: false,
                  matchedPitches: [],
                  expectedPitches: ev.attackPitches,
                  progress: this.events.length > 1 ? evIdx / (this.events.length - 1) : 1,
                },
                rms: 0,
                noiseFloor: 0.004,
                topPitches: [],
                isMicActive: false,
                isDemoActive: false,
                isSynthPlaying: false,
              });
            }
          }
        };
      }
      this.micSource = ctx.createMediaStreamSource(stream);
      this.ring.fill(0);
      this.ringWrite = 0;
      this.hopCounter = 0;
      this.dsp?.setTuningProfile(this.tuningProfile);
      this.dsp?.reset();
      this.attachProcessor(this.micSource, false);
      this.isMicActive = true;
      void this.tryAttachWebMidi();
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/denied|permission/i.test(msg)) {
        return {
          ok: false,
          error:
            'Autorisez l’accès au microphone dans Safari / Réglages pour activer le défilement automatique.',
        };
      }
      return { ok: false, error: `Microphone indisponible : ${msg}` };
    }
  }

  private attachProcessor(source: AudioNode, connectThrough: boolean): void {
    const ctx = this.ctx!;
    const proc = ctx.createScriptProcessor(1024, 1, 1);
    const ordered = new Float32Array(FFT_SIZE);
    proc.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      const out = e.outputBuffer.getChannelData(0);
      if (connectThrough) {
        out.set(input);
      } else {
        out.fill(0);
      }
      for (let i = 0; i < input.length; i++) {
        this.ring[this.ringWrite] = input[i];
        this.ringWrite = (this.ringWrite + 1) & (FFT_SIZE - 1);
      }
      this.hopCounter += input.length;
      if (this.hopCounter >= this.hopSamples && this.dsp) {
        const dtSec = this.hopCounter / ctx.sampleRate;
        this.hopCounter = 0;
        const part1 = FFT_SIZE - this.ringWrite;
        ordered.set(this.ring.subarray(this.ringWrite), 0);
        ordered.set(this.ring.subarray(0, this.ringWrite), part1);
        const frame = this.dsp.analyze(ordered);
        const snap = this.follower.update(frame, dtSec);
        this.onUpdate?.({
          snapshot: snap,
          rms: frame.rms,
          noiseFloor: frame.noiseFloor,
          topPitches: frame.topPitches,
          isMicActive: this.isMicActive,
          isDemoActive: this.isDemoActive,
          isSynthPlaying: this.isSynthPlaying,
        });
      }
    };
    source.connect(proc);
    if (connectThrough) {
      proc.connect(ctx.destination);
    } else {
      const zero = ctx.createGain();
      zero.gain.value = 0;
      proc.connect(zero);
      zero.connect(ctx.destination);
      this.zeroGain = zero;
    }
    this.processor = proc;
  }

  private playPianoNote(
    midi: number,
    startAt: number,
    durSec: number,
    velocity = 0.55
  ): void {
    const ctx = this.ctx;
    const bus = this.playbackBus;
    if (!ctx || !bus) return;

    const freq = midiToFreq(midi);
    const decay = Math.max(0.28, Math.min(3.4, durSec * 1.25 + 0.35));
    const gain = ctx.createGain();
    const peak = velocity * (midi < 48 ? 0.24 : midi < 72 ? 0.2 : 0.16);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.linearRampToValueAtTime(peak, startAt + 0.008);
    gain.gain.exponentialRampToValueAtTime(
      Math.max(0.0001, peak * 0.42),
      startAt + Math.min(0.26, decay * 0.35)
    );
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + decay);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(8500, freq * 8), startAt);
    filter.frequency.exponentialRampToValueAtTime(
      Math.min(2800, Math.max(420, freq * 2.4)),
      startAt + decay
    );

    const osc1 = ctx.createOscillator();
    osc1.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, startAt);

    const osc2 = ctx.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2.001, startAt);
    const g2 = ctx.createGain();
    g2.gain.value = 0.38;

    const osc3 = ctx.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(freq * 3.003, startAt);
    const g3 = ctx.createGain();
    g3.gain.value = 0.16;

    osc1.connect(filter);
    osc2.connect(g2);
    g2.connect(filter);
    osc3.connect(g3);
    g3.connect(filter);
    filter.connect(gain);
    gain.connect(bus);

    const stopAt = startAt + decay + 0.04;
    const track = (osc: OscillatorNode) => {
      this.scheduledNodes.add(osc);
      osc.onended = () => {
        this.scheduledNodes.delete(osc);
      };
    };
    track(osc1);
    track(osc2);
    track(osc3);

    osc1.start(startAt);
    osc2.start(startAt);
    osc3.start(startAt);
    osc1.stop(stopAt);
    osc2.stop(stopAt);
    osc3.stop(stopAt);
  }

  /**
   * Crisp woody percussive click routed directly to ctx.destination
   * (bypassing synthBus so Demo mode's acoustic pitch detector is never polluted).
   */
  private playMetronomeClick(startAt: number, isDownbeat: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    const fStart = isDownbeat ? 1320 : 880;
    osc.frequency.setValueAtTime(fStart, startAt);
    osc.frequency.exponentialRampToValueAtTime(fStart * 0.62, startAt + 0.018);

    const peak = isDownbeat ? 0.22 : 0.12;
    g.gain.setValueAtTime(0.0001, startAt);
    g.gain.linearRampToValueAtTime(peak, startAt + 0.0018);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.032);

    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(startAt + 0.04);
  }

  private scheduleTick(): void {
    if ((!this.isSynthPlaying && !this.isDemoActive) || !this.ctx || !this.activeLayout) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const horizon = now + SCHEDULE_AHEAD_SEC;
    const evs = this.activeLayout.events;
    const secPerTick = 60 / (Math.max(30, this.playTempoBpm) * Math.max(1, this.divisions));

    // 1. Schedule score-synced metronome clicks independently of note onsets
    while (this.nextBeatIdx < this.beatGrid.length) {
      const bt = this.beatGrid[this.nextBeatIdx];
      const btTime = this.tickToAudioTime(bt.absTick);
      if (btTime > horizon) break;
      if (this.metronomeEnabled && btTime >= now - 0.03) {
        this.playMetronomeClick(Math.max(now, btTime), bt.isDownbeat);
      }
      this.nextBeatIdx++;
    }

    // 2. Schedule note attacks with their real written durTick durations
    while (this.nextEventIdx < evs.length) {
      const ev = evs[this.nextEventIdx];
      const evTime = this.tickToAudioTime(ev.absTick);
      if (evTime > horizon) break;

      if (evTime >= now - 0.04) {
        const scheduledAt = Math.max(now + 0.004, evTime);
        const refs = ev.noteRefs.filter((r) => {
          if (r.isTiedContinuation) return false;
          if (this.handMode === 'rh') return r.staff === 1;
          if (this.handMode === 'lh') return r.staff === 2;
          return true;
        });

        const pitched: number[] = [];
        if (refs.length > 0) {
          for (const r of refs) {
            const durSec = Math.max(
              0.08,
              (r.durTick ?? ev.durationTicks) * secPerTick
            );
            this.playPianoNote(r.midi, scheduledAt, durSec, 0.56);
            pitched.push(r.midi);
          }
        }
        this.lastPlayedPitches = pitched;
      }

      this.nextEventIdx++;
    }

    // 3. Stop cleanly after the final event's written duration + gentle release
    if (this.nextEventIdx >= evs.length) {
      const endTime = this.tickToAudioTime(this.playEndTick) + 0.45;
      if (now >= endTime) {
        const finalEv = evs[evs.length - 1];
        this.stopPlaybackAndMic();
        if (finalEv) {
          this.onUpdate?.({
            snapshot: {
              eventIdx: evs.length - 1,
              measureIdx: finalEv.measureIdx,
              measureNum: finalEv.measureNum,
              confidence: 1,
              tempoFactor: 1,
              effectiveBpm: this.playTempoBpm,
              isListeningActive: false,
              isLocked: false,
              didRelocalize: false,
              matchedPitches: [],
              expectedPitches: finalEv.attackPitches,
              progress: 1,
            },
            rms: 0,
            noiseFloor: 0.002,
            topPitches: [],
            isMicActive: false,
            isDemoActive: false,
            isSynthPlaying: false,
          });
        }
      }
    }
  }

  /**
   * Starts hardware-clock lookahead playback:
   *  - feedFollower = true  => Live Acoustic Demo (synth feeds real AudioDsp + ScoreFollower)
   *  - feedFollower = false => Ultra-smooth synth playback synced directly to ctx.currentTime
   */
  startPlayback(
    startEventIdx: number,
    score: PianoScore,
    layout: ScoreLayout,
    tempoBpm: number,
    feedFollower: boolean
  ): void {
    this.stopAll();
    const ctx = this.ensureContext();
    this.activeLayout = layout;
    this.events = layout.events;
    this.divisions = score.divisions || 48;
    this.playTempoBpm = Math.max(30, Math.min(240, tempoBpm || score.tempoBpm || 96));
    this.bpm = this.playTempoBpm;
    this.beatGrid = computeBeatGrid(layout, this.divisions);

    this.ring.fill(0);
    this.ringWrite = 0;
    this.hopCounter = 0;
    this.dsp?.reset();

    const clampedIdx = Math.max(0, Math.min(Math.max(0, layout.events.length - 1), startEventIdx));
    this.follower.jumpTo(clampedIdx);
    this.lastPushedEventIdx = clampedIdx;
    this.lastPlayedPitches = [];

    this.recreatePlaybackBus();

    if (feedFollower && this.synthBus) {
      this.isDemoActive = true;
      this.isSynthPlaying = false;
      this.dsp?.setTuningProfile(null);
      this.attachProcessor(this.synthBus, false);
    } else {
      this.isSynthPlaying = true;
      this.isDemoActive = false;
    }

    const startEv = layout.events[clampedIdx];
    const startAbsTick = startEv ? startEv.absTick : 0;
    this.playStartTick = startAbsTick;
    this.playAnchorTick = startAbsTick;
    this.playAnchorAudioTime = ctx.currentTime + PLAYBACK_LEAD_IN_SEC;

    // Determine end tick across all events & measures
    let maxEnd = startAbsTick;
    for (const ev of layout.events) {
      maxEnd = Math.max(maxEnd, ev.absTick + ev.durationTicks);
      for (const r of ev.noteRefs) {
        if (r.durTick) maxEnd = Math.max(maxEnd, ev.absTick + r.durTick);
      }
    }
    this.playEndTick = maxEnd;

    this.nextEventIdx = clampedIdx;
    this.nextBeatIdx = this.beatGrid.findIndex((b) => b.absTick >= startAbsTick);
    if (this.nextBeatIdx < 0) this.nextBeatIdx = this.beatGrid.length;

    // Prime immediately so note 0 & beat 0 are scheduled with zero lag
    this.scheduleTick();
    this.schedulerTimer = window.setInterval(() => this.scheduleTick(), SCHEDULE_INTERVAL_MS);
  }

  /**
   * Seamlessly jump to a new event during active synth playback without stopping audio context.
   */
  seekPlayback(eventIdx: number, layout: ScoreLayout): void {
    if ((!this.isSynthPlaying && !this.isDemoActive) || !this.ctx || layout.events.length === 0) {
      this.follower.jumpTo(eventIdx);
      return;
    }
    const clamped = Math.max(0, Math.min(layout.events.length - 1, eventIdx));
    const ev = layout.events[clamped];
    this.activeLayout = layout;
    this.recreatePlaybackBus();
    this.playStartTick = ev.absTick;
    this.playAnchorTick = ev.absTick;
    this.playAnchorAudioTime = this.ctx.currentTime + 0.04;
    this.nextEventIdx = clamped;
    this.nextBeatIdx = this.beatGrid.findIndex((b) => b.absTick >= ev.absTick);
    if (this.nextBeatIdx < 0) this.nextBeatIdx = this.beatGrid.length;
    this.lastPushedEventIdx = clamped;
    this.follower.jumpTo(clamped);
    this.scheduleTick();
  }

  /**
   * Read the exact hardware-clock playback cursor at 60 fps inside requestAnimationFrame.
   */
  getPlaybackCursor(layout: ScoreLayout): PlaybackCursor {
    const evs = layout.events;
    if (!this.isSynthPlaying || !this.ctx || evs.length === 0) {
      return {
        active: false,
        currentTick: 0,
        eventIdx: 0,
        measureIdx: 0,
        measureNum: 1,
        scrollX: evs[0]?.x ?? 0,
        activePitches: [],
        finished: false,
      };
    }

    const now = this.ctx.currentTime;
    const rawTick = this.audioTimeToTick(now);
    const currentTick = Math.max(this.playStartTick, Math.min(this.playEndTick, rawTick));

    // Binary search last event with absTick <= currentTick
    let lo = 0;
    let hi = evs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (evs[mid].absTick <= currentTick) lo = mid;
      else hi = mid - 1;
    }

    const ev = evs[lo];
    if (lo !== this.lastPushedEventIdx) {
      this.lastPushedEventIdx = lo;
      this.follower.jumpTo(lo);
    }

    const finished = now >= this.tickToAudioTime(this.playEndTick) + 0.45;
    const scrollX = tickToWorldX(layout, currentTick);
    const activePitches =
      this.handMode === 'rh'
        ? ev.attackRh
        : this.handMode === 'lh'
        ? ev.attackLh
        : ev.attackPitches;

    return {
      active: true,
      currentTick,
      eventIdx: lo,
      measureIdx: ev.measureIdx,
      measureNum: ev.measureNum,
      scrollX,
      activePitches: activePitches.length > 0 ? activePitches : this.lastPlayedPitches,
      finished,
    };
  }

  private async tryAttachWebMidi(): Promise<void> {
    if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) return;
    try {
      this.midiAccess = await navigator.requestMIDIAccess();
      this.midiAccess.inputs.forEach((input) => {
        input.onmidimessage = (msg) => {
          const d = msg.data;
          if (!d || d.length < 3) return;
          const status = d[0] & 0xf0;
          const midi = d[1];
          const vel = d[2];
          if (status === 0x90 && vel > 0) {
            this.activeMidiNotes.add(midi);
            this.onMidiNoteOn(midi);
          } else if (status === 0x80 || (status === 0x90 && vel === 0)) {
            this.activeMidiNotes.delete(midi);
          }
        };
      });
    } catch {
      // Web MIDI unsupported on iOS Safari without WebMIDI browser
    }
  }

  private onMidiNoteOn(midi: number): void {
    const cur = this.follower.getCurrentIndex();
    for (let d = 0; d <= 3 && cur + d < this.events.length; d++) {
      const ev = this.events[cur + d];
      if (ev.attackPitches.includes(midi)) {
        const target = Math.min(this.events.length - 1, cur + d);
        this.follower.jumpTo(target);
        this.onUpdate?.({
          snapshot: {
            eventIdx: target,
            measureIdx: ev.measureIdx,
            measureNum: ev.measureNum,
            confidence: 1,
            tempoFactor: 1,
            effectiveBpm: this.bpm,
            isListeningActive: true,
            isLocked: true,
            didRelocalize: false,
            matchedPitches: Array.from(this.activeMidiNotes),
            expectedPitches: ev.attackPitches,
            progress: this.events.length > 1 ? target / (this.events.length - 1) : 1,
          },
          rms: 0.3,
          noiseFloor: 0.001,
          topPitches: Array.from(this.activeMidiNotes),
          isMicActive: this.isMicActive,
          isDemoActive: false,
          isSynthPlaying: false,
        });
        break;
      }
    }
  }

  private stopPlaybackAndMic(): void {
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.isDemoActive = false;
    this.isSynthPlaying = false;
    this.isMicActive = false;
    this.activeLayout = null;
    this.dsp?.setTuningProfile(this.tuningProfile);
    this.teardownPlaybackBus();

    if (this.processor) {
      try {
        this.processor.disconnect();
      } catch {
        // ignore
      }
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.zeroGain) {
      try {
        this.zeroGain.disconnect();
      } catch {
        // ignore
      }
      this.zeroGain = null;
    }
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // ignore
      }
      this.micSource = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      this.micStream = null;
    }
  }

  stopAll(): void {
    this.stopStandaloneTimer();
    this.standaloneMetroEnabled = false;
    this.stopPlaybackAndMic();
  }

  dispose(): void {
    this.stopAll();
    if (this.midiAccess) {
      this.midiAccess.inputs.forEach((input) => {
        input.onmidimessage = null;
      });
      this.midiAccess = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
