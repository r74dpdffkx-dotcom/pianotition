import assert from 'node:assert/strict';
import {
  A4_STAFF_HEIGHT_MM,
  DEVICE_PROFILES,
  getStaffHeightPx,
  getStaffSpacePx,
  pxFromCardWidth,
} from '../src/lib/a4Calibration.ts';
import { AudioDsp, FFT_SIZE, midiToFreq } from '../src/lib/audioDsp.ts';
import { computeScoreLayout, getEffectiveAnchorX } from '../src/lib/engraver.ts';
import { importScoreFile, parseKernString, parseMidiBytes, parseMusicXmlString } from '../src/lib/importScore.ts';
import { ScoreFollower } from '../src/lib/scoreFollower.ts';

export async function runParsersAndA4Tests() {
  console.log('\n=== A4 Physical Scale, Security Hardening, iOS 48 kHz & Parsers Tests ===');

  // 1. iPhone 15 / 15 Pro / 16 Pro Max (460 PPI @ 3x)
  const iphone15 = DEVICE_PROFILES.find((p) => p.id === 'iphone-modern-pro');
  assert.ok(iphone15, 'iPhone modern profile missing');
  const spIphone = getStaffSpacePx(iphone15.cssPxPerMm, 1.0);
  const staffH = getStaffHeightPx(iphone15.cssPxPerMm, 1.0);
  assert.ok(Math.abs(iphone15.cssPxPerMm - 6.0367) < 0.01, `Unexpected px/mm: ${iphone15.cssPxPerMm}`);
  assert.ok(Math.abs(staffH - 42.26) < 0.1, `Expected 7.0 mm = ~42.26 CSS px on iPhone 15, got ${staffH}`);
  assert.ok(Math.abs(staffH / iphone15.cssPxPerMm - A4_STAFF_HEIGHT_MM) < 0.001, 'A4 7.0 mm ratio invariant failed');
  console.log(`  [A4 iPhone 15 3x] 1 space=${spIphone.toFixed(2)}px | staff=${staffH.toFixed(2)}px == 7.00 mm REAL`);

  // 2. Credit card calibration math (85.60 mm)
  const calibPx = pxFromCardWidth(516.75);
  assert.ok(Math.abs(calibPx - 6.0368) < 0.01, 'Bank card calibration math failed');
  console.log(`  [Card calibration] 516.75px -> ${calibPx.toFixed(3)} px/mm`);

  // 3. Minimal valid MIDI binary (C4-D4-E4-F4-G4-A4-B4-C5 quarter notes)
  const midiHeader = [
    0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
    0x00, 0x00, 0x00, 0x01, 0x01, 0xe0, // format 0, 1 track, 480 PPQ
  ];
  const trackEvents = [];
  const scale = [60, 62, 64, 65, 67, 69, 71, 72];
  for (const note of scale) {
    trackEvents.push(0x00, 0x90, note, 0x60);
    trackEvents.push(0x83, 0x60, 0x80, note, 0x00); // delta 480
  }
  trackEvents.push(0x00, 0xff, 0x2f, 0x00);
  const trkLen = trackEvents.length;
  const midiBytes = new Uint8Array([
    ...midiHeader,
    0x4d, 0x54, 0x72, 0x6b,
    (trkLen >> 24) & 0xff, (trkLen >> 16) & 0xff, (trkLen >> 8) & 0xff, trkLen & 0xff,
    ...trackEvents,
  ]);
  const midiScore = parseMidiBytes(midiBytes, 'gamme_do.mid');
  assert.equal(midiScore.measures.length, 2, 'Expected 2 measures from 8 quarter notes in 4/4');
  assert.equal(midiScore.measures.reduce((s, m) => s + m.notes.length, 0), 8, 'Expected 8 MIDI notes');
  console.log(`  [MIDI parser] ${midiScore.measures.length} measures, 8 notes, diff=${midiScore.difficulty} OK`);

  // 4. Malformed MIDI security tests (invalid header, truncated track, huge timeDen exponent, huge delta-time)
  assert.throws(() => parseMidiBytes(new Uint8Array([1, 2, 3]), 'bad.mid'));
  const hostileTrack = [
    0x00, 0xff, 0x58, 0x04, 0x04, 0xff, 0x18, 0x08, // huge denominator exponent 255
    0xff, 0xff, 0xff, 0x7f, 0x90, 60, 0x60, // huge VLQ delta-time
    0x83, 0x60, 0x80, 60, 0x00,
    0x00, 0x90, 62, // truncated note-on (missing velocity)
  ];
  const htLen = hostileTrack.length;
  const hostileMidi = new Uint8Array([
    ...midiHeader,
    0x4d, 0x54, 0x72, 0x6b,
    (htLen >> 24) & 0xff, (htLen >> 16) & 0xff, (htLen >> 8) & 0xff, htLen & 0xff,
    ...hostileTrack,
  ]);
  assert.throws(() => parseMidiBytes(hostileMidi, 'hostile.mid')); // mi clamped safely so no valid notes crash/OOM
  console.log('  [MIDI hardening] truncated, huge timeDen & delta-time safely bounded OK');

  // 5. Minimal **kern test
  const sampleKern = `!!!COM: Bach, Johann Sebastian
!!!OTL: Test Menuet
**kern\t**kern
*clefF4\t*clefG2
*k[f#]\t*k[f#]
*M3/4\t*M3/4
=1\t=1
2G\t4dd
.\t8gL
.\t8a
4B\t8b
.\t8ccJ
=2\t=2
4c\t4dd
4d\t4g
4G\t4g
*-\t*-`;
  const kernScore = parseKernString(sampleKern, 'menuet.krn');
  assert.equal(kernScore.measures.length, 2, 'Expected 2 measures from sample kern');
  assert.equal(kernScore.measures[0].key, 1, 'Expected 1 sharp (G major)');
  console.log(`  [Kern parser] ${kernScore.measures.length} measures, key=1# OK`);

  // 6. XML security tests (XXE entity rejection)
  assert.throws(
    () => parseMusicXmlString('<!DOCTYPE x [<!ENTITY lol "lol">]><score-partwise/>', 'xxe.musicxml'),
    /entités/i
  );
  console.log('  [XML hardening] <!ENTITY> declarations rejected OK');

  // 7. File importer security tests (unsupported .mscz, bad ext, oversized file)
  await assert.rejects(
    () => importScoreFile(new File(['dummy'], 'song.mscz')),
    /MuseScore/i
  );
  await assert.rejects(
    () => importScoreFile(new File(['dummy'], 'malware.exe')),
    /Formats pris en charge/i
  );
  const bigBuf = new Uint8Array(12 * 1024 * 1024 + 16);
  await assert.rejects(
    () => importScoreFile(new File([bigBuf], 'huge.mid')),
    /volumineux/i
  );
  console.log('  [Import hardening] .mscz, invalid extension, and >12 MB rejected OK');

  // 8. Engraver geometric invariants + Dynamic Island leftSafePx=59 on iPhone 15 landscape
  const layout = computeScoreLayout(midiScore, spIphone);
  assert.ok(layout.events.length === 8, 'Expected 8 engraved events');
  let prevX = -1;
  for (const ev of layout.events) {
    assert.ok(Number.isFinite(ev.x) && ev.x > prevX, `Non-monotonic event X: ${ev.x} <= ${prevX}`);
    prevX = ev.x;
  }
  const anchorNormal = getEffectiveAnchorX(844, 0.24, layout, 0);
  const anchorIsland = getEffectiveAnchorX(844, 0.24, layout, 59);
  assert.ok(
    anchorIsland >= 59 + layout.stickyHeaderWidthPx + spIphone * 1.4 - 0.1,
    `Dynamic Island anchor collided with sticky header: ${anchorIsland}`
  );
  assert.ok(anchorIsland > anchorNormal, 'Dynamic Island leftSafePx must shift anchor right');
  console.log(
    `  [Engraver + Dynamic Island] totalWidth=${layout.totalWidthPx.toFixed(1)}px | anchor0=${anchorNormal.toFixed(1)}px | anchor59=${anchorIsland.toFixed(1)}px OK`
  );

  // 9. iPhone native 48,000 Hz DSP + ScoreFollower check
  const sr48 = 48000;
  const hop48 = 1200; // 25 ms @ 48 kHz
  const dsp48 = new AudioDsp(sr48, FFT_SIZE);
  const follower48 = new ScoreFollower();
  follower48.load(layout.events, 100, 'both', 'flow');
  const noteSec = 0.5;
  const total48 = Math.ceil(scale.length * noteSec * sr48) + sr48;
  const pcm48 = new Float32Array(total48);
  scale.forEach((midi, idx) => {
    const f = midiToFreq(midi);
    const s0 = Math.floor((0.2 + idx * noteSec) * sr48);
    const s1 = Math.min(total48, s0 + Math.floor(noteSec * 1.2 * sr48));
    for (let i = s0; i < s1; i++) {
      const t = (i - s0) / sr48;
      const env = Math.min(1, t / 0.01) * Math.exp(-t * 3.5);
      pcm48[i] += env * 0.28 * (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(2 * Math.PI * 2 * f * t));
    }
  });
  const buf48 = new Float32Array(FFT_SIZE);
  let maxIdx48 = 0;
  for (let pos = 0; pos + hop48 <= pcm48.length; pos += hop48) {
    const end = pos + hop48;
    const start = Math.max(0, end - FFT_SIZE);
    buf48.fill(0);
    buf48.set(pcm48.subarray(start, end), FFT_SIZE - (end - start));
    const snap = follower48.update(dsp48.analyze(buf48), hop48 / sr48);
    if (snap.eventIdx > maxIdx48) maxIdx48 = snap.eventIdx;
  }
  assert.ok(maxIdx48 >= scale.length - 2, `48 kHz tracking stalled at event ${maxIdx48}/${scale.length - 1}`);
  console.log(`  [iPhone 48 kHz DSP] tracked up to event ${maxIdx48}/${scale.length - 1} OK`);
}
