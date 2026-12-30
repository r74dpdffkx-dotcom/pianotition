import { unzipSync } from 'fflate';
import {
  FLAG_DOTTED,
  FLAG_DOUBLE_DOTTED,
  FLAG_GRACE,
  FLAG_STACCATO,
  FLAG_TIE_START,
  FLAG_TIE_STOP,
  type ClefCode,
  type NoteTuple,
  type PianoScore,
  type PianoYearsLabel,
  type RestTuple,
  type ScoreMeasure,
} from '../types/score';

const DIVISIONS = 48;
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_XML_BYTES = 15 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 32;
const MAX_MEASURES = 2000;
const MAX_NOTES = 60000;

const STEP_INDEX: Record<string, number> = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const PC_SPELL: [number, number][] = [
  [0, 0], [0, 1], [1, 0], [2, -1], [2, 0], [3, 0],
  [3, 1], [4, 0], [5, -1], [5, 0], [6, -1], [6, 0],
];

const YEARS_BY_DIFF: Record<number, PianoYearsLabel> = {
  1: '1re année',
  2: '2e année',
  3: '3e année',
  4: '4e année',
  5: '5–6 ans',
  6: '5–6 ans',
  7: '7–8 ans',
  8: '9+ ans',
  9: '9+ ans',
};

const FIFTHS_MAJ: Record<number, string> = {
  [-7]: 'do♭ majeur', [-6]: 'sol♭ majeur', [-5]: 'ré♭ majeur', [-4]: 'la♭ majeur',
  [-3]: 'mi♭ majeur', [-2]: 'si♭ majeur', [-1]: 'fa majeur', 0: 'do majeur',
  1: 'sol majeur', 2: 'ré majeur', 3: 'la majeur', 4: 'mi majeur',
  5: 'si majeur', 6: 'fa♯ majeur', 7: 'do♯ majeur',
};

function sanitizeText(raw: string, maxLen: number): string {
  // Strip ASCII control characters & collapse whitespace
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, maxLen);
}

export function estimateDifficulty(measures: ScoreMeasure[], bpm: number): {
  difficulty: number;
  pianoYears: PianoYearsLabel;
  durationSec: number;
  noteCount: number;
} {
  let noteCount = 0;
  let totalTicks = 0;
  const onsets = new Set<number>();
  for (const m of measures) {
    const [b, bt] = m.time || [4, 4];
    const mLen = Math.max(DIVISIONS, Math.round((DIVISIONS * 4 * b) / Math.max(1, bt)));
    for (const n of m.notes) {
      noteCount++;
      if (!(n[8] & FLAG_GRACE)) onsets.add(totalTicks + n[2]);
    }
    totalTicks += mLen;
  }
  const durSec = Math.max(8, Math.round((totalTicks / DIVISIONS) * (60 / Math.max(35, bpm))));
  const nps = noteCount / Math.max(10, durSec);
  const avgPoly = noteCount / Math.max(1, onsets.size);
  const raw = 1.0 + Math.min(4.2, nps * 0.52) + Math.min(1.6, (avgPoly - 1) * 0.45) + (measures.length > 80 ? 0.8 : 0);
  const diff = Math.max(1, Math.min(9, Math.round(raw)));
  return { difficulty: diff, pianoYears: YEARS_BY_DIFF[diff], durationSec: durSec, noteCount };
}

function finalizeImportedScore(
  title: string,
  composer: string,
  measures: ScoreMeasure[],
  tempoBpm: number,
  keyFifths: number,
  sourceName: string
): PianoScore {
  const safeTitle = sanitizeText(title, 160) || 'Partition importée';
  const safeComposer = sanitizeText(composer, 120) || 'Compositeur non précisé';
  const safeSource = sanitizeText(sourceName, 120) || 'Import local';
  const est = estimateDifficulty(measures, tempoBpm);
  const timeSig = measures[0]?.time || [4, 4];
  const slug = (safeTitle + '-' + safeComposer)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'partition';
  return {
    id: `user-${slug}-${Date.now().toString(36)}`,
    title: safeTitle,
    composer: safeComposer,
    era: 'Collection personnelle',
    form: 'Partition importée',
    difficulty: est.difficulty,
    pianoYears: est.pianoYears,
    tempoBpm: Math.max(36, Math.min(220, Math.round(tempoBpm || 96))),
    divisions: DIVISIONS,
    keyLabel: FIFTHS_MAJ[Math.max(-7, Math.min(7, keyFifths))] || 'do majeur',
    timeLabel: `${timeSig[0]}/${timeSig[1]}`,
    durationSec: est.durationSec,
    source: safeSource,
    measures,
    isUserImport: true,
  };
}

