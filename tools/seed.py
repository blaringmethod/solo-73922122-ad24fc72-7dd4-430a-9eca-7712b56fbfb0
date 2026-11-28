"""Initialise the exhibit: three sentences, three MP3 recordings,
and publication v1 (the original on-shelf version).

Run once before starting the app (the Docker entrypoint runs it too).
Safe to re-run: it does nothing if the exhibit already exists.
"""

from __future__ import annotations

import math
import os
import struct
import sys

# Allow `python -m tools.seed` and `python tools/seed.py`.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import db  # noqa: E402

EXHIBIT_NAME = "青花缠枝莲纹梅瓶"
SENTENCES = [
    "这件青花梅瓶烧制于明代永乐年间，高三十六厘米。",
    "瓶身以苏麻离青料绘缠枝莲纹，发色浓艳、铁锈斑自然。",
    "梅瓶原用于储酒，后世逐渐演变为厅堂陈设瓷。",
]
# 每句一个不同频率的提示音，方便人工试听时区分三句。
TONE_HZ = [440.0, 554.0, 659.0]
SAMPLE_RATE = 24000
DURATION_SEC = 1.2


def _pcm_samples(freq: float) -> bytes:
    total = int(SAMPLE_RATE * DURATION_SEC)
    out = bytearray()
    for i in range(total):
        # 轻微淡入淡出，避免爆音。
        fade = min(1.0, i / 800.0, (total - i) / 800.0)
        sample = int(0.25 * fade * 32767 * math.sin(2 * math.pi * freq * i / SAMPLE_RATE))
        out += struct.pack("<h", sample)
    return bytes(out)


def make_mp3(path: str, freq: float) -> None:
    pcm = _pcm_samples(freq)
    try:
        import lameenc  # type: ignore
    except ImportError:  # pragma: no cover - fallback for envs without lameenc
        _write_minimal_mp3(path)
        return
    enc = lameenc.Encoder()
    enc.set_bit_rate(64)
    enc.set_in_sample_rate(SAMPLE_RATE)
    enc.set_channels(1)
    enc.set_quality(2)
    encoded = enc.encode(pcm) + enc.flush()
    with open(path, "wb") as fh:
        fh.write(encoded)


def _write_minimal_mp3(path: str) -> None:
    """Fallback: a valid MPEG-1 Layer III frame repeated (~silence)."""
    frame = bytes([0xFF, 0xFB, 0x90, 0x00]) + b"\x00" * 413
    with open(path, "wb") as fh:
        fh.write(frame * 24)


def seed(db_path: str, audio_dir: str) -> None:
    os.makedirs(audio_dir, exist_ok=True)
    db.init_db(db_path)
    conn = db.connect(db_path)
    try:
        existing = conn.execute("SELECT 1 FROM exhibit WHERE id = 1").fetchone()
        if existing:
            print("seed: exhibit already initialised, skipping")
            return
        with db.immediate(conn):
            conn.execute(
                "INSERT INTO exhibit(id, name, sentence_n) VALUES (1, ?, 3)",
                (EXHIBIT_NAME,),
            )
            audio_files = []
            for pos, text in enumerate(SENTENCES, start=1):
                fname = f"seed-v1-s{pos}.mp3"
                make_mp3(os.path.join(audio_dir, fname), TONE_HZ[pos - 1])
                audio_files.append(fname)
                conn.execute(
                    """INSERT INTO sentence
                       (position, text, text_version, audio_file, audio_version,
                        audio_text_version, confirmed, confirm_text_ver,
                        confirm_audio_ver)
                       VALUES (?, ?, 1, ?, 1, 1, 1, 1, 1)""",
                    (pos, text, fname),
                )
            cur = conn.execute(
                "INSERT INTO publication(created_at, is_active) VALUES (?, 1)",
                (db.utcnow(),),
            )
            pub_id = cur.lastrowid
            for pos, (text, fname) in enumerate(zip(SENTENCES, audio_files), start=1):
                conn.execute(
                    """INSERT INTO publication_item
                       (publication_id, position, text, audio_file)
                       VALUES (?, ?, ?, ?)""",
                    (pub_id, pos, text, fname),
                )
        print(f"seed: exhibit '{EXHIBIT_NAME}', publication v{pub_id} created")
    finally:
        conn.close()


if __name__ == "__main__":
    seed(
        os.environ.get("GUIDE_DB_PATH", os.path.join("instance", "guide.db")),
        os.environ.get("GUIDE_AUDIO_DIR", os.path.join("instance", "audio")),
    )
