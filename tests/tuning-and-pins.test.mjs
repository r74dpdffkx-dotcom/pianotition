import assert from 'node:assert/strict';
import { AudioDsp, FFT_SIZE } from '../src/lib/audioDsp.ts';
import { computeScoreLayout } from '../src/lib/engraver.ts';
import {
  buildA4OnlyProfile,
  buildProfileFromPoints,
  centsBetween,
  equalTempFreq,
  getKeyCentsOffset,
  getKeyFreqHz,
  pianoInharmonicity,
  PitchEstimator,
  recommendTolerance,
  StabilityTracker,
  TUNING_FFT_SIZE,
} from '../src/lib/pianoTuning.ts';
import { ScoreFollower } from '../src/lib/scoreFollower.ts';

const SR = 44100;

function synthTone(freqHz, midi, durSec = 0.5, sr = SR, rolloffBass = false) {
  const n = Math.floor(durSec * sr);
  const out = new Float32Array(n);
  const B = pianoInharmonicity(midi);
  const maxH = midi < 45 ? 5 : midi < 72 ? 4 : 3;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = Math.min(1, t / 0.008) * Math.exp(-t * 1.4);
    let s = 0;
    for (let h = 1; h <= maxH; h++) {
      const fh = h * freqHz * Math.sqrt(1 + B * h * h);
      if (fh >= sr * 0.44) break;
      // Simulate iPhone mic bass roll-off if requested
      const hGain = rolloffBass && h === 1 && midi <= 40 ? 0.12 : Math.pow(0.62, h - 1);
      s += Math.sin(2 * Math.PI * fh * t) * hGain;
    }
    // Slight ambient room noise
    const noise = (Math.sin(i * 12.9898) * 43758.5453) % 1;
    out[i] = env * 0.28 * s + (noise - 0.5) * 0.002;
  }
  return out;
}

function runFollowerOnScore(layout, sr, detuneFn, tuningProfile) {
  const hop = Math.round(sr * 0.025);
  const evs = layout.events;
  const totalSec = evs.length * 0.42 + 1.0;
  const pcm = new Float32Array(Math.ceil(totalSec * sr));

  evs.forEach((ev, idx) => {
    const s0 = Math.floor((0.2 + idx * 0.42) * sr);
    const s1 = Math.min(pcm.length, s0 + Math.floor(0.75 * sr));
    for (const midi of ev.attackPitches) {
      const cents = detuneFn(midi);
      const f0 = 440 * Math.pow(2, (midi - 69 + cents / 100) / 12);
      const B = pianoInharmonicity(midi);
      const maxH = midi < 48 ? 5 : midi < 72 ? 4 : 3;
      const amp = 0.25 / Math.sqrt(Math.max(1, ev.attackPitches.length));
      for (let i = s0; i < s1; i++) {
        const dt = (i - s0) / sr;
        const env = Math.min(1, dt / 0.006) * Math.exp(-dt * 2.2);
        let sample = 0;
        for (let h = 1; h <= maxH; h++) {
          const fh = h * f0 * Math.sqrt(1 + B * h * h);
          if (fh >= sr * 0.44) break;
          sample += Math.sin(2 * Math.PI * fh * dt) * Math.pow(0.6, h - 1);
        }
        pcm[i] += sample * env * amp;
      }
    }
  });

  const dsp = new AudioDsp(sr, FFT_SIZE, tuningProfile);
  const follower = new ScoreFollower();
  follower.load(evs, 120, 'both', 'flow');

  const buf = new Float32Array(FFT_SIZE);
  let within2 = 0;
  let totalChecks = 0;
  let maxEv = 0;

  for (let pos = 0; pos + hop <= pcm.length; pos += hop) {
    const end = pos + hop;
    const start = Math.max(0, end - FFT_SIZE);
    buf.fill(0);
    buf.set(pcm.subarray(start, end), FFT_SIZE - (end - start));
    const snap = follower.update(dsp.analyze(buf), hop / sr);
    if (snap.eventIdx > maxEv) maxEv = snap.eventIdx;

    const tSec = end / sr;
    if (tSec >= 0.3 && tSec <= 0.2 + evs.length * 0.42) {
      const trueEv = Math.min(evs.length - 1, Math.max(0, Math.floor((tSec - 0.2) / 0.42)));
      totalChecks++;
      if (Math.abs(snap.eventIdx - trueEv) <= 2) within2++;
    }
  }
  return { w2: totalChecks > 0 ? within2 / totalChecks : 0, maxEv, totalEvs: evs.length };
}