function localName(el: Element): string {
  return el.localName || el.tagName.split(':').pop() || el.tagName;
}

function childText(parent: Element, name: string): string {
  for (const ch of Array.from(parent.children)) {
    if (localName(ch) === name) return ch.textContent?.trim() || '';
  }
  return '';
}

export function parseMusicXmlString(xmlText: string, fileName: string): PianoScore {
  if (xmlText.length > MAX_XML_BYTES) {
    throw new Error('Fichier MusicXML trop volumineux (limite 15 Mo décompressé).');
  }
  // Reject custom XML entity definitions (XXE / Billion Laughs protection)
  if (/<!ENTITY\b/i.test(xmlText)) {
    throw new Error('Fichier MusicXML refusé : déclarations d’entités non autorisées.');
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const root = doc.documentElement;
  if (!root || root.querySelector('parsererror')) {
    throw new Error('Fichier MusicXML invalide ou corrompu.');
  }

  let title = '';
  let composer = '';
  const workEl = Array.from(root.children).find((c) => localName(c) === 'work');
  if (workEl) title = childText(workEl, 'work-title');
  if (!title) title = childText(root, 'movement-title');
  if (!title) title = fileName.replace(/\.(musicxml|xml|mxl)$/i, '').replace(/[_-]+/g, ' ');

  const ident = Array.from(root.children).find((c) => localName(c) === 'identification');
  if (ident) {
    for (const c of Array.from(ident.children)) {
      if (localName(c) === 'creator' && (c.getAttribute('type') === 'composer' || !c.getAttribute('type'))) {
        if (c.textContent?.trim()) composer = c.textContent.trim();
      }
    }
  }

  const parts = Array.from(root.children).filter((c) => localName(c) === 'part').slice(0, 2);
  if (parts.length === 0) throw new Error('Aucune portée musicale trouvée dans ce fichier.');

  const byMeasure = new Map<
    number,
    { n: number; notes: NoteTuple[]; rests: RestTuple[]; key?: number; time?: [number, number]; clefs?: [ClefCode, ClefCode]; dynamics?: [number, string][] }
  >();
  let curKey = 0;
  let curTime: [number, number] = [4, 4];
  const clefs: [ClefCode, ClefCode] = ['G2', 'F4'];
  let bpm = 96;
  let totalNotes = 0;

  parts.forEach((part, pIdx) => {
    let xmlDiv = 1;
    const defStaff: 1 | 2 = pIdx === 0 ? 1 : 2;
    const pMeasures = Array.from(part.children)
      .filter((c) => localName(c) === 'measure')
      .slice(0, MAX_MEASURES);
    pMeasures.forEach((mEl, mi) => {
      if (totalNotes >= MAX_NOTES) return;
      let md = byMeasure.get(mi);
      if (!md) {
        md = { n: mi + 1, notes: [], rests: [], dynamics: [] };
        if (mi === 0) {
          md.key = curKey;
          md.time = [...curTime];
          md.clefs = [...clefs];
        }
        byMeasure.set(mi, md);
      }
      let cursor = 0;
      let lastTick = 0;
      for (const ch of Array.from(mEl.children)) {
        const tg = localName(ch);
        if (tg === 'attributes') {
          const dv = Number(childText(ch, 'divisions'));
          if (Number.isFinite(dv) && dv > 0) xmlDiv = Math.min(10000, dv);
          const kEl = Array.from(ch.children).find((x) => localName(x) === 'key');
          if (kEl) {
            const f = Number(childText(kEl, 'fifths'));
            if (Number.isFinite(f)) {
              curKey = Math.max(-7, Math.min(7, Math.round(f)));
              md.key = curKey;
            }
          }
          const tEl = Array.from(ch.children).find((x) => localName(x) === 'time');
          if (tEl) {
            const b = Number(childText(tEl, 'beats'));
            const bt = Number(childText(tEl, 'beat-type'));
            if (Number.isFinite(b) && Number.isFinite(bt) && b >= 1 && b <= 32 && bt >= 1 && bt <= 64) {
              curTime = [Math.round(b), Math.round(bt)];
              md.time = [...curTime];
            }
          }
          for (const cEl of Array.from(ch.children).filter((x) => localName(x) === 'clef')) {
            const sn = Number(cEl.getAttribute('number') || defStaff) === 2 ? 1 : 0;
            const sign = childText(cEl, 'sign');
            clefs[sn] = sign === 'F' ? 'F4' : 'G2';
            md.clefs = [...clefs];
          }
        } else if (tg === 'direction') {
          const snd = ch.querySelector('sound');
          const tv = Number(snd?.getAttribute('tempo'));
          if (Number.isFinite(tv) && tv >= 30 && tv <= 240) bpm = tv;
        } else if (tg === 'backup') {
          const d = Number(childText(ch, 'duration') || 0);
          if (Number.isFinite(d) && d > 0) {
            cursor = Math.max(0, cursor - Math.round((d * DIVISIONS) / xmlDiv));
          }
        } else if (tg === 'forward') {
          const d = Number(childText(ch, 'duration') || 0);
          if (Number.isFinite(d) && d > 0) {
            cursor = Math.min(DIVISIONS * 128, cursor + Math.round((d * DIVISIONS) / xmlDiv));
          }
        } else if (tg === 'note') {
          if (totalNotes >= MAX_NOTES) break;
          const isChord = Array.from(ch.children).some((x) => localName(x) === 'chord');
          const isRest = Array.from(ch.children).some((x) => localName(x) === 'rest');
          const isGrace = Array.from(ch.children).some((x) => localName(x) === 'grace');
          const dots = Array.from(ch.children).filter((x) => localName(x) === 'dot').length;
          const rawDur = Number(childText(ch, 'duration') || 0);
          let dur = Number.isFinite(rawDur) ? Math.round((rawDur * DIVISIONS) / xmlDiv) : 0;
          if (isGrace) dur = Math.max(dur, 12);
          dur = Math.min(DIVISIONS * 64, dur);
          const staff: 1 | 2 = Number(childText(ch, 'staff') || defStaff) === 2 ? 2 : 1;
          const rawVoice = Number(childText(ch, 'voice') || 1);
          const voice = Number.isFinite(rawVoice) ? Math.max(1, Math.min(4, Math.round(rawVoice))) : 1;
          let flags = 0;
          if (isGrace) flags |= FLAG_GRACE;
          if (dots === 1) flags |= FLAG_DOTTED;
          if (dots >= 2) flags |= FLAG_DOUBLE_DOTTED;
          for (const tie of Array.from(ch.children).filter((x) => localName(x) === 'tie')) {
            if (tie.getAttribute('type') === 'start') flags |= FLAG_TIE_START;
            if (tie.getAttribute('type') === 'stop') flags |= FLAG_TIE_STOP;
          }
          if (ch.querySelector('staccato')) flags |= FLAG_STACCATO;

          const startTick = isChord ? lastTick : cursor;
          if (!isChord && !isGrace) {
            lastTick = cursor;
            cursor = Math.min(DIVISIONS * 128, cursor + Math.max(0, dur));
          }
          if (dur <= 0) continue;
          if (isRest) {
            md.rests.push([staff, voice, startTick, dur]);
          } else {
            const pEl = Array.from(ch.children).find((x) => localName(x) === 'pitch');
            if (!pEl) continue;
            const stepS = childText(pEl, 'step').toUpperCase() || 'C';
            const octV = Number(childText(pEl, 'octave') || 4);
            const alter = Math.round(Number(childText(pEl, 'alter') || 0));
            if (!Number.isFinite(octV) || !Number.isFinite(alter)) continue;
            const stIdx = STEP_INDEX[stepS] ?? 0;
            const midi = (octV + 1) * 12 + STEP_SEMI[stIdx] + alter;
            let expAcc: number | null = null;
            const accTxt = childText(ch, 'accidental').toLowerCase();
            if (accTxt === 'sharp') expAcc = 1;
            else if (accTxt === 'flat') expAcc = -1;
            else if (accTxt === 'natural') expAcc = 0;
            else if (accTxt === 'double-sharp') expAcc = 2;
            else if (accTxt === 'flat-flat') expAcc = -2;
            if (midi >= 21 && midi <= 108) {
              let finger: number | null = null;
              const notationsEl = Array.from(ch.children).find((x) => localName(x) === 'notations');
              const technicalEl = notationsEl
                ? Array.from(notationsEl.children).find((x) => localName(x) === 'technical')
                : undefined;
              const fingTxt = technicalEl ? childText(technicalEl, 'fingering') : '';
              if (fingTxt) {
                const fv = parseInt(fingTxt, 10);
                if (Number.isFinite(fv) && fv >= 1 && fv <= 5) finger = fv;
              }
              if (finger !== null) {
                md.notes.push([staff, voice, startTick, dur, midi, stIdx, octV, expAcc, flags, finger]);
              } else {
                md.notes.push([staff, voice, startTick, dur, midi, stIdx, octV, expAcc, flags]);
              }
              totalNotes++;
            }
          }
        }
      }
    });
  });

  const measures: ScoreMeasure[] = Array.from(byMeasure.keys())
    .sort((a, b) => a - b)
    .map((k) => byMeasure.get(k)!)
    .filter((m) => m.notes.length > 0 || m.rests.length > 0);
  if (measures.length < 1) throw new Error('Partition vide.');

  const hasS2 = measures.some((m) => m.notes.some((n) => n[0] === 2));
  if (!hasS2) {
    for (const m of measures) {
      for (const n of m.notes) n[0] = n[4] >= 60 ? 1 : 2;
    }
  }
  return finalizeImportedScore(title, composer, measures, bpm, curKey, fileName);
}

/** Hardened Standard MIDI File (.mid/.midi) binary parser -> PianoScore */
export function parseMidiBytes(bytes: Uint8Array, fileName: string): PianoScore {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error('Fichier MIDI trop volumineux (limite 12 Mo).');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 14 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'MThd') {
    throw new Error('Fichier MIDI invalide (en-tête MThd absent).');
  }
  const headerLen = view.getUint32(4, false);
  if (headerLen < 6 || 8 + headerLen > view.byteLength) {
    throw new Error('En-tête MIDI corrompu.');
  }
  const numTracks = Math.min(128, view.getUint16(10, false));
  const rawPpq = view.getUint16(12, false);
  const ppq = rawPpq & 0x8000 ? 480 : Math.max(24, rawPpq || 480);
  let pos = 8 + headerLen;

  const rawNotes: { startQ: number; durQ: number; midi: number; track: number }[] = [];
  let bpm = 100;
  let timeNum = 4;
  let timeDen = 4;
  let keyFifths = 0;

  const readVarLen = (p: number, end: number): [number, number] => {
    let val = 0;
    let cur = p;
    for (let i = 0; i < 4 && cur < end; i++) {
      const b = view.getUint8(cur++);
      val = ((val << 7) | (b & 0x7f)) >>> 0;
      if ((b & 0x80) === 0) break;
    }
    return [val, cur];
  };

  for (let tr = 0; tr < numTracks && pos + 8 <= view.byteLength; tr++) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const len = view.getUint32(pos + 4, false);
    pos += 8;
    const end = Math.min(view.byteLength, pos + len);
    if (id !== 'MTrk') {
      pos = end;
      continue;
    }
    let tick = 0;
    let runningStatus = 0;
    const active = new Map<number, number[]>();
    let cp = pos;
    while (cp < end && rawNotes.length < MAX_NOTES) {
      const [dt, np] = readVarLen(cp, end);
      tick = Math.min(1e9, tick + dt);
      cp = np;
      if (cp >= end) break;
      let status = view.getUint8(cp);
      if (status < 0x80) {
        status = runningStatus;
        if (status < 0x80) break;
      } else {
        cp++;
        if (status < 0xf0) runningStatus = status;
      }
      if (status === 0xff) {
        if (cp >= end) break;
        const metaType = view.getUint8(cp++);
        const [mlen, mp] = readVarLen(cp, end);
        cp = mp;
        if (mlen < 0 || cp + mlen > end) break;
        if (metaType === 0x51 && mlen === 3) {
          const us = (bytes[cp] << 16) | (bytes[cp + 1] << 8) | bytes[cp + 2];
          if (us > 0) bpm = Math.max(36, Math.min(220, Math.round(60000000 / us)));
        } else if (metaType === 0x58 && mlen >= 2) {
          timeNum = Math.max(1, Math.min(32, bytes[cp] || 4));
          const denExp = Math.max(0, Math.min(6, bytes[cp + 1] || 2));
          timeDen = 1 << denExp;
        } else if (metaType === 0x59 && mlen >= 1) {
          const sf = view.getInt8(cp);
          if (sf >= -7 && sf <= 7) keyFifths = sf;
        }
        cp += mlen;
      } else if (status === 0xf0 || status === 0xf7) {
        const [slen, sp] = readVarLen(cp, end);
        cp = sp;
        if (slen < 0 || cp + slen > end) break;
        cp += slen;
      } else {
        const cmd = status & 0xf0;
        const ch = status & 0x0f;
        if (cmd === 0xc0 || cmd === 0xd0) {
          if (cp >= end) break;
          cp += 1;
        } else if (cmd >= 0x80 && cmd <= 0xe0) {
          if (cp >= end) break;
          const d1 = view.getUint8(cp++);
          if (cp >= end) break;
          const d2 = view.getUint8(cp++);
          if (ch === 9) continue; // skip percussion
          if (cmd === 0x90 && d2 > 0) {
            const arr = active.get(d1);
            if (arr) {
              if (arr.length < 16) arr.push(tick);
            } else {
              active.set(d1, [tick]);
            }
          } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
            const arr = active.get(d1);
            if (arr && arr.length > 0) {
              const st = arr.shift()!;
              const dur = Math.max(ppq / 8, Math.min(ppq * 32, tick - st));
              rawNotes.push({ startQ: st / ppq, durQ: dur / ppq, midi: d1, track: tr });
            }
          }
        } else {
          break;
        }
      }
    }
    pos = end;
  }

  if (rawNotes.length === 0) throw new Error('Aucune note détectée dans ce fichier MIDI.');
  const mLenTicks = Math.max(DIVISIONS, Math.round((DIVISIONS * 4 * timeNum) / timeDen));
  const mMap = new Map<number, ScoreMeasure>();

  for (const rn of rawNotes) {
    if (rn.midi < 21 || rn.midi > 108) continue;
    const absTick = Math.max(0, Math.round((rn.startQ * DIVISIONS) / 6) * 6);
    const mi = Math.floor(absTick / mLenTicks);
    if (mi >= MAX_MEASURES) continue;
    const localT = absTick - mi * mLenTicks;
    const durT = Math.max(6, Math.min(DIVISIONS * 64, Math.round((rn.durQ * DIVISIONS) / 6) * 6));
    let m = mMap.get(mi);
    if (!m) {
      m = {
        n: mi + 1,
        notes: [],
        rests: [],
        ...(mi === 0
          ? { key: keyFifths, time: [timeNum, timeDen] as [number, number], clefs: ['G2', 'F4'] as [ClefCode, ClefCode] }
          : {}),
      };
      mMap.set(mi, m);
    }
    const staff: 1 | 2 = rn.midi >= 60 ? 1 : 2;
    const [step, alter] = PC_SPELL[rn.midi % 12];
    const oct = Math.floor((rn.midi - alter) / 12) - 1;
    m.notes.push([staff, 1, localT, durT, rn.midi, step, oct, alter !== 0 ? alter : null, 0]);
  }

  if (mMap.size === 0) throw new Error('Aucune mesure valide détectée dans ce fichier MIDI.');
  let maxMi = 0;
  for (const k of mMap.keys()) {
    if (k > maxMi) maxMi = k;
  }
  const measures: ScoreMeasure[] = [];
  for (let i = 0; i <= maxMi; i++) {
    measures.push(
      mMap.get(i) || {
        n: i + 1,
        notes: [],
        rests: [[1, 1, 0, mLenTicks], [2, 1, 0, mLenTicks]],
      }
    );
  }
  const cleanTitle = fileName.replace(/\.(mid|midi)$/i, '').replace(/[_-]+/g, ' ');
  return finalizeImportedScore(cleanTitle, 'Import MIDI', measures, bpm, keyFifths, fileName);
}

