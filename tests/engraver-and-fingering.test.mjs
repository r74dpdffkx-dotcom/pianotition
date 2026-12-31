import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  computeBeatGrid,
  computePageFraming,
  computeRibbonFraming,
  computeScoreLayout,
  getAccidentalBoxSp,
  getRestBoxSp,
  tickToWorldX,
} from '../src/lib/engraver.ts';
import { computeScoreFingerings, isBlackKey } from '../src/lib/fingering.ts';

const DIV = 48;
const SP = 10.0;

const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const PC_TO_STEP_OCT_ACC = [
  [0, 0], // C
  [0, 1], // C#
  [1, 0], // D
  [2, -1], // Eb
  [2, 0], // E
  [3, 0], // F
  [3, 1], // F#
  [4, 0], // G
  [5, -1], // Ab
  [5, 0], // A
  [6, -1], // Bb
  [6, 0], // B
];

function mkNote(staff, voice, startTick, durTick, midi, flags = 0, explicitAcc = null, spell = null, finger = undefined) {
  let step, oct, acc;
  if (spell) {
    [step, oct, acc] = spell;
  } else {
    const pc = ((midi % 12) + 12) % 12;
    [step, acc] = PC_TO_STEP_OCT_ACC[pc];
    oct = Math.floor(midi / 12) - 1;
    acc = explicitAcc !== null ? explicitAcc : acc !== 0 ? acc : null;
  }
  const tup = [staff, voice, startTick, durTick, midi, step, oct, acc, flags];
  if (finger !== undefined) tup.push(finger);
  return tup;
}

function mkScore(id, measures, tempoBpm = 100) {
  return {
    id,
    title: id,
    composer: 'Test',
    era: 'Test',
    form: 'Test',
    difficulty: 3,
    pianoYears: '3e année',
    tempoBpm,
    divisions: DIV,
    measures,
  };
}

function boxesOverlap(a, b, tolX = 0.02, tolY = 0.02) {
  return a.x0 < b.x1 - tolX && a.x1 > b.x0 + tolX && a.y0 < b.y1 - tolY && a.y1 > b.y0 + tolY;
}

function headFillKind(durTick, div) {
  if (durTick >= div * 3.5) return 'whole';
  if (durTick >= div * 1.75) return 'half';
  return 'black';
}

