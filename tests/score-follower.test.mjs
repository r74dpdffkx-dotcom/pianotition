import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { AudioDsp, FFT_SIZE, midiToFreq } from '../src/lib/audioDsp.ts';
import { ScoreFollower } from '../src/lib/scoreFollower.ts';
import { computeScoreLayout } from '../src/lib/engraver.ts';
import { getStaffSpacePx } from '../src/lib/a4Calibration.ts';

const SAMPLE_RATE = 44100;
const HOP = 1102; // ~25 ms

function seededRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

/**
 * Synthesize realistic acoustic piano PCM audio for a score's events, including:
 *  - multi-harmonic overtones with piano string inharmonicity
 *  - hammer strike transient
 *  - sustain pedal ringing (~1.3s tail overlap)
 *  - gentle rubato (+/- 25%)
 *  - intentionally missed notes (~8%)
 *  - intentionally wrong notes (~5%)
 *  - a 3-second silent pause in the middle to verify zero drift!
 *  - ambient room noise (~18 dB SNR)
 */
function synthesizePianoTest(events, seed = 42, maxEvents = 48) {
  const rand = seededRand(seed);
  const chosen = events.slice(0, Math.min(events.length, maxEvents));
  const pauseAt = Math.floor(chosen.length * 0.5);
  const pauseDur = 3.0; // seconds of silence

  // Schedule each event with rubato
  const timeline = [];
  let t = 0.25;
  for (let i = 0; i < chosen.length; i++) {
    if (i === pauseAt) {
      timeline.push({ kind: 'pause', startSec: t, endSec: t + pauseDur, eventIdx: i - 1 });
      t += pauseDur;
    }
    const ev = chosen[i];
    const rubato = 1.0 + 0.22 * Math.sin((i / 7.5) * Math.PI);
    const dur = Math.max(0.18, Math.min(0.85, ev.expectedSec * rubato));
    const omit = i > 2 && i < chosen.length - 3 && rand() < 0.08;
    const wrong = !omit && i > 2 && i < chosen.length - 3 && rand() < 0.05;
    let pitches = [...ev.attackPitches];
    if (omit && pitches.length > 0) {
      pitches = [];
    } else if (wrong && pitches.length > 0) {
      pitches[0] = Math.min(108, Math.max(21, pitches[0] + (rand() < 0.5 ? 1 : -1)));
    }
    timeline.push({
      kind: 'event',
      eventIdx: i,
      startSec: t,
      endSec: t + dur,
      durSec: dur,
      pitches,
      omitted: omit,
      wrong,
    });
    t += dur;
  }

  const totalSec = t + 0.6;
  const totalSamples = Math.ceil(totalSec * SAMPLE_RATE);
  const pcm = new Float32Array(totalSamples);

  // Render notes with sustain pedal resonance (tail lasts up to 1.35s)
  for (const item of timeline) {
    if (item.kind !== 'event' || item.pitches.length === 0) continue;
    const s0 = Math.floor(item.startSec * SAMPLE_RATE);
    const noteLenSec = Math.min(1.35, Math.max(0.55, item.durSec * 1.9));
    const s1 = Math.min(totalSamples, s0 + Math.floor(noteLenSec * SAMPLE_RATE));
    const ampPerNote = 0.28 / Math.sqrt(item.pitches.length);
    for (const midi of item.pitches) {
      const f0 = midiToFreq(midi);
      const B = 0.00008 + 0.000018 * Math.pow(2, (midi - 60) / 18);
      const harms = midi < 48 ? 5 : midi < 72 ? 4 : 3;
      const tau = midi < 48 ? 0.95 : 0.6;
      for (let s = s0; s < s1; s++) {
        const dt = (s - s0) / SAMPLE_RATE;
        const atk = dt < 0.006 ? dt / 0.006 : 1.0;
        const env = atk * Math.exp(-dt / tau);
        let sample = 0;
        for (let h = 1; h <= harms; h++) {
          const fh = h * f0 * Math.sqrt(1 + B * h * h);
          if (fh >= SAMPLE_RATE * 0.44) break;
          sample += Math.sin(2 * Math.PI * fh * dt) * Math.pow(0.58, h - 1) * Math.exp(-dt * (h - 1) * 1.1);
        }
        pcm[s] += sample * env * ampPerNote;
      }
    }
  }

  // Add realistic soft ambient room noise (~18 dB SNR)
  for (let s = 0; s < totalSamples; s++) {
    pcm[s] += (rand() * 2 - 1) * 0.004;
  }

  return { pcm, timeline, chosenCount: chosen.length, pauseStart: timeline.find((x) => x.kind === 'pause') };
}

