import assert from 'node:assert/strict';
import { AudioDsp, FFT_SIZE, midiToFreq } from '../src/lib/audioDsp.ts';
import { computeScoreLayout } from '../src/lib/engraver.ts';
import { ScoreFollower } from '../src/lib/scoreFollower.ts';

const SR = 44100;
const HOP = 1102;

function renderEventsPcm(events, opts = {}) {
  const {
    skipMeasures = new Set(),
    ampScale = 0.25,
    noteDur = 0.42,
    leadSec = 0.25,
  } = opts;

  const totalSec = leadSec + events.length * noteDur + 0.9;
  const pcm = new Float32Array(Math.ceil(totalSec * SR));

  events.forEach((ev, idx) => {
    if (skipMeasures.has(ev.measureIdx)) return;
    const s0 = Math.floor((leadSec + idx * noteDur) * SR);
    const s1 = Math.min(pcm.length, s0 + Math.floor(Math.max(0.55, noteDur * 1.6) * SR));
    const amp = ampScale / Math.sqrt(Math.max(1, ev.attackPitches.length));
    for (const midi of ev.attackPitches) {
      const f0 = midiToFreq(midi);
      const B = 0.00008 + 0.000018 * Math.pow(2, (midi - 60) / 18);
      for (let i = s0; i < s1; i++) {
        const dt = (i - s0) / SR;
        const env = Math.min(1, dt / 0.006) * Math.exp(-dt * 2.8);
        let sample = 0;
        for (let h = 1; h <= 4; h++) {
          const fh = h * f0 * Math.sqrt(1 + B * h * h);
          if (fh >= SR * 0.44) break;
          sample += Math.sin(2 * Math.PI * fh * dt) * Math.pow(0.6, h - 1);
        }
        pcm[i] += sample * env * amp;
      }
    }
  });

  // Light room floor
  for (let i = 0; i < pcm.length; i++) {
    const r = (Math.sin(i * 12.9898) * 43758.5453) % 1;
    pcm[i] += (r - 0.5) * 0.0015;
  }
  return { pcm, leadSec, noteDur };
}

function runFollower(events, pcm, mode, bpm = 120) {
  const dsp = new AudioDsp(SR, FFT_SIZE);
  const follower = new ScoreFollower();
  follower.load(events, bpm, 'both', mode);
  const buf = new Float32Array(FFT_SIZE);

  let maxEv = 0;
  let maxMeasure = 0;
  let didRelocalizeCount = 0;
  let maxRms = 0;

  for (let pos = 0; pos + HOP <= pcm.length; pos += HOP) {
    const end = pos + HOP;
    const start = Math.max(0, end - FFT_SIZE);
    buf.fill(0);
    buf.set(pcm.subarray(start, end), FFT_SIZE - (end - start));
    const frame = dsp.analyze(buf);
    if (frame.rms > maxRms) maxRms = frame.rms;
    const snap = follower.update(frame, HOP / SR);
    if (snap.eventIdx > maxEv) maxEv = snap.eventIdx;
    if (snap.measureNum > maxMeasure) maxMeasure = snap.measureNum;
    if (snap.didRelocalize) didRelocalizeCount++;
  }
  return { maxEv, maxMeasure, didRelocalizeCount, maxRms };
}