function assertLayoutNoOverlaps(score, label) {
  const layout = computeScoreLayout(score, SP);
  const div = score.divisions || DIV;

  let noteHeadOverlaps = 0;
  let accNoteOverlaps = 0;
  let accAccOverlaps = 0;
  let restNoteOverlaps = 0;
  let restRestOverlaps = 0;
  let barlineOverlaps = 0;
  const examples = [];

  for (const m of layout.measures) {
    const attrRightSp =
      1.35 + (m.showKey ? Math.abs(m.key) * 0.94 + 1.0 : 0) + (m.showTime ? 2.65 : 0);

    for (const st of [1, 2]) {
      const notes = m.notes.filter((n) => n.staff === st);
      const rests = m.rests.filter((r) => r.staff === st && !r.hidden);

      const nBoxes = notes.map((n) => {
        const scale = n.isGrace ? 0.68 : 1.0;
        const hw = (n.durTick >= div * 3.5 ? 1.48 : 1.12) * scale;
        const x0 = (n.x - m.x + n.headOffsetX) / SP;
        return { n, x0, x1: x0 + hw, y0: n.staffPos - 0.44 * scale, y1: n.staffPos + 0.44 * scale };
      });

      const aBoxes = notes
        .filter((n) => n.accToDraw !== null)
        .map((n) => {
          const scale = n.isGrace ? 0.68 : 1.0;
          const ab = getAccidentalBoxSp(n.accToDraw);
          const x0 = (n.x - m.x + n.accOffsetX) / SP;
          return {
            n,
            x0,
            x1: x0 + ab.w * scale,
            y0: n.staffPos - ab.top * scale,
            y1: n.staffPos + ab.bot * scale,
          };
        });

      const rBoxes = rests.map((r) => {
        const rb = getRestBoxSp(r.durTick, div);
        const x0 = (r.x - m.x + r.offsetX) / SP;
        return { r, x0, x1: x0 + rb.w, y0: r.staffPos - rb.top, y1: r.staffPos + rb.bot };
      });

      // Barline check (left edge)
      for (const nb of nBoxes) {
        if (nb.x0 < attrRightSp - 0.05) {
          barlineOverlaps++;
          if (examples.length < 5) examples.push(`[${label}] m${m.n} st${st} note x0=${nb.x0.toFixed(2)} < attr=${attrRightSp.toFixed(2)}`);
        }
      }
      for (const ab of aBoxes) {
        if (ab.x0 < attrRightSp - 0.05) {
          barlineOverlaps++;
          if (examples.length < 5) examples.push(`[${label}] m${m.n} st${st} acc x0=${ab.x0.toFixed(2)} < attr=${attrRightSp.toFixed(2)}`);
        }
      }

      // Notehead vs Notehead
      for (let i = 0; i < nBoxes.length; i++) {
        for (let j = i + 1; j < nBoxes.length; j++) {
          const A = nBoxes[i];
          const B = nBoxes[j];
          // Shared unison across two voices at exact same tick & staffPos with same fill
          const isUnisonShare =
            !A.n.isGrace &&
            !B.n.isGrace &&
            A.n.tick === B.n.tick &&
            A.n.voice !== B.n.voice &&
            Math.abs(A.n.staffPos - B.n.staffPos) < 0.01 &&
            headFillKind(A.n.durTick, div) === headFillKind(B.n.durTick, div) &&
            headFillKind(A.n.durTick, div) !== 'whole';
          if (isUnisonShare) continue;
          if (boxesOverlap(A, B, 0.04, 0.04)) {
            noteHeadOverlaps++;
            if (examples.length < 5) {
              examples.push(`[${label}] m${m.n} st${st} note-note t=${A.n.tick}/${B.n.tick} pos=${A.n.staffPos}/${B.n.staffPos} x=${A.x0.toFixed(2)}/${B.x0.toFixed(2)}`);
            }
          }
        }
      }

      // Accidental vs Notehead
      for (const A of aBoxes) {
        for (const N of nBoxes) {
          if (boxesOverlap(A, N, 0.04, 0.04)) {
            accNoteOverlaps++;
            if (examples.length < 5) {
              examples.push(`[${label}] m${m.n} st${st} acc-note t=${A.n.tick}/${N.n.tick} pos=${A.n.staffPos}/${N.n.staffPos}`);
            }
          }
        }
      }

      // Accidental vs Accidental
      for (let i = 0; i < aBoxes.length; i++) {
        for (let j = i + 1; j < aBoxes.length; j++) {
          if (boxesOverlap(aBoxes[i], aBoxes[j], 0.04, 0.04)) {
            accAccOverlaps++;
            if (examples.length < 5) {
              examples.push(`[${label}] m${m.n} st${st} acc-acc t=${aBoxes[i].n.tick}/${aBoxes[j].n.tick} pos=${aBoxes[i].n.staffPos}/${aBoxes[j].n.staffPos}`);
            }
          }
        }
      }

      // Rest vs Notehead
      for (const R of rBoxes) {
        for (const N of nBoxes) {
          if (boxesOverlap(R, N, 0.04, 0.04)) {
            restNoteOverlaps++;
            if (examples.length < 5) {
              examples.push(`[${label}] m${m.n} st${st} rest-note rt=${R.r.tick} nt=${N.n.tick} rPos=${R.r.staffPos} nPos=${N.n.staffPos}`);
            }
          }
        }
      }

      // Rest vs Rest
      for (let i = 0; i < rBoxes.length; i++) {
        for (let j = i + 1; j < rBoxes.length; j++) {
          if (boxesOverlap(rBoxes[i], rBoxes[j], 0.04, 0.04)) {
            restRestOverlaps++;
            if (examples.length < 5) {
              examples.push(`[${label}] m${m.n} st${st} rest-rest t=${rBoxes[i].r.tick}/${rBoxes[j].r.tick}`);
            }
          }
        }
      }
    }
  }

  const total =
    noteHeadOverlaps + accNoteOverlaps + accAccOverlaps + restNoteOverlaps + restRestOverlaps + barlineOverlaps;
  assert.equal(
    total,
    0,
    `Overlaps found in ${label}: note-note=${noteHeadOverlaps}, acc-note=${accNoteOverlaps}, acc-acc=${accAccOverlaps}, rest-note=${restNoteOverlaps}, rest-rest=${restRestOverlaps}, barline=${barlineOverlaps}\n  ${examples.join('\n  ')}`
  );
  return layout;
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

export async function runEngraverAndFingeringTests() {
  console.log('\n=== Engraving Overlap, Beat Grid, Timeline & Viterbi Fingering Tests ===');

  // 1. Synthetic Torture Score
  const tortureScore = mkScore('torture', [
    {
      n: 1,
      key: 0,
      time: [4, 4],
      clefs: ['G2', 'F4'],
      notes: [
        // 4-note dense altered chord with seconds + 4 accidentals
        mkNote(1, 1, 0, 48, 61, 0, 1, [0, 4, 1]),   // C#4
        mkNote(1, 1, 0, 48, 62, 0, null, [1, 4, 0]), // D4
        mkNote(1, 1, 0, 48, 63, 0, -1, [2, 4, -1]),  // Eb4
        mkNote(1, 1, 0, 48, 66, 0, 1, [3, 4, 1]),   // F#4
        // Grace note with sharp before main note with flat
        mkNote(1, 1, 48, 12, 66, 4, 1, [3, 4, 1]),
        mkNote(1, 1, 48, 48, 63, 0, -1, [2, 4, -1]),
        // Dotted 2nd
        mkNote(1, 1, 96, 72, 64, 128, null, [2, 4, 0]),
        mkNote(1, 1, 96, 72, 65, 128, null, [3, 4, 0]),
        // Multi-voice collision (voice 1 + voice 2 at same tick with different durations)
        mkNote(2, 1, 0, 96, 55, 0, null, [4, 3, 0]),
        mkNote(2, 2, 0, 48, 55, 0, null, [4, 3, 0]), // unison half vs quarter
        mkNote(2, 2, 48, 48, 57, 0, null, [5, 3, 0]),
        mkNote(2, 1, 96, 96, 50, 0, null, [1, 3, 0]),
        // Rapid 16th chromatic run alternating sharps, flats, naturals
        mkNote(1, 1, 144, 12, 60, 0, 0, [0, 4, 0]),
        mkNote(1, 1, 156, 12, 61, 0, 1, [0, 4, 1]),
        mkNote(1, 1, 168, 12, 62, 0, null, [1, 4, 0]),
        mkNote(1, 1, 180, 12, 63, 0, -1, [2, 4, -1]),
      ],
      rests: [
        [1, 2, 0, 48],   // rest collides with dense RH chord
        [1, 2, 48, 48],
        [2, 2, 96, 96],  // rest collides with LH voice 1
      ],
      dynamics: [[0, 'ff'], [96, 'p']],
    },
    {
      n: 2,
      key: 3, // mid-score key change!
      time: [3, 4], // mid-score time change!
      clefs: ['G2', 'F4'],
      notes: [
        mkNote(1, 1, 0, 48, 69, 0, null, [5, 4, 0]),
        mkNote(1, 1, 48, 48, 73, 0, 1, [0, 5, 1]),
        mkNote(1, 1, 96, 48, 76, 0, null, [2, 5, 0]),
        mkNote(2, 1, 0, 144, 45, 0, null, [5, 2, 0]),
      ],
      rests: [
        [1, 2, 0, 48],
        [2, 2, 48, 48],
      ],
    },
    {
      n: 3,
      key: 3,
      time: [6, 8],
      clefs: ['G2', 'F4'],
      notes: [],
      rests: [
        [1, 1, 0, 144],
        [2, 1, 0, 144],
      ],
    },
  ]);

  const tLayout = assertLayoutNoOverlaps(tortureScore, 'synthetic-torture');
  console.log(`  [Torture score] 0 overlaps across chords, seconds, grace notes, rests, key/time changes OK`);

  // 2. Beat Grid & Continuous tickToWorldX Tests
  const grid = computeBeatGrid(tLayout, DIV);
  // m1 (4/4 = 4 beats: 0, 48, 96, 144), m2 (3/4 = 3 beats: 192, 240, 288), m3 (6/8 = 2 compound beats: 336, 408)
  assert.equal(grid.length, 9, `Expected 9 beats across 4/4 + 3/4 + 6/8, got ${grid.length}`);
  assert.deepEqual(
    grid.map((b) => b.absTick),
    [0, 48, 96, 144, 192, 240, 288, 336, 408],
    'Beat grid ticks mismatch'
  );
  assert.deepEqual(
    grid.map((b) => b.isDownbeat),
    [true, false, false, false, true, false, false, true, false],
    'Beat grid downbeat flags mismatch'
  );

  // Verify tickToWorldX strictly monotonic across whole score including empty rest measure m3
  let prevWx = -Infinity;
  for (let tk = 0; tk <= 480; tk += 6) {
    const wx = tickToWorldX(tLayout, tk);
    assert.ok(Number.isFinite(wx) && wx >= prevWx - 1e-6, `Non-monotonic tickToWorldX at tick ${tk}: ${wx} < ${prevWx}`);
    if (tk > 0 && tk <= 460) {
      assert.ok(wx > prevWx, `Flat tickToWorldX stall between ${tk - 6} and ${tk}`);
    }
    prevWx = wx;
  }
  console.log(`  [Beat grid + timeline] 4/4, 3/4, 6/8 & empty rest measure strictly steady/monotonic OK`);

  // 3. Fingering Pedagogical Tests
  const seqScore = (id, staff, midis, durTick = 24, flagsArr = [], fingersArr = []) => {
    const mLen = Math.max(DIV * 4, Math.ceil((midis.length * durTick) / (DIV * 4)) * DIV * 4);
    const notes = midis.map((m, i) =>
      mkNote(staff, 1, i * durTick, durTick, m, flagsArr[i] || 0, null, null, fingersArr[i])
    );
    return mkScore(id, [{ n: 1, key: 0, time: [Math.round(mLen / DIV), 4], clefs: ['G2', 'F4'], notes, rests: [] }]);
  };
  const getFSeq = (sc) => {
    const map = computeScoreFingerings(sc);
    return sc.measures[0].notes.map((_, i) => map.get(`0:${i}`));
  };

  // C major 1-octave RH
  const cMajRh1 = getFSeq(seqScore('cmaj-rh-1', 1, [60, 62, 64, 65, 67, 69, 71, 72], 24));
  assert.deepEqual(cMajRh1, [1, 2, 3, 1, 2, 3, 4, 5], `C major RH 1-oct unexpected: ${cMajRh1}`);

  // C major 2-octave RH
  const cMajRh2 = getFSeq(
    seqScore('cmaj-rh-2', 1, [60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 77, 79, 81, 83, 84], 24)
  );
  assert.deepEqual(
    cMajRh2,
    [1, 2, 3, 1, 2, 3, 4, 1, 2, 3, 1, 2, 3, 4, 5],
    `C major RH 2-oct unexpected: ${cMajRh2}`
  );

  // C major 1-octave LH ascending
  const cMajLh1 = getFSeq(seqScore('cmaj-lh-1', 2, [48, 50, 52, 53, 55, 57, 59, 60], 24));
  assert.deepEqual(cMajLh1, [5, 4, 3, 2, 1, 3, 2, 1], `C major LH 1-oct unexpected: ${cMajLh1}`);

  // F major RH (NO thumb on Bb = 70!)
  const fMajRh = getFSeq(seqScore('fmaj-rh', 1, [65, 67, 69, 70, 72, 74, 76, 77], 24));
  assert.notEqual(fMajRh[3], 1, `Thumb must not land on Bb in F major scale: ${fMajRh}`);
  assert.deepEqual(fMajRh, [1, 2, 3, 4, 1, 2, 3, 4], `F major RH unexpected: ${fMajRh}`);

  // B major RH (thumb ONLY on white keys B and E)
  const bMajMidis = [59, 61, 63, 64, 66, 68, 70, 71];
  const bMajRh = getFSeq(seqScore('bmaj-rh', 1, bMajMidis, 24));
  bMajMidis.forEach((m, i) => {
    if (isBlackKey(m)) assert.notEqual(bMajRh[i], 1, `B major RH placed thumb on black key midi=${m}: ${bMajRh}`);
  });
  assert.deepEqual(bMajRh, [1, 2, 3, 1, 2, 3, 4, 5], `B major RH unexpected: ${bMajRh}`);

  // C major arpeggio RH
  const arpRh = getFSeq(seqScore('arp-rh', 1, [60, 64, 67, 72], 24));
  assert.deepEqual(arpRh, [1, 2, 3, 5], `C major arpeggio RH unexpected: ${arpRh}`);

  // Alberti bass LH (C3-G3-E3-G3 repeated)
  const albLh = getFSeq(seqScore('alb-lh', 2, [48, 55, 52, 55, 48, 55, 52, 55], 24));
  assert.deepEqual(albLh, [5, 1, 3, 1, 5, 1, 3, 1], `Alberti bass LH unexpected: ${albLh}`);

  // Root triad, 1st inversion, octave (separate measures so each chord reflects standard textbook fingering)
  const triadScore = mkScore('chords-rh', [
    {
      n: 1,
      key: 0,
      time: [4, 4],
      clefs: ['G2', 'F4'],
      notes: [
        mkNote(1, 1, 0, 48, 60), mkNote(1, 1, 0, 48, 64), mkNote(1, 1, 0, 48, 67), // C-E-G
      ],
      rests: [[1, 1, 48, 144]],
    },
    {
      n: 2,
      key: 0,
      time: [4, 4],
      clefs: ['G2', 'F4'],
      notes: [
        mkNote(1, 1, 0, 48, 64), mkNote(1, 1, 0, 48, 67), mkNote(1, 1, 0, 48, 72), // E-G-C
      ],
      rests: [[1, 1, 48, 144]],
    },
    {
      n: 3,
      key: 0,
      time: [4, 4],
      clefs: ['G2', 'F4'],
      notes: [
        mkNote(1, 1, 0, 48, 60), mkNote(1, 1, 0, 48, 72), // C4-C5 octave
      ],
      rests: [[1, 1, 48, 144]],
    },
  ]);
  const triadF = computeScoreFingerings(triadScore);
  assert.deepEqual([triadF.get('0:0'), triadF.get('0:1'), triadF.get('0:2')], [1, 3, 5], 'Root triad RH should be 1-3-5');
  assert.deepEqual([triadF.get('1:0'), triadF.get('1:1'), triadF.get('1:2')], [1, 2, 5], '1st inv triad RH should be 1-2-5');
  assert.deepEqual([triadF.get('2:0'), triadF.get('2:1')], [1, 5], 'Octave RH should be 1-5');

  // Tied note preserves finger
  const tieScore = seqScore('tie', 1, [60, 62, 64, 64, 65], 48, [0, 0, 1, 2, 0]);
  const tieF = getFSeq(tieScore);
  assert.equal(tieF[2], tieF[3], `Tied note must preserve finger: ${tieF}`);

  // Explicit MusicXML fingering override honored
  const expScore = seqScore('explicit', 1, [60, 62, 64], 48, [], [2, 3, 4]);
  const expF = getFSeq(expScore);
  assert.deepEqual(expF, [2, 3, 4], `Explicit MusicXML fingerings must be honored: ${expF}`);

  console.log('  [Viterbi fingering] C/F/B scales, arpeggio, Alberti, triads, octave, tie & XML override OK');

  // 4. Real Corpus Verification (Overlaps + Fingering validity + Performance)
  const dataDir = path.resolve(process.cwd(), 'public', 'data');
  const packsDir = path.join(dataDir, 'packs');
  const cat = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dataDir, 'catalog.json.gz'))).toString('utf8'));
  const idxMap = JSON.parse(fs.readFileSync(path.join(dataDir, 'scores.idx.json'), 'utf8')).entries;
  const shardFds = new Map();

  const finders = [
    ['Bach WTC I Prélude 1', (s) => /bach/i.test(s.composer) && /846/i.test(s.catalogNum || '') && /prel/i.test(s.title)],
    ['Mozart Sonate', (s) => /mozart/i.test(s.composer) && s.measures >= 16 && /545|331|330|311/.test(`${s.title} ${s.catalogNum}`)],
    ['Beethoven Sonate', (s) => /beethoven/i.test(s.composer) && /27.*2|13|49|14/.test(`${s.title} ${s.catalogNum}`) && s.measures >= 16],
    ['Chopin', (s) => /chopin/i.test(s.composer) && s.measures >= 16 && s.difficulty <= 5],
    ['Joplin', (s) => /joplin/i.test(s.composer) && s.measures >= 16],
  ];

  for (const [label, fn] of finders) {
    const entry = cat.scores.find(fn);
    if (!entry) continue;
    const sc = loadScoreFromPack(entry.id, idxMap, packsDir, shardFds);
    const t0 = performance.now();
    const fMap = computeScoreFingerings(sc);
    const fMs = performance.now() - t0;

    // Validate all fingers in 1..5 and strictly ordered within chords up to 5 notes
    for (let mi = 0; mi < sc.measures.length; mi++) {
      const m = sc.measures[mi];
      const byHandTick = new Map();
      for (let ni = 0; ni < m.notes.length; ni++) {
        const nt = m.notes[ni];
        const f = fMap.get(`${mi}:${ni}`);
        assert.ok(f !== undefined && f >= 1 && f <= 5, `[${label}] invalid finger ${f} at m${mi}:${ni}`);
        if (nt[8] & 4) continue; // grace
        const k = `${nt[0]}:${nt[2]}`;
        let arr = byHandTick.get(k);
        if (!arr) {
          arr = [];
          byHandTick.set(k, arr);
        }
        arr.push({ midi: nt[4], f, staff: nt[0] });
      }
      for (const [, chord] of byHandTick) {
        if (chord.length >= 2 && chord.length <= 5) {
          chord.sort((a, b) => (a.staff === 1 ? a.midi - b.midi : b.midi - a.midi));
          for (let i = 1; i < chord.length; i++) {
            if (chord[i].midi !== chord[i - 1].midi) {
              assert.ok(
                chord[i].f > chord[i - 1].f,
                `[${label}] m${mi} chord fingers not strictly ordered: ${JSON.stringify(chord)}`
              );
            }
          }
        }
      }
    }

    assertLayoutNoOverlaps(sc, label);
    console.log(`  [Corpus: ${label.padEnd(20)}] 0 overlaps | fingerings OK | ${fMs.toFixed(1)} ms`);
  }

  // 5. Framing / Zero-Occlusion Geometry Tests (Ribbon & Page modes across 5 viewports)
  const viewports = [
    { name: 'iPhone 15 landscape', width: 844, height: 390, topSafePx: 54, bottomSafePx: 68 },
    { name: 'iPhone 15 PWA landscape', width: 844, height: 390, topSafePx: 92, bottomSafePx: 68 },
    { name: 'iPhone SE landscape', width: 667, height: 375, topSafePx: 54, bottomSafePx: 68 },
    { name: 'iPhone 15 portrait', width: 390, height: 844, topSafePx: 100, bottomSafePx: 132 },
    { name: 'Desktop 720p', width: 1280, height: 720, topSafePx: 90, bottomSafePx: 132 },
  ];

  const extremeScore = mkScore('extreme-framing', [
    {
      n: 1,
      key: 0,
      time: [4, 4],
      clefs: ['G2', 'F4'],
      notes: [
        mkNote(1, 1, 0, 48, 79, 0, null, null, 1), // G5
        mkNote(1, 1, 0, 48, 84, 0, null, null, 3), // C6
        mkNote(1, 1, 0, 48, 91, 0, null, null, 5), // G6
        mkNote(2, 1, 0, 48, 28, 0, null, null, 5), // E1
        mkNote(2, 1, 0, 48, 35, 0, null, null, 3), // B1
        mkNote(2, 1, 0, 48, 40, 0, null, null, 1), // E2
      ],
      rests: [[1, 1, 48, 144], [2, 1, 48, 144]],
    },
    {
      n: 2,
      key: 0,
      time: [4, 4],
      clefs: ['G2', 'F4'],
      notes: [
        mkNote(1, 1, 0, 48, 60, 0, null, null, 1),
        mkNote(2, 1, 0, 48, 48, 0, null, null, 5),
      ],
      rests: [[1, 1, 48, 144], [2, 1, 48, 144]],
    },
  ]);

  const framingTargets = [{ label: 'Extreme E1..G6', score: extremeScore }];
  const moonlight = cat.scores.find(
    (s) => /beethoven/i.test(s.composer) && /27.*2|moonlight|clair de lune/i.test(`${s.title} ${s.catalogNum}`) && /presto|3/i.test(`${s.title} ${s.movementTitle || ''}`)
  );
  if (moonlight) framingTargets.push({ label: 'Moonlight mvt 3', score: loadScoreFromPack(moonlight.id, idxMap, packsDir, shardFds) });
  const maple = cat.scores.find((s) => /joplin/i.test(s.composer) && /maple/i.test(s.title));
  if (maple) framingTargets.push({ label: 'Maple Leaf Rag', score: loadScoreFromPack(maple.id, idxMap, packsDir, shardFds) });

  const iphoneSp = 1.75 * (460 / 3 / 25.4);
  for (const { label, score: fScore } of framingTargets) {
    const fLayout = computeScoreLayout(fScore, iphoneSp);
    for (const vp of viewports) {
      const baseOpts = {
        theme: 'ivory',
        scrollX: fLayout.events[0]?.x ?? 0,
        width: vp.width,
        height: vp.height,
        anchorRatio: 0.24,
        currentEventIdx: 0,
        matchedPitches: [],
        isFollowing: true,
        confidence: 0.9,
        viewMode: 'ribbon',
        showFingerings: true,
        topSafePx: vp.topSafePx,
        bottomSafePx: vp.bottomSafePx,
      };
      const rf = computeRibbonFraming(fLayout, baseOpts);
      assert.ok(rf.fitScale >= 0.55 && rf.fitScale <= 1.0, `[${label} @ ${vp.name}] invalid ribbon fitScale=${rf.fitScale}`);
      assert.ok(
        rf.screenTopY >= vp.topSafePx - 0.5,
        `[${label} @ ${vp.name}] ribbon top ${rf.screenTopY.toFixed(1)} < topSafePx ${vp.topSafePx}`
      );
      assert.ok(
        rf.screenBottomY <= vp.height - vp.bottomSafePx + 0.5,
        `[${label} @ ${vp.name}] ribbon bottom ${rf.screenBottomY.toFixed(1)} > bandBot ${vp.height - vp.bottomSafePx}`
      );

      const pf = computePageFraming(fLayout, { ...baseOpts, viewMode: 'page' });
      assert.ok(pf.visibleSystems.length >= 1, `[${label} @ ${vp.name}] page framing produced 0 systems`);
      for (const sys of pf.visibleSystems) {
        assert.ok(
          sys.screenTopY >= vp.topSafePx - 0.5,
          `[${label} @ ${vp.name}] page sys ${sys.sysIdx} top ${sys.screenTopY.toFixed(1)} < topSafePx ${vp.topSafePx}`
        );
        assert.ok(
          sys.screenBottomY <= vp.height - vp.bottomSafePx + 0.5,
          `[${label} @ ${vp.name}] page sys ${sys.sysIdx} bottom ${sys.screenBottomY.toFixed(1)} > bandBot ${vp.height - vp.bottomSafePx}`
        );
      }
    }
  }
  console.log(`  [Zero-occlusion framing] ${framingTargets.length} scores × ${viewports.length} viewports (Ribbon & Page) OK`);

  for (const fd of shardFds.values()) fs.closeSync(fd);
}
