#!/usr/bin/env python3
"""
Rigorous 100% integrity verifier for ./data/scores.pack, scores.idx.json, catalog.json.gz.
Exits non-zero on any failure.
"""
import gzip
import json
import pathlib
import sys
from collections import Counter

def main():
    root = pathlib.Path(__file__).resolve().parent.parent
    data_dir = root / "public" / "data"
    packs_dir = data_dir / "packs"
    idx_path = data_dir / "scores.idx.json"
    cat_path = data_dir / "catalog.json.gz"

    assert packs_dir.exists(), "public/data/packs missing"
    assert idx_path.exists(), "scores.idx.json missing"
    assert cat_path.exists(), "catalog.json.gz missing"

    idx_doc = json.loads(idx_path.read_text(encoding="utf-8"))
    assert idx_doc.get("version") == 2, f"Expected index version 2, got {idx_doc.get('version')}"
    num_shards = int(idx_doc["shards"])
    idx = idx_doc["entries"]
    cat = json.loads(gzip.decompress(cat_path.read_bytes()))
    scores = cat["scores"]
    total = len(scores)
    print(f"Verifying {total} catalog entries against {num_shards} shards...")
    assert total >= 2000, f"FAIL: need >= 2000 scores, got {total}"
    assert total == len(idx), f"FAIL: catalog ({total}) != index ({len(idx)})"

    pack_size = 0
    max_shard_size = 0
    for s_idx in range(num_shards):
        sp = packs_dir / f"p{s_idx:02d}.pack"
        assert sp.exists(), f"Missing shard {sp}"
        sz = sp.stat().st_size
        pack_size += sz
        max_shard_size = max(max_shard_size, sz)
        assert sz < 1_000_000, f"FAIL: shard {sp.name} exceeds 1 MB ({sz} bytes)"
    assert pack_size < 60_000_000, f"WARN/FAIL: pack size too large: {pack_size / 1e6:.2f} MB"

    errors = []
    comp_counts = Counter()
    diff_counts = Counter()
    year_counts = Counter()
    bach_works = set()
    handles = {}

    try:
        for entry in scores:
            sid = entry["id"]
            if sid not in idx:
                errors.append(f"{sid}: missing in idx")
                continue
            shard_idx, off, length = idx[sid]
            if shard_idx not in handles:
                handles[shard_idx] = open(packs_dir / f"p{shard_idx:02d}.pack", "rb")
            pf = handles[shard_idx]
            pf.seek(off)
            blob = pf.read(length)
            if len(blob) != length:
                errors.append(f"{sid}: truncated read")
                continue
            try:
                sc = json.loads(gzip.decompress(blob))
            except Exception as e:
                errors.append(f"{sid}: decompress/json error: {e}")
                continue
            if not sc.get("composer") or not sc.get("title"):
                errors.append(f"{sid}: empty composer/title")
            ms = sc.get("measures", [])
            if len(ms) < 4:
                errors.append(f"{sid}: too few measures ({len(ms)})")
            note_cnt = 0
            onsets = set()
            bad_note = False
            for mi, m in enumerate(ms):
                for n in m.get("notes", []):
                    note_cnt += 1
                    midi = n[4]
                    dur = n[3]
                    if not (21 <= midi <= 108) or dur <= 0:
                        bad_note = True
                    if not (n[8] & 4):
                        onsets.add((mi, n[2]))
            if bad_note:
                errors.append(f"{sid}: invalid midi or durTick <= 0")
            if note_cnt < 16:
                errors.append(f"{sid}: too few notes ({note_cnt})")
            if len(onsets) < 8:
                errors.append(f"{sid}: too few distinct onsets ({len(onsets)})")
            comp_counts[sc["composer"]] += 1
            diff_counts[sc["difficulty"]] += 1
            year_counts[sc["pianoYears"]] += 1
            if sc["composer"] == "Johann Sebastian Bach":
                bach_works.add(sc.get("catalogNum", "") or sc["title"][:20])
    finally:
        for h in handles.values():
            h.close()

    print(f"Verified 100% ({total - len(errors)}/{total} OK, {len(errors)} errors)")
    if errors:
        for e in errors[:20]:
            print("  ERR:", e)
        sys.exit(1)

    bach = comp_counts["Johann Sebastian Bach"]
    mozart = comp_counts["Wolfgang Amadeus Mozart"]
    beethoven = comp_counts["Ludwig van Beethoven"]
    chopin = comp_counts["Frédéric Chopin"]
    print(f"Core repertoire: Bach={bach}, Mozart={mozart}, Beethoven={beethoven}, Chopin={chopin}")
    print(f"Unique composers: {len(comp_counts)}")
    print(f"Difficulty dist: {sorted(diff_counts.items())}")
    print(f"Years dist: {dict(year_counts)}")
    print(
        f"Total shards size: {pack_size / 1e6:.2f} MB | Max shard: {max_shard_size / 1e3:.1f} KB "
        f"| Catalog gz: {cat_path.stat().st_size / 1e6:.2f} MB"
    )

    assert bach >= 400, f"Too few Bach scores: {bach}"
    assert mozart >= 80, f"Too few Mozart scores: {mozart}"
    assert beethoven >= 120, f"Too few Beethoven scores: {beethoven}"
    assert len(comp_counts) >= 25, f"Too few composers: {len(comp_counts)}"
    for d in range(1, 10):
        assert diff_counts[d] >= 10, f"Difficulty {d} underrepresented: {diff_counts[d]}"
    print("ALL CORPUS INTEGRITY CHECKS PASSED!")

if __name__ == "__main__":
    main()