function loadScoreFromPack(id, idxMap, packsDir, shardFds) {
  const [shardIdx, off, len] = idxMap[id];
  if (!shardFds.has(shardIdx)) {
    const file = path.join(packsDir, `p${String(shardIdx).padStart(2, '0')}.pack`);
    shardFds.set(shardIdx, fs.openSync(file, 'r'));
  }
  const fd = shardFds.get(shardIdx);
  const buf = Buffer.allocUnsafe(len);
  fs.readSync(fd, buf, 0, len, off);
  return JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
}

export async function runScoreFollowerTests() {
  console.log('\n=== Acoustic Score-Follower Benchmark (Real Corpus + Realistic Piano PCM) ===');
  const dataDir = path.resolve(process.cwd(), 'public', 'data');
  const packsDir = path.join(dataDir, 'packs');
  const cat = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dataDir, 'catalog.json.gz'))).toString('utf8'));
  const idxDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'scores.idx.json'), 'utf8'));
  const idxMap = idxDoc.entries;
  const shardFds = new Map();

  // Pick 6 diverse iconic scores from the real pack
  const finders = [
    ['Bach WTC I Prélude 1', (s) => /bach/i.test(s.composer) && /846/i.test(s.catalogNum || '') && /prel/i.test(s.title)],
    ['Mozart Sonate', (s) => /mozart/i.test(s.composer) && s.measures >= 16 && /545|331|330|311/.test(`${s.title} ${s.catalogNum}`)],
    ['Beethoven Sonate', (s) => /beethoven/i.test(s.composer) && /27.*2|13|49|14/.test(`${s.title} ${s.catalogNum}`) && s.measures >= 16],
    ['Chopin Prélude/Mazurka', (s) => /chopin/i.test(s.composer) && s.measures >= 16 && s.difficulty <= 5],
    ['Satie / Débutant', (s) => /satie/i.test(s.composer) || s.difficulty === 2],
    ['Joplin / Rag', (s) => /joplin/i.test(s.composer) && s.measures >= 16],
  ];

  const selected = [];
  const used = new Set();
  for (const [label, fn] of finders) {
    const hit = cat.scores.find((s) => !used.has(s.id) && fn(s));
    if (hit) {
      used.add(hit.id);
      selected.push({ label, entry: hit });
    }
  }
  assert.ok(selected.length >= 5, `Expected at least 5 diverse scores, found ${selected.length}`);

  const dsp = new AudioDsp(SAMPLE_RATE, FFT_SIZE);
  const follower = new ScoreFollower();
  const iPhonePxPerMm = 460 / 3 / 25.4;
  const sp = getStaffSpacePx(iPhonePxPerMm, 1.0);

  let allPass = true;
  const summaryRows = [];
  const within2Values = [];

  for (let si = 0; si < selected.length; si++) {
    const { label, entry } = selected[si];
    const score = loadScoreFromPack(entry.id, idxMap, packsDir, shardFds);
    const layout = computeScoreLayout(score, sp);
    assert.ok(layout.events.length >= 16, `${label}: too few events`);

    const synth = synthesizePianoTest(layout.events, 100 + si * 37, 40);
    dsp.reset();
    follower.load(layout.events, score.tempoBpm, 'both', 'flow');

    const errors = [];
    let pauseDrift = 0;
    let pauseStartIdx = -1;
    let maxReached = 0;
    const windowBuf = new Float32Array(FFT_SIZE);

    for (let pos = 0; pos + HOP <= synth.pcm.length; pos += HOP) {
      const end = pos + HOP;
      const start = Math.max(0, end - FFT_SIZE);
      windowBuf.fill(0);
      windowBuf.set(synth.pcm.subarray(start, end), FFT_SIZE - (end - start));

      const frame = dsp.analyze(windowBuf);
      const snap = follower.update(frame, HOP / SAMPLE_RATE);
      const tSec = end / SAMPLE_RATE;
      if (snap.eventIdx > maxReached) maxReached = snap.eventIdx;

      // Locate ground-truth active timeline segment
      const active = synth.timeline.find((x) => tSec >= x.startSec && tSec < x.endSec);
      if (active?.kind === 'pause') {
        // Measure strictly after first 0.6s of silence (after pedal settles)
        if (tSec >= active.startSec + 0.6) {
          if (pauseStartIdx < 0) pauseStartIdx = snap.eventIdx;
          pauseDrift = Math.max(pauseDrift, Math.abs(snap.eventIdx - pauseStartIdx));
        }
      } else if (active?.kind === 'event' && tSec >= active.startSec + 0.08) {
        errors.push(Math.abs(snap.eventIdx - active.eventIdx));
      }
    }

    errors.sort((a, b) => a - b);
    const medianErr = errors[Math.floor(errors.length / 2)] ?? 99;
    const within2 = errors.filter((e) => e <= 2).length / Math.max(1, errors.length);
    const within3 = errors.filter((e) => e <= 3).length / Math.max(1, errors.length);
    const reachRatio = maxReached / Math.max(1, synth.chosenCount - 1);

    // Check look-ahead invariant on iPhone 15 landscape (844 px wide, anchor 0.24 => 641 px ahead)
    const screenW = 844;
    const aheadPx = screenW * (1 - 0.24);
    const midEv = layout.events[Math.min(5, layout.events.length - 1)];
    const notesAhead = layout.events.filter((ev) => ev.x > midEv.x && ev.x <= midEv.x + aheadPx).length;

    summaryRows.push({
      label,
      title: entry.title.slice(0, 32),
      events: synth.chosenCount,
      medErr: medianErr,
      w2: (within2 * 100).toFixed(1) + '%',
      w3: (within3 * 100).toFixed(1) + '%',
      reach: (reachRatio * 100).toFixed(1) + '%',
      pauseDrift,
      notesAhead,
    });
    console.log(
      `  [${label.padEnd(22)}] medErr=${medianErr} | <=2ev=${(within2 * 100).toFixed(1)}% | reach=${(reachRatio * 100).toFixed(1)}% | pauseDrift=${pauseDrift} | notesAhead=${notesAhead}`
    );

    within2Values.push(within2);
    if (medianErr > 1 || within3 < 0.90 || reachRatio < 0.95 || reachRatio > 1.08 || pauseDrift > 0 || notesAhead < 4) {
      allPass = false;
    }
  }

  const meanWithin2 = within2Values.reduce((a, b) => a + b, 0) / Math.max(1, within2Values.length);
  const countWithin2Pass = within2Values.filter((v) => v >= 0.90).length;
  console.log(
    `  [GLOBAL SUMMARY        ] mean<=2ev=${(meanWithin2 * 100).toFixed(1)}% | pieces>=90%=${countWithin2Pass}/${within2Values.length}`
  );
  if (meanWithin2 < 0.92 || countWithin2Pass < Math.min(5, within2Values.length)) {
    allPass = false;
  }

  for (const fd of shardFds.values()) fs.closeSync(fd);
  return { allPass, summaryRows };
}
