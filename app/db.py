"""SQLite access layer.

The database stores one exhibit with three narration sentences.

Concurrency model
-----------------
Every state-changing request carries the version numbers the page was
rendered with.  Mutations use compare-and-swap style UPDATEs, so a stale
tab can never silently overwrite newer work:

* changing a word bumps ``text_version`` and invalidates the confirmed
  recording of that sentence (it must be re-recorded);
* swapping the recording bumps ``audio_version`` and invalidates the
  previous listening confirmation (it must be re-auditioned and
  re-confirmed);
* a publication only succeeds when all three sentences are confirmed
  against their *current* text, otherwise the published version is
  left untouched.
"""

from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone

SCHEMA = """
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS exhibit (
    id           INTEGER PRIMARY KEY CHECK (id = 1),
    name         TEXT NOT NULL,
    sentence_n   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sentence (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    position           INTEGER NOT NULL UNIQUE,
    text               TEXT NOT NULL,
    text_version       INTEGER NOT NULL DEFAULT 1,
    audio_file         TEXT,
    audio_version      INTEGER NOT NULL DEFAULT 0,
    audio_text_version INTEGER,          -- text_version the recording was made for
    confirmed          INTEGER NOT NULL DEFAULT 0,
    confirm_text_ver   INTEGER,          -- text_version confirmed
    confirm_audio_ver  INTEGER           -- audio_version confirmed
);

CREATE TABLE IF NOT EXISTS publication (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    is_active  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS publication_item (
    publication_id INTEGER NOT NULL REFERENCES publication(id),
    position       INTEGER NOT NULL,
    text           TEXT NOT NULL,
    audio_file     TEXT NOT NULL,
    PRIMARY KEY (publication_id, position)
);
"""


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connect(db_path: str) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(db_path) or ".", exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


@contextmanager
def immediate(conn: sqlite3.Connection):
    """Serialise writers (SQLite allows only one writer at a time)."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def init_db(db_path: str) -> None:
    conn = connect(db_path)
    try:
        conn.executescript(SCHEMA)
    finally:
        conn.close()


def get_exhibit(conn: sqlite3.Connection) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM exhibit WHERE id = 1").fetchone()
    if row is None:
        raise RuntimeError("exhibit not initialised; run seed first")
    return row


def list_sentences(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM sentence ORDER BY position"
    ).fetchall()


def get_sentence(conn: sqlite3.Connection, position: int) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM sentence WHERE position = ?", (position,)
    ).fetchone()


def sentence_status(row: sqlite3.Row) -> str:
    """Human-readable state for the librarian page."""
    if row["audio_file"] is None:
        return "待补录"
    if row["audio_text_version"] != row["text_version"]:
        return "改词后待补录"
    if not row["confirmed"]:
        return "已上传，待试听确认"
    if (row["confirm_text_ver"] != row["text_version"]
            or row["confirm_audio_ver"] != row["audio_version"]):
        return "换录音后待重新确认"
    return "已按现稿确认"


def active_publication(conn: sqlite3.Connection) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM publication WHERE is_active = 1 ORDER BY id DESC LIMIT 1"
    ).fetchone()


def publication_items(
    conn: sqlite3.Connection, publication_id: int
) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM publication_item WHERE publication_id = ? ORDER BY position",
        (publication_id,),
    ).fetchall()


def all_confirmed_current(conn: sqlite3.Connection) -> bool:
    """True only when every sentence's confirmation matches current text/audio."""
    rows = list_sentences(conn)
    if len(rows) != 3 or any(r["audio_file"] is None for r in rows):
        return False
    for r in rows:
        if not (
            r["confirmed"]
            and r["confirm_text_ver"] == r["text_version"]
            and r["confirm_audio_ver"] == r["audio_version"]
            and r["audio_text_version"] == r["text_version"]
        ):
            return False
    return True