/** Hardened browser Humdrum **kern parser for user-imported .krn files */
export function parseKernString(text: string, fileName: string): PianoScore {
  if (text.length > MAX_XML_BYTES) {
    throw new Error('Fichier Humdrum trop volumineux (limite 15 Mo).');
  }
  const lines = text.split(/\r?\n/);
  let title = fileName.replace(/\.krn$/i, '').replace(/[_-]+/g, ' ');
  let composer = '';
  for (const ln of lines) {
    if (ln.startsWith('!!!OTL:')) title = ln.slice(7).trim() || title;
    if (ln.startsWith('!!!COM:')) composer = ln.slice(7).trim() || composer;
  }
  const hdrIdx = lines.findIndex((l) => l.startsWith('**'));
  if (hdrIdx < 0) throw new Error('Format Humdrum (**kern) invalide.');
  const types = lines[hdrIdx].split('\t');
  const kernCols = types.map((t, i) => (t === '**kern' ? i : -1)).filter((i) => i >= 0);
  if (kernCols.length === 0) throw new Error('Aucune colonne **kern trouvée.');

  const measures: ScoreMeasure[] = [];
  let curM: ScoreMeasure = { n: 1, key: 0, time: [4, 4], clefs: ['G2', 'F4'], notes: [], rests: [] };
  const ticks = kernCols.map(() => 0);
  let bpm = 96;
  let curKey = 0;
  let curTime: [number, number] = [4, 4];
  let totalNotes = 0;

  for (let li = hdrIdx + 1; li < lines.length && measures.length < MAX_MEASURES && totalNotes < MAX_NOTES; li++) {
    const ln = lines[li].trim();
    if (!ln || ln.startsWith('!')) continue;
    if (ln.startsWith('*-')) break;
    if (ln.startsWith('=')) {
      if (curM.notes.length || curM.rests.length) measures.push(curM);
      const mNum = Number(ln.match(/\d+/)?.[0] || curM.n + 1);
      const isFirst = measures.length === 0;
      curM = {
        n: Number.isFinite(mNum) ? mNum : measures.length + 1,
        notes: [],
        rests: [],
        ...(isFirst ? { key: curKey, time: [...curTime] as [number, number], clefs: ['G2', 'F4'] as [ClefCode, ClefCode] } : {}),
      };
      ticks.fill(0);
      continue;
    }
    const toks = ln.split('\t');
    if (ln.startsWith('*')) {
      for (const tk of toks) {
        const km = tk.match(/^\*k\[([a-g#-]*)\]$/);
        if (km) {
          const s = km[1];
          const rawK = s.includes('#') ? (s.match(/#/g) || []).length : -(s.match(/-/g) || []).length;
          curKey = Math.max(-7, Math.min(7, rawK));
          curM.key = curKey;
        }
        const mm = tk.match(/^\*M(\d+)\/(\d+)/);
        if (mm) {
          const b = Math.max(1, Math.min(32, Number(mm[1])));
          const bt = Math.max(1, Math.min(64, Number(mm[2])));
          curTime = [b, bt];
          curM.time = [...curTime];
        }
        const bm = tk.match(/^\*MM(\d+)/);
        if (bm) bpm = Math.max(36, Math.min(220, Number(bm[1])));
      }
      continue;
    }
    kernCols.forEach((colIdx, ki) => {
      if (totalNotes >= MAX_NOTES) return;
      const tok = toks[colIdx];
      if (!tok || tok === '.') return;
      const staff: 1 | 2 = kernCols.length >= 2 && ki < Math.ceil(kernCols.length / 2) ? 2 : 1;
      let maxDur = 0;
      for (const sub of tok.split(' ')) {
        if (totalNotes >= MAX_NOTES) break;
        const dm = sub.match(/(\d+)(\.*)/);
        if (!dm) continue;
        const recip = Number(dm[1]);
        if (recip !== 0 && (recip < 1 || recip > 128)) continue;
        const dots = Math.min(2, dm[2].length);
        let dur = recip === 0 ? DIVISIONS * 8 : (DIVISIONS * 4) / recip;
        if (dots === 1) dur *= 1.5;
        if (dots >= 2) dur *= 1.75;
        dur = Math.max(4, Math.min(DIVISIONS * 64, Math.round(dur)));
        if (sub.includes('r')) {
          curM.rests.push([staff, 1, ticks[ki], dur]);
          maxDur = Math.max(maxDur, dur);
          continue;
        }
        const pm = sub.match(/([a-gA-G]+)([#-n]*)/);
        if (!pm) continue;
        const letters = pm[1];
        const accs = pm[2];
        const ch = letters[0];
        const oct = ch === ch.toLowerCase() ? 3 + letters.length : 4 - letters.length;
        const stepS = ch.toUpperCase();
        const stIdx = STEP_INDEX[stepS] ?? 0;
        const alter = (accs.match(/#/g) || []).length - (accs.match(/-/g) || []).length;
        const midi = (oct + 1) * 12 + STEP_SEMI[stIdx] + alter;
        if (midi >= 21 && midi <= 108) {
          let flags = 0;
          if (sub.includes('[')) flags |= FLAG_TIE_START;
          if (sub.includes(']')) flags |= FLAG_TIE_STOP;
          if (dots === 1) flags |= FLAG_DOTTED;
          curM.notes.push([staff, 1, ticks[ki], dur, midi, stIdx, oct, accs.includes('n') ? 0 : alter || null, flags]);
          totalNotes++;
        }
        maxDur = Math.max(maxDur, dur);
      }
      ticks[ki] = Math.min(DIVISIONS * 128, ticks[ki] + maxDur);
    });
  }
  if ((curM.notes.length || curM.rests.length) && measures.length < MAX_MEASURES) {
    measures.push(curM);
  }
  if (measures.length < 1) throw new Error('Aucune mesure valide trouvée.');
  return finalizeImportedScore(title, composer, measures, bpm, curKey, fileName);
}

/** Universal hardened client-side score importer (.mxl, .musicxml, .xml, .mid, .midi, .krn) */
export async function importScoreFile(file: File): Promise<PianoScore> {
  const name = file.name || 'partition';
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error('Fichier trop volumineux (limite 12 Mo).');
  }
  const lower = name.toLowerCase();
  if (lower.endsWith('.mscz')) {
    throw new Error('Les fichiers MuseScore (.mscz) doivent être exportés en MusicXML (.mxl) ou MIDI (.mid).');
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error('Fichier trop volumineux (limite 12 Mo).');
  }

  if (lower.endsWith('.mid') || lower.endsWith('.midi')) {
    return parseMidiBytes(buf, name);
  }
  if (lower.endsWith('.krn')) {
    return parseKernString(new TextDecoder('utf-8').decode(buf), name);
  }
  if (lower.endsWith('.mxl')) {
    let entryCount = 0;
    const entries = unzipSync(buf, {
      filter(entry) {
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          throw new Error('Archive MXL refusée : trop de fichiers internes.');
        }
        const ename = entry.name || '';
        if (ename.startsWith('/') || ename.includes('..') || ename.includes('\\')) {
          return false;
        }
        if ((entry.originalSize ?? 0) > MAX_XML_BYTES) {
          throw new Error('Archive MXL refusée : contenu décompressé trop volumineux.');
        }
        return /\.(musicxml|xml)$/i.test(ename);
      },
    });
    const keys = Object.keys(entries);
    const xmlName =
      keys.find((k) => !k.includes('META-INF') && /\.(musicxml|xml)$/i.test(k)) ||
      keys.find((k) => /\.(musicxml|xml)$/i.test(k));
    if (!xmlName) throw new Error('Archive musicale vide ou format non supporté.');
    const xmlBytes = entries[xmlName];
    if (xmlBytes.byteLength > MAX_XML_BYTES) {
      throw new Error('Partition compressée trop volumineuse (limite 15 Mo).');
    }
    const xmlText = new TextDecoder('utf-8').decode(xmlBytes);
    return parseMusicXmlString(xmlText, name);
  }
  if (lower.endsWith('.musicxml') || lower.endsWith('.xml')) {
    return parseMusicXmlString(new TextDecoder('utf-8').decode(buf), name);
  }
  throw new Error('Formats pris en charge : .mxl, .musicxml, .xml, .mid, .midi, .krn');
}