export async function runMissedMeasureTests() {
  console.log('\n=== Missed-Measure Recovery Tests (Flow, Soft Playing & Wait Mode) ===');

  // 4 distinct harmonic measures with 8 eighth-note events each (32 events total — far beyond the old +3 HMM window!)
  const makeMeasure = (n, midisRh, bassMidi) => {
    const notes = [];
    midisRh.forEach((m, i) => {
      notes.push([1, 1, i * 24, 24, m, 0, 4, null, 0]);
      if (i % 4 === 0) notes.push([2, 1, i * 24, 96, bassMidi, 0, 3, null, 0]);
    });
    return { n, key: 0, time: [4, 4], clefs: ['G2', 'F4'], notes, rests: [] };
  };

  const score = {
    id: 'missed-measure-test',
    title: 'Missed Measure Recovery',
    composer: 'Test',
    era: 'Test',
    form: 'Test',
    difficulty: 3,
    pianoYears: '3e année',
    tempoBpm: 120,
    divisions: 48,
    measures: [
      makeMeasure(1, [60, 64, 67, 72, 60, 64, 67, 72], 48), // C major (8 events)
      makeMeasure(2, [62, 65, 69, 74, 62, 65, 69, 74], 50), // D minor (8 events)
      makeMeasure(3, [64, 68, 71, 76, 64, 68, 71, 76], 52), // E major (8 events)
      makeMeasure(4, [65, 69, 72, 77, 65, 69, 72, 77], 53), // F major (8 events)
    ],
  };

  const layout = computeScoreLayout(score, 10);
  const events = layout.events;
  assert.equal(events.length, 32, 'Expected 32 events across 4 measures');

  // 1. Flow mode: entire Measure 2 (8 events) is completely unheard by the mic, player plays M1 -> M3 -> M4
  const r1 = runFollower(events, renderEventsPcm(events, { skipMeasures: new Set([1]) }).pcm, 'flow');
  assert.ok(r1.maxMeasure >= 4 && r1.maxEv >= 29, `Flow missed M2 got stuck at M${r1.maxMeasure} ev=${r1.maxEv}/31`);
  console.log(`  [Flow: silent M2 (8 ev skipped)] recovered -> reached M${r1.maxMeasure} ev=${r1.maxEv + 1}/32 (reloc=${r1.didRelocalizeCount}) OK`);

  // 2. Flow mode: entire Measure 1 is unheard (starts directly on M2!)
  const r2 = runFollower(events, renderEventsPcm(events, { skipMeasures: new Set([0]) }).pcm, 'flow');
  assert.ok(r2.maxMeasure >= 4 && r2.maxEv >= 29, `Flow missed M1 got stuck at M${r2.maxMeasure} ev=${r2.maxEv}/31`);
  console.log(`  [Flow: silent M1 (starts M2)   ] recovered -> reached M${r2.maxMeasure} ev=${r2.maxEv + 1}/32 (reloc=${r2.didRelocalizeCount}) OK`);

  // 3. Flow mode: VERY soft playing (rms ~0.015–0.022, below old 0.025 lockout!) with Measure 2 missed
  const r3 = runFollower(
    events,
    renderEventsPcm(events, { skipMeasures: new Set([1]), ampScale: 0.024 }).pcm,
    'flow'
  );
  assert.ok(r3.maxRms < 0.025, `Expected soft signal RMS < 0.025, got ${r3.maxRms.toFixed(4)}`);
  assert.ok(r3.maxMeasure >= 4 && r3.maxEv >= 29, `Flow soft missed M2 got stuck at M${r3.maxMeasure} ev=${r3.maxEv}/31 (rms=${r3.maxRms.toFixed(4)})`);
  console.log(`  [Flow: soft rms=${r3.maxRms.toFixed(3)} miss M2 ] recovered -> reached M${r3.maxMeasure} ev=${r3.maxEv + 1}/32 (reloc=${r3.didRelocalizeCount}) OK`);

  // 4. Wait mode: Measure 2 completely unheard -> must NOT deadlock, must unlock & finish M3 -> M4!
  const r4 = runFollower(events, renderEventsPcm(events, { skipMeasures: new Set([1]) }).pcm, 'wait');
  assert.ok(r4.maxMeasure >= 4 && r4.maxEv >= 29, `Wait mode missed M2 deadlocked at M${r4.maxMeasure} ev=${r4.maxEv}/31`);
  console.log(`  [Wait: silent M2 (8 ev skipped)] unlocked -> reached M${r4.maxMeasure} ev=${r4.maxEv + 1}/32 (reloc=${r4.didRelocalizeCount}) OK`);
}
