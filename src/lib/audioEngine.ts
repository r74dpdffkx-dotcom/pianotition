import type { FollowMode, HandMode, PianoScore, ScoreEvent } from '../types/score';
import { AudioDsp, FFT_SIZE, midiToFreq } from './audioDsp';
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

/**
 * Unified Web Audio engine supporting:
 *  1. Real-time acoustic microphone listening (AEC/NS/AGC disabled for piano fidelity)
 *  2. Built-in multi-harmonic Web Audio piano synthesizer (playback + metronome)
 *  3. Live Acoustic Demo mode: routes the piano synth output directly into the real
 *     AudioDsp + ScoreFollower pipeline so auto-scrolling can be tested end-to-end anywhere!
 *  4. Web MIDI API bonus input for digital pianos plugged into iPad/Mac/PC.
 */
export class PianoAudioEngine {
  private ctx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private zeroGain: GainNode | null = null;
  private synthBus: GainNode | null = null;
  private synthMaster: GainNode | null = null;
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
  private demoTimers: number[] = [];
  private midiAccess: MIDIAccess | null = null;
  private activeMidiNotes = new Set<number>();
  private events: ScoreEvent[] = [];
  private bpm = 96;
  private handMode: HandMode = 'both';
  private followMode: FollowMode = 'flow';
  private sensitivity = 1.0;
  private metronomeEnabled = false;
  private lastMetronomeBeat = -1;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AC();
      this.dsp = new AudioDsp(this.ctx.sampleRate, FFT_SIZE);
      this.dsp.setSensitivity(this.sensitivity);
      this.hopSamples = Math.max(512, Math.round(this.ctx.sampleRate * 0.025));