export async function runTuningTests() {
  console.log('\n=== Piano Tuning Calibration & Detuned Score-Follower Tests ===');

  // 1. Curve interpolation & tolerance recommendation
  const prof = buildProfileFromPoints([
    { midi: 36, cents: -50, freqHz: equalTempFreq(36, 440) * Math.pow(2, -50 / 1200) },
    { midi: 69, cents: -26, freqHz: equalTempFreq(69, 440) * Math.pow(2, -26 / 1200) },
    { midi: 84, cents: -6, freqHz: equalTempFreq(84, 440) * Math.pow(2, -6 / 1200) },
  ]);
  assert.ok(Math.abs(getKeyCentsOffset(21, prof) - -50) < 0.01, 'Low clamp failed');
  assert.ok(Math.abs(getKeyCentsOffset(108, prof) - -6) < 0.01, 'High clamp failed');
  assert.ok(Math.abs(getKeyCentsOffset(69, prof) - -26) < 0.01, 'Anchor lookup failed');
  assert.ok(getKeyFreqHz(69, prof) < 434 && getKeyFreqHz(69, prof) > 433, `Unexpected A4 freq: ${getKeyFreqHz(69, prof)}`);
  assert.equal(recommendTolerance(prof.points), 'wide', 'Large multi-zone spread should recommend wide tolerance');
  assert.equal(
    recommendTolerance([
      { midi: 36, cents: -18, freqHz: 64.7 },
      { midi: 69, cents: -4, freqHz: 439.0 },
    ]),
    'soft',
    'Moderate multi-zone spread should recommend soft tolerance'
  );
  console.log(`  [Tuning curve] interpolation, clamping & tolerance recommendation OK (A4=${prof.a4Hz} Hz)`);

  // 2. PitchEstimator sub-cent accuracy
  const est = new PitchEstimator(SR, TUNING_FFT_SIZE);
  for (const a4Target of [432.0, 435.5, 440.0, 444.0]) {
    const pcm = synthTone(a4Target, 69, 0.45, SR, false);
    const res = est.estimate(pcm, 69);
    assert.ok(res !== null, `No estimate for A4=${a4Target}`);
    const errCents = Math.abs(centsBetween(res.freqHz, a4Target));
    assert.ok(errCents < 2.5, `A4=${a4Target} error too large: ${errCents.toFixed(2)} cents (got ${res.freqHz.toFixed(2)} Hz)`);
  }

  // Bass Do2 (-48 cents) with iPhone mic bass roll-off!
  const do2Target = equalTempFreq(36, 440) * Math.pow(2, -48 / 1200);
  const do2Pcm = synthTone(do2Target, 36, 0.5, SR, true);
  const do2Res = est.estimate(do2Pcm, 36);
  assert.ok(do2Res !== null, 'No estimate for bass Do2');
  const do2Err = Math.abs(centsBetween(do2Res.freqHz, do2Target));
  assert.ok(do2Err < 3.5, `Bass Do2 error too large: ${do2Err.toFixed(2)} cents (got ${do2Res.cents.toFixed(1)}c)`);

  // Free mode pitch detection
  const e5Target = equalTempFreq(76, 440) * Math.pow(2, 24 / 1200);
  const e5Free = est.estimate(synthTone(e5Target, 76, 0.45, SR, false), null);
  assert.ok(e5Free !== null && e5Free.midi === 76, `Free mode misdetected E5: ${JSON.stringify(e5Free)}`);
  assert.ok(Math.abs(e5Free.cents - 24) < 3.0, `Free mode E5 cents off: ${e5Free.cents}`);
  console.log(`  [PitchEstimator] 432–444 Hz (<2.5¢), bass Do2 rolled-off (${do2Err.toFixed(2)}¢ err), free E5 OK`);

  // 3. StabilityTracker lock + jump reset
  const tracker = new StabilityTracker(400, 5, 14);
  for (let i = 0; i < 6; i++) {
    const st = tracker.push({ midi: 69, freqHz: 432, cents: -31.8 + (i % 2) * 0.4, rms: 0.1, confidence: 0.9, snrRatio: 15 }, i * 100);
    if (i === 5) assert.ok(st.locked && Math.abs(st.medianCents - -31.6) < 0.6, `Expected lock: ${JSON.stringify(st)}`);
  }
  const afterJump = tracker.push({ midi: 69, freqHz: 440, cents: 0, rms: 0.1, confidence: 0.9, snrRatio: 15 }, 650);
  assert.equal(afterJump.sampleCount, 1, 'Large pitch jump must reset stability buffer');
  console.log('  [StabilityTracker] steady lock & jump reset OK');

  // 4. End-to-end detuned piano score following (uniformly flat 429 Hz & multi-zone aged drift)
  const melody = [
    [1, 1, 0, 48, 60, 0, 4, null, 0], [2, 1, 0, 48, 48, 0, 3, null, 0],
    [1, 1, 48, 48, 64, 2, 4, null, 0], [1, 1, 96, 48, 67, 4, 4, null, 0],
    [1, 1, 144, 48, 72, 0, 5, null, 0], [2, 1, 144, 48, 52, 2, 3, null, 0],
  ];
  const score = {
    id: 'detune-test',
    title: 'Detune Test',
    composer: 'Test',
    era: 'Test',
    form: 'Test',
    difficulty: 2,
    pianoYears: '2e année',
    tempoBpm: 120,
    divisions: 48,
    measures: [
      { n: 1, key: 0, time: [4, 4], clefs: ['G2', 'F4'], notes: melody, rests: [] },
      {
        n: 2, key: 0, time: [4, 4], clefs: ['G2', 'F4'],
        notes: [
          [1, 1, 0, 48, 74, 1, 5, null, 0], [2, 1, 0, 48, 43, 4, 2, null, 0],
          [1, 1, 48, 48, 76, 2, 5, null, 0], [1, 1, 96, 48, 79, 4, 5, null, 0],
          [1, 1, 144, 48, 84, 0, 6, null, 0], [2, 1, 144, 48, 48, 0, 3, null, 0],
        ],
        rests: [],
      },
      {
        n: 3, key: 0, time: [4, 4], clefs: ['G2', 'F4'],
        notes: [
          [1, 1, 0, 48, 81, 5, 5, null, 0], [2, 1, 0, 48, 45, 5, 2, null, 0],
          [1, 1, 48, 48, 77, 3, 5, null, 0], [1, 1, 96, 48, 74, 1, 5, null, 0],
          [1, 1, 144, 48, 72, 0, 5, null, 0], [2, 1, 144, 48, 36, 0, 2, null, 0],
        ],
        rests: [],
      },
    ],
  };
  const layout = computeScoreLayout(score, 10);

  // (A) Uniformly flat piano: A4 = 429.5 Hz (-41.8 cents)
  const flatCents = centsBetween(429.5, 440);
  const flatUncal = runFollowerOnScore(layout, SR, () => flatCents, null);
  const flatCal = runFollowerOnScore(layout, SR, () => flatCents, buildA4OnlyProfile(429.5, 'soft'));
  assert.ok(flatCal.w2 >= 0.88 && flatCal.maxEv >= layout.events.length - 1, `Flat calibrated failed: ${JSON.stringify(flatCal)}`);
  assert.ok(flatCal.w2 >= flatUncal.w2, `Calibrated (${flatCal.w2}) should beat/match uncalibrated (${flatUncal.w2})`);

  // (B) Aged stretched piano: -50c bass -> -26c mid -> -6c treble
  const agedFn = (m) => (m <= 36 ? -50 : m <= 69 ? -50 + ((m - 36) / 33) * 24 : m <= 84 ? -26 + ((m - 69) / 15) * 20 : -6);
  const agedUncal = runFollowerOnScore(layout, SR, agedFn, null);
  const agedCal = runFollowerOnScore(layout, SR, agedFn, prof);
  assert.ok(agedCal.w2 >= 0.88 && agedCal.maxEv >= layout.events.length - 1, `Aged calibrated failed: ${JSON.stringify(agedCal)}`);
  console.log(
    `  [Detuned follower A4=429.5Hz] uncal=${(flatUncal.w2 * 100).toFixed(1)}% -> cal=${(flatCal.w2 * 100).toFixed(1)}% (reach ${flatCal.maxEv + 1}/${flatCal.totalEvs})`
  );
  console.log(
    `  [Aged stretched -50¢..-6¢  ] uncal=${(agedUncal.w2 * 100).toFixed(1)}% -> cal=${(agedCal.w2 * 100).toFixed(1)}% (reach ${agedCal.maxEv + 1}/${agedCal.totalEvs})`
  );

  // 5. Raw AudioDsp semitone accuracy on a -48c flat chord (prevents C->B, E->Eb, G->F# ghost leaks)
  const chord = [60, 64, 67, 72];
  const detuneC = -48;
  const chordPcm = new Float32Array(FFT_SIZE);
  for (const m of chord) {
    const f0 = 440 * Math.pow(2, (m - 69 + detuneC / 100) / 12);
    const B = pianoInharmonicity(m);
    for (let i = 0; i < FFT_SIZE; i++) {
      const t = i / SR;
      for (let h = 1; h <= 4; h++) {
        const fh = h * f0 * Math.sqrt(1 + B * h * h);
        chordPcm[i] += 0.2 * Math.pow(0.62, h - 1) * Math.sin(2 * Math.PI * fh * t);
      }
    }
  }
  const fUncal = new AudioDsp(SR, FFT_SIZE, null).analyze(chordPcm);
  const fCal = new AudioDsp(
    SR,
    FFT_SIZE,
    buildA4OnlyProfile(440 * Math.pow(2, detuneC / 1200), 'soft')
  ).analyze(chordPcm);
  assert.ok(fUncal.topPitches.some((p) => [59, 63, 66].includes(p)), 'Expected uncalibrated -48c chord to leak adjacent semitones');
  assert.deepEqual([...fCal.topPitches].sort((a, b) => a - b), chord, `Calibrated DSP must cleanly recover exact chord: ${fCal.topPitches}`);
  console.log(`  [Detuned chord -48¢ raw DSP] uncal=[${fUncal.topPitches}] -> cal=[${fCal.topPitches}] OK`);
}
