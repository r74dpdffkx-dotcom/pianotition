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

  // Helper to render an arbitrary played sequence of steps ({ pitches, dur?, tag? })
  const renderSequence = (steps, { ampScale = 0.25, noteDur = 0.42, leadSec = 0.25 } = {}) => {
    const timeline = [];
    let t = leadSec;
    for (const st of steps) {
      const dur = st.dur ?? noteDur;
      timeline.push({ ...st, startSec: t, endSec: t + dur, dur });
      t += dur;
    }
    const pcm = new Float32Array(Math.ceil((t + 0.8) * SR));
    for (const item of timeline) {
      if (!item.pitches || item.pitches.length === 0) continue;
      const s0 = Math.floor(item.startSec * SR);
      const s1 = Math.min(pcm.length, s0 + Math.floor(Math.max(0.52, item.dur * 1.55) * SR));
      const amp = ampScale / Math.sqrt(Math.max(1, item.pitches.length));
      for (const midi of item.pitches) {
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
    }
    for (let i = 0; i < pcm.length; i++) {
      const r = (Math.sin(i * 12.9898) * 43758.5453) % 1;
      pcm[i] += (r - 0.5) * 0.0015;
    }
    return { pcm, timeline };
  };

  const traceSequence = (seq, mode, bpm = 120) => {
    const dsp = new AudioDsp(SR, FFT_SIZE);
    const follower = new ScoreFollower();
    follower.load(events, bpm, 'both', mode);
    const buf = new Float32Array(FFT_SIZE);
    const trace = [];
    for (let pos = 0; pos + HOP <= seq.pcm.length; pos += HOP) {
      const end = pos + HOP;
      const start = Math.max(0, end - FFT_SIZE);
      buf.fill(0);
      buf.set(seq.pcm.subarray(start, end), FFT_SIZE - (end - start));
      const frame = dsp.analyze(buf);
      const snap = follower.update(frame, HOP / SR);
      const tSec = end / SR;
      const seg = seq.timeline.find((x) => tSec >= x.startSec && tSec < x.endSec);
      trace.push({ tSec, tag: seg?.tag || '', eventIdx: snap.eventIdx, measureNum: snap.measureNum, didRelocalize: snap.didRelocalize });
    }
    return trace;
  };

  const evSteps = (from, to, tag = '') => {
    const arr = [];
    for (let i = from; i <= to; i++) arr.push({ pitches: events[i].attackPitches, tag: tag || `ev${i}` });
    return arr;
  };

  // 5. Anti-false-skip (Flow mode): strike ONE strong chord on ev 3 matching M3 beat 1 (ev 16), then continue M1->M4
  const seqSkipFlow = renderSequence([
    ...evSteps(0, 2, 'pre'),
    { pitches: events[16].attackPitches, tag: 'wrong_m3' },
    ...evSteps(4, 15, 'm1_m2'),
    ...evSteps(16, 31, 'm3_m4'),
  ]);
  const trSkipFlow = traceSequence(seqSkipFlow, 'flow');
  const duringSkipFlow = trSkipFlow.filter((x) => x.tag === 'wrong_m3' || x.tag === 'm1_m2');
  const prematureFlowMax = Math.max(0, ...duringSkipFlow.filter((x) => x.tag === 'wrong_m3').map((x) => x.eventIdx));
  const endFlowMax = Math.max(0, ...trSkipFlow.map((x) => x.eventIdx));
  assert.ok(prematureFlowMax < 16, `Flow falsely skipped to M3 on single wrong chord (max=${prematureFlowMax})`);
  assert.ok(endFlowMax >= 29, `Flow failed to reach M4 after stray wrong chord (max=${endFlowMax}/31)`);
  console.log(`  [Flow: anti-false-skip on M3   ] stayed at ev<=${prematureFlowMax} on wrong chord -> finished ev=${endFlowMax + 1}/32 OK`);

  // 6. Anti-false-skip (Wait mode): single wrong chord matching M3 beat 1 while waiting on ev 3
  const seqSkipWait = renderSequence([
    ...evSteps(0, 2, 'pre'),
    { pitches: events[16].attackPitches, tag: 'wrong_m3' },
    ...evSteps(3, 31, 'rest'),
  ]);
  const trSkipWait = traceSequence(seqSkipWait, 'wait');
  const wrongWaitMax = Math.max(0, ...trSkipWait.filter((x) => x.tag === 'wrong_m3').map((x) => x.eventIdx));
  const endWaitMax = Math.max(0, ...trSkipWait.map((x) => x.eventIdx));
  assert.ok(wrongWaitMax <= 4, `Wait mode falsely jumped past ev 4 on wrong M3 chord (max=${wrongWaitMax})`);
  assert.ok(endWaitMax >= 29, `Wait mode failed to finish after wrong chord (max=${endWaitMax}/31)`);
  console.log(`  [Wait: anti-false-skip on M3   ] stayed at ev<=${wrongWaitMax} on wrong chord -> finished ev=${endWaitMax + 1}/32 OK`);

  // Distinct melodic phrases (non-repeating half-measures & distinct beat-1 / beat-3 basses) for backtrack tests 7-9
  const makeMelodicMeasure = (n, midisRh, bassMidi) => {
    const notes = [];
    midisRh.forEach((m, i) => {
      notes.push([1, 1, i * 24, 24, m, 0, 4, null, 0]);
      if (i === 0) notes.push([2, 1, 0, 96, bassMidi, 0, 3, null, 0]);
      if (i === 4) notes.push([2, 1, 96, 96, bassMidi - 5, 0, 3, null, 0]);
    });
    return { n, key: 0, time: [4, 4], clefs: ['G2', 'F4'], notes, rests: [] };
  };
  const scoreBack = {
    id: 'backtrack-test',
    title: 'Backtrack Recovery',
    composer: 'Test',
    era: 'Test',
    form: 'Test',
    difficulty: 3,
    pianoYears: '3e année',
    tempoBpm: 120,
    divisions: 48,
    measures: [
      makeMelodicMeasure(1, [60, 62, 64, 65, 67, 69, 71, 72], 48),
      makeMelodicMeasure(2, [62, 64, 65, 67, 69, 71, 72, 74], 50),
      makeMelodicMeasure(3, [64, 66, 68, 69, 71, 73, 75, 76], 52),
      makeMelodicMeasure(4, [65, 67, 69, 70, 72, 74, 76, 77], 53),
    ],
  };
  const backEvents = computeScoreLayout(scoreBack, 10).events;
  assert.equal(backEvents.length, 32, 'Expected 32 melodic backtrack events');

  const traceBackSeq = (seq, mode, bpm = 120) => {
    const dsp = new AudioDsp(SR, FFT_SIZE);
    const follower = new ScoreFollower();
    follower.load(backEvents, bpm, 'both', mode);
    const buf = new Float32Array(FFT_SIZE);
    const trace = [];
    for (let pos = 0; pos + HOP <= seq.pcm.length; pos += HOP) {
      const end = pos + HOP;
      const start = Math.max(0, end - FFT_SIZE);
      buf.fill(0);
      buf.set(seq.pcm.subarray(start, end), FFT_SIZE - (end - start));
      const frame = dsp.analyze(buf);
      const snap = follower.update(frame, HOP / SR);
      const tSec = end / SR;
      const seg = seq.timeline.find((x) => tSec >= x.startSec && tSec < x.endSec);
      trace.push({ tSec, tag: seg?.tag || '', eventIdx: snap.eventIdx, measureNum: snap.measureNum, didRelocalize: snap.didRelocalize });
    }
    return trace;
  };
  const bSteps = (from, to, tag = '') => {
    const arr = [];
    for (let i = from; i <= to; i++) arr.push({ pitches: backEvents[i].attackPitches, tag: tag || `ev${i}` });
    return arr;
  };

  // 7. Mistake + 1-note backtrack (Flow mode): play M1 + M2(8..10), hit wrong chord [61, 70], return to ev 8 -> replay 8..31
  const seqBack1 = renderSequence([
    ...bSteps(0, 10, 'pre'),
    { pitches: [61, 70], tag: 'mistake' }, // C#4 / Bb4 (dissonant, not in ev 11)
    ...bSteps(8, 8, 'back_ev8'),
    ...bSteps(9, 31, 'replay'),
  ]);
  const trBack1 = traceBackSeq(seqBack1, 'flow');
  const backWindow1 = trBack1.filter((x) => x.tag === 'back_ev8');
  const minAfterBack1 = Math.min(...backWindow1.map((x) => x.eventIdx));
  const endBack1 = Math.max(...trBack1.map((x) => x.eventIdx));
  assert.ok(minAfterBack1 <= 8, `Flow did not return to ev 8 after mistake (min=${minAfterBack1})`);
  assert.ok(endBack1 >= 29, `Flow failed to reach M4 after 1-note backtrack (end=${endBack1}/31)`);
  console.log(`  [Flow: mistake -> back 1 note  ] returned to ev=${minAfterBack1} (target 8) -> finished ev=${endBack1 + 1}/32 OK`);

  // 8. Pause + 1-note backtrack (Flow mode): play M1 + M2(8..11), pause 0.30s, return to ev 9 -> replay 9..31
  const seqPauseBack = renderSequence([
    ...bSteps(0, 11, 'pre'),
    { pitches: [], dur: 0.30, tag: 'pause' },
    ...bSteps(9, 9, 'back_ev9'),
    ...bSteps(10, 31, 'replay'),
  ]);
  const trPauseBack = traceBackSeq(seqPauseBack, 'flow');
  const minAfterPauseBack = Math.min(...trPauseBack.filter((x) => x.tag === 'back_ev9').map((x) => x.eventIdx));
  const endPauseBack = Math.max(...trPauseBack.map((x) => x.eventIdx));
  assert.ok(minAfterPauseBack <= 9, `Flow did not return to ev 9 after pause (min=${minAfterPauseBack})`);
  assert.ok(endPauseBack >= 29, `Flow failed to reach M4 after pause backtrack (end=${endPauseBack}/31)`);
  console.log(`  [Flow: pause -> back to ev 9   ] returned to ev=${minAfterPauseBack} (target 9) -> finished ev=${endPauseBack + 1}/32 OK`);

  // 9. Seamless 2-note backtrack without pause (Flow & Wait): play M1 + M2 + M3(16..18), restart M2(8..15) -> M3 -> M4
  const seqSeamlessBack = renderSequence([
    ...bSteps(0, 18, 'pre'),
    ...bSteps(8, 15, 'restart_m2'),
    ...bSteps(16, 31, 'finish'),
  ]);
  const trBackFlow = traceBackSeq(seqSeamlessBack, 'flow');
  const backM2Flow = trBackFlow.filter((x) => x.tag === 'restart_m2');
  const minBackFlow = Math.min(...backM2Flow.map((x) => x.eventIdx));
  const endBackFlow = Math.max(...trBackFlow.map((x) => x.eventIdx));
  assert.ok(
    minBackFlow <= 10 && backM2Flow.some((x) => x.measureNum === 2),
    `Flow failed seamless backtrack into M2 (min=${minBackFlow})`
  );
  assert.ok(endBackFlow >= 29, `Flow failed to finish after seamless M2 restart (end=${endBackFlow}/31)`);
  console.log(`  [Flow: seamless M2 restart     ] returned to ev=${minBackFlow} (M2) -> finished ev=${endBackFlow + 1}/32 OK`);

  const trBackWait = traceBackSeq(seqSeamlessBack, 'wait');
  const backM2Wait = trBackWait.filter((x) => x.tag === 'restart_m2');
  const minBackWait = Math.min(...backM2Wait.map((x) => x.eventIdx));
  const endBackWait = Math.max(...trBackWait.map((x) => x.eventIdx));
  assert.ok(
    minBackWait <= 10 && backM2Wait.some((x) => x.measureNum === 2),
    `Wait failed seamless backtrack into M2 (min=${minBackWait})`
  );
  assert.ok(endBackWait >= 29, `Wait failed to finish after seamless M2 restart (end=${endBackWait}/31)`);
  console.log(`  [Wait: seamless M2 restart     ] returned to ev=${minBackWait} (M2) -> finished ev=${endBackWait + 1}/32 OK`);
}