      this.synthBus = this.ctx.createGain();
      this.synthBus.gain.value = 0.85;
      this.synthMaster = this.ctx.createGain();
      this.synthMaster.gain.value = 0.72;
      this.synthBus.connect(this.synthMaster);
      this.synthMaster.connect(this.ctx.destination);
    }
    if (this.ctx.state !== 'running') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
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

  updateLiveOptions(handMode: HandMode, followMode: FollowMode, sensitivity: number, metronomeEnabled: boolean): void {
    this.handMode = handMode;
    this.followMode = followMode;
    this.sensitivity = sensitivity;
    this.metronomeEnabled = metronomeEnabled;
    this.follower.setOptions(handMode, followMode);
    if (this.dsp) this.dsp.setSensitivity(sensitivity);
  }

  jumpTo(eventIdx: number): void {
    this.follower.jumpTo(eventIdx);
  }

  async startMicrophone(): Promise<{ ok: boolean; error?: string }> {
    this.stopAll();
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
      this.dsp?.reset();
      this.attachProcessor(this.micSource, false);
      this.isMicActive = true;
      void this.tryAttachWebMidi();
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/denied|permission/i.test(msg)) {
        return { ok: false, error: 'Autorisez l’accès au microphone dans Safari / Réglages pour activer le défilement automatique.' };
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
      // Write into circular buffer
      for (let i = 0; i < input.length; i++) {
        this.ring[this.ringWrite] = input[i];
        this.ringWrite = (this.ringWrite + 1) & (FFT_SIZE - 1);
      }
      this.hopCounter += input.length;
      if (this.hopCounter >= this.hopSamples && this.dsp) {
        const dtSec = this.hopCounter / ctx.sampleRate;
        this.hopCounter = 0;
        // Linearize circular buffer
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
      // Muted GainNode sink guarantees iOS Safari never bleeds mic input to speaker
      const zero = ctx.createGain();
      zero.gain.value = 0;
      proc.connect(zero);
      zero.connect(ctx.destination);
      this.zeroGain = zero;
    }
    this.processor = proc;
  }

  private playPianoNote(midi: number, startAt: number, durSec: number, velocity = 0.55): void {
    const ctx = this.ctx;
    const bus = this.synthBus;
    if (!ctx || !bus) return;
    const freq = midiToFreq(midi);
    const decay = Math.max(0.35, Math.min(3.2, durSec * 1.45 + 0.45));
    const gain = ctx.createGain();
    const peak = velocity * (midi < 48 ? 0.24 : midi < 72 ? 0.2 : 0.16);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.linearRampToValueAtTime(peak, startAt + 0.009);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * 0.42), startAt + Math.min(0.28, decay * 0.35));
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + decay);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(8500, freq * 8), startAt);
    filter.frequency.exponentialRampToValueAtTime(Math.min(2800, Math.max(420, freq * 2.4)), startAt + decay);

    // 3 rich harmonics for authentic piano timbre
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

    osc1.start(startAt);
    osc2.start(startAt);
    osc3.start(startAt);
    const stopAt = startAt + decay + 0.05;
    osc1.stop(stopAt);
    osc2.stop(stopAt);
    osc3.stop(stopAt);
  }

  private playMetronomeClick(startAt: number, isDownbeat: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(isDownbeat ? 1120 : 840, startAt);
    g.gain.setValueAtTime(0.0001, startAt);
    g.gain.linearRampToValueAtTime(isDownbeat ? 0.16 : 0.09, startAt + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.055);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(startAt + 0.065);
  }

  /**
   * Starts Live Acoustic Demo mode (synth feeds the REAL AudioDsp + ScoreFollower!)
   * or regular synth playback (`feedFollower = false`).
   */
  startPlayback(startEventIdx: number, score: PianoScore, tempoBpm: number, feedFollower: boolean): void {
    this.stopAll();
    const ctx = this.ensureContext();
    this.ring.fill(0);
    this.ringWrite = 0;
    this.hopCounter = 0;
    this.dsp?.reset();
    this.follower.jumpTo(startEventIdx);
    this.lastMetronomeBeat = -1;

    if (feedFollower && this.synthBus) {
      this.isDemoActive = true;
      this.isSynthPlaying = false;
      this.attachProcessor(this.synthBus, false);
    } else {
      this.isSynthPlaying = true;
      this.isDemoActive = false;
    }

    const baseBpm = Math.max(30, score.tempoBpm || 96);
    const rateScale = baseBpm / Math.max(30, tempoBpm);
    const t0 = performance.now();
    let idx = startEventIdx;
    const div = score.divisions || 48;

    const scheduleNext = () => {
      if (!this.isDemoActive && !this.isSynthPlaying) return;
      if (idx >= this.events.length) {
        this.stopAll();
        return;
      }
      const ev = this.events[idx];
      const nowAudio = ctx.currentTime + 0.03;
      const durSec = Math.max(0.09, ev.expectedSec * rateScale);
      const pitches =
        this.handMode === 'rh'
          ? ev.attackRh.length ? ev.attackRh : ev.attackPitches
          : this.handMode === 'lh'
          ? ev.attackLh.length ? ev.attackLh : ev.attackPitches
          : ev.attackPitches;

      for (const m of pitches) {
        this.playPianoNote(m, nowAudio, durSec, 0.56);
      }

      if (this.metronomeEnabled) {
        const beat = Math.floor(ev.tickInMeasure / div);
        const key = ev.measureIdx * 16 + beat;
        if (key !== this.lastMetronomeBeat) {
          this.lastMetronomeBeat = key;
          this.playMetronomeClick(nowAudio, beat === 0);
        }
      }

      if (!feedFollower) {
        this.follower.jumpTo(idx);
        this.onUpdate?.({
          snapshot: {
            eventIdx: idx,
            measureIdx: ev.measureIdx,
            measureNum: ev.measureNum,
            confidence: 1,
            tempoFactor: tempoBpm / baseBpm,
            effectiveBpm: tempoBpm,
            isListeningActive: true,
            isLocked: true,
            didRelocalize: false,
            matchedPitches: pitches,
            expectedPitches: pitches,
            progress: this.events.length > 1 ? idx / (this.events.length - 1) : 1,
          },
          rms: 0.25,
          noiseFloor: 0.002,
          topPitches: pitches,
          isMicActive: false,
          isDemoActive: false,
          isSynthPlaying: true,
        });
      }

      idx++;
      const delayMs = Math.max(55, Math.round(durSec * 1000));
      void t0;
      const tid = window.setTimeout(scheduleNext, delayMs);
      this.demoTimers.push(tid);
    };

    scheduleNext();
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

  stopAll(): void {
    for (const id of this.demoTimers) window.clearTimeout(id);
    this.demoTimers = [];
    this.isDemoActive = false;
    this.isSynthPlaying = false;
    this.isMicActive = false;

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
