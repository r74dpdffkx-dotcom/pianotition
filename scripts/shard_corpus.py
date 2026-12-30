#!/usr/bin/env python3
"""
Shard the canonical score pack into 64 static HTTP-friendly packs (< 1 MB each)
under ./public/data/packs/ so Partitura runs 100% statically on GitHub Pages
as well as via server.js.
"""
import json
import pathlib
import shutil

NUM_SHARDS = 64


def main() -> None:
    root = pathlib.Path(__file__).resolve().parent.parent
    src_dir = root / "data"
    out_dir = root / "public" / "data"
    packs_dir = out_dir / "packs"

    pack_path = src_dir / "scores.pack"
    idx_path = src_dir / "scores.idx.json"
    cat_path = src_dir / "catalog.json.gz"

    assert pack_path.exists(), f"Missing {pack_path}"
    assert idx_path.exists(), f"Missing {idx_path}"
    assert cat_path.exists(), f"Missing {cat_path}"

    old_idx = json.loads(idx_path.read_text(encoding="utf-8"))
    sorted_ids = sorted(old_idx.keys())
    total = len(sorted_ids)
    assert total > 0, "Empty score index"

    if packs_dir.exists():
        shutil.rmtree(packs_dir)
    packs_dir.mkdir(parents=True, exist_ok=True)

    # Distribute sorted IDs evenly in contiguous chunks so composer works share shards
    shard_buckets: list[list[str]] = [[] for _ in range(NUM_SHARDS)]
    chunk_size = (total + NUM_SHARDS - 1) // NUM_SHARDS
    for i, sid in enumerate(sorted_ids):
        shard_buckets[min(NUM_SHARDS - 1, i // chunk_size)].append(sid)

    entries: dict[str, list[int]] = {}
    max_shard_bytes = 0
    total_bytes = 0

    with open(pack_path, "rb") as src_f:
        for shard_idx, bucket in enumerate(shard_buckets):
            shard_file = packs_dir / f"p{shard_idx:02d}.pack"
            offset = 0
            with open(shard_file, "wb") as dst_f:
                for sid in bucket:
                    src_off, src_len = old_idx[sid]
                    src_f.seek(src_off)
                    blob = src_f.read(src_len)
                    if len(blob) != src_len:
                        raise RuntimeError(f"Truncated blob for {sid}: expected {src_len}, got {len(blob)}")
                    dst_f.write(blob)
                    entries[sid] = [shard_idx, offset, src_len]
                    offset += src_len
            max_shard_bytes = max(max_shard_bytes, offset)
            total_bytes += offset

    out_idx = {
        "version": 2,
        "shards": NUM_SHARDS,
        "entries": entries,
    }
    (out_dir / "scores.idx.json").write_text(
        json.dumps(out_idx, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    shutil.copy2(cat_path, out_dir / "catalog.json.gz")

    print(
        f"Sharded {total} scores into {NUM_SHARDS} packs "
        f"(total={total_bytes / 1e6:.2f} MB, maxShard={max_shard_bytes / 1e3:.1f} KB)"
    )


if __name__ == "__main__":
    main()
