"""Flask application: museum guide script swapping.

Two roles are supported, selected by the ``APP_ROLE`` environment variable:

* ``librarian`` – editing pages only (the Docker Compose ``librarian``
  service);
* ``visitor``   – listening pages only (the Docker Compose ``visitor``
  service);
* ``both``      – everything enabled, used by local tests.

The two containers share one SQLite database file and one audio directory
through a shared volume.
"""

from __future__ import annotations

import os
import sqlite3
import time
import uuid
from dataclasses import dataclass

from flask import (
    Flask,
    abort,
    flash,
    g,
    redirect,
    render_template,
    request,
    send_from_directory,
    url_for,
)
from werkzeug.utils import secure_filename

from . import db

MAX_UPLOAD_BYTES = 2 * 1024 * 1024  # 2 MB hard limit
ALLOWED_AUDIO_PREFIXES = (b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2",
                          b"\xff\xfa")


@dataclass
class Config:
    db_path: str
    audio_dir: str
    role: str  # 'librarian' | 'visitor' | 'both'


def create_app(config: Config | None = None) -> Flask:
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES
    app.secret_key = os.environ.get("FLASK_SECRET_KEY", "dev-secret-change-me")

    cfg = config or Config(
        db_path=os.environ.get(
            "GUIDE_DB_PATH", os.path.join("instance", "guide.db")
        ),
        audio_dir=os.environ.get(
            "GUIDE_AUDIO_DIR", os.path.join("instance", "audio")
        ),
        role=os.environ.get("APP_ROLE", "both"),
    )
    app.config["GUIDE"] = cfg
    os.makedirs(cfg.audio_dir, exist_ok=True)
    db.init_db(cfg.db_path)

    def get_conn() -> sqlite3.Connection:
        if "conn" not in g:
            g.conn = db.connect(cfg.db_path)
        return g.conn

    @app.teardown_appcontext
    def close_conn(_exc):
        conn = g.pop("conn", None)
        if conn is not None:
            conn.close()

    def require_role(role: str) -> None:
        if cfg.role not in (role, "both"):
            abort(404)

    # ------------------------------------------------------------------ errors
    @app.errorhandler(413)
    def too_large(_e):
        return render_template("error.html",
                               message="录音超过 2 MB 上限，已拒绝上传。"), 413

    @app.errorhandler(400)
    @app.errorhandler(404)
    @app.errorhandler(409)
    def api_error(e):
        # 团体播放接口全部由前端 fetch 调用，返回 JSON 便于展示与对账；
        # 其余路径（角色隔离、越权访问等）保持 HTML 错误页行为。
        if request.path.startswith(("/librarian/group", "/visitor/group")):
            return {"error": e.description}, e.code
        return render_template("error.html", message=e.description), e.code

    # ------------------------------------------------------------- librarian
    @app.route("/", methods=["GET"])
    def root():
        if cfg.role == "visitor":
            return redirect(url_for("visitor_home"))
        return redirect(url_for("librarian_home"))

    @app.route("/librarian", methods=["GET"])
    def librarian_home():
        require_role("librarian")
        conn = get_conn()
        exhibit = db.get_exhibit(conn)
        sentences = db.list_sentences(conn)
        pub = db.active_publication(conn)
        items = db.publication_items(conn, pub["id"]) if pub else []
        return render_template(
            "librarian.html",
            exhibit=exhibit,
            sentences=[dict(s, status=db.sentence_status(s)) for s in sentences],
            publication=pub,
            pub_items=items,
            max_mb=2,
        )

    @app.route("/librarian/sentences/<int:position>/text", methods=["POST"])
    def edit_text(position: int):
        require_role("librarian")
        conn = get_conn()
        expected = _int_form("text_version")
        new_text = (request.form.get("text") or "").strip()
        if not new_text:
            flash("解说词不能为空。", "error")
            return redirect(url_for("librarian_home"))

        with db.immediate(conn):
            row = db.get_sentence(conn, position)
            if row is None:
                abort(404)
            if row["text_version"] != expected:
                flash(
                    f"第 {position} 句的解说词已在其他窗口被修改，"
                    "请刷新页面后按最新稿再改。",
                    "error",
                )
                return redirect(url_for("librarian_home"))
            if new_text == row["text"]:
                flash("解说词没有变化。", "info")
                return redirect(url_for("librarian_home"))
            # 改词：版本号 +1，此前的确认随之失效，录音保留但标记为待补录。
            conn.execute(
                """UPDATE sentence
                   SET text = ?, text_version = text_version + 1,
                       confirmed = 0, confirm_text_ver = NULL,
                       confirm_audio_ver = NULL
                   WHERE position = ?""",
                (new_text, position),
            )
        flash(f"第 {position} 句解说词已修改，需要补录后重新确认。", "ok")
        return redirect(url_for("librarian_home"))

    @app.route("/librarian/sentences/<int:position>/audio", methods=["POST"])
    def upload_audio(position: int):
        require_role("librarian")
        conn = get_conn()
        expected_text_ver = _int_form("text_version")
        file = request.files.get("audio")
        if file is None or not file.filename:
            flash("没有选择录音文件。", "error")
            return redirect(url_for("librarian_home"))
        if not file.filename.lower().endswith(".mp3"):
            flash("只接受 .mp3 文件。", "error")
            return redirect(url_for("librarian_home"))

        head = file.stream.read(4)
        file.stream.seek(0)
        if not any(head.startswith(p) for p in ALLOWED_AUDIO_PREFIXES):
            flash("文件内容不是有效的 MP3 录音，已拒绝。", "error")
            return redirect(url_for("librarian_home"))

        with db.immediate(conn):
            row = db.get_sentence(conn, position)
            if row is None:
                abort(404)
            # 规则：上传时若那句词已经改过（页面版本过期），退回录音。
            if row["text_version"] != expected_text_ver:
                flash(
                    f"第 {position} 句的解说词已在别处修改，"
                    "请按最新稿重新录制后再上传，本次录音已退回。",
                    "error",
                )
                return redirect(url_for("librarian_home"))

            filename = f"{uuid.uuid4().hex}.mp3"
            secure = secure_filename(filename)  # uuid hex, kept for defence
            file.save(os.path.join(cfg.audio_dir, secure))
            conn.execute(
                """UPDATE sentence
                   SET audio_file = ?,
                       audio_version = audio_version + 1,
                       audio_text_version = ?,
                       confirmed = 0, confirm_text_ver = NULL,
                       confirm_audio_ver = NULL
                   WHERE position = ?""",
                (secure, row["text_version"], position),
            )
            # 旧文件刻意保留：已上架版仍可能在游客端播放中。
        flash(f"第 {position} 句新录音已保存，请试听后确认。", "ok")
        return redirect(url_for("librarian_home"))

    @app.route("/librarian/sentences/<int:position>/confirm", methods=["POST"])
    def confirm_sentence(position: int):
        require_role("librarian")
        conn = get_conn()
        expected_text_ver = _int_form("text_version")
        expected_audio_ver = _int_form("audio_version")

        with db.immediate(conn):
            row = db.get_sentence(conn, position)
            if row is None:
                abort(404)
            # 规则：确认时若试听的录音已被换掉（或词又改过），退回确认。
            if (row["text_version"] != expected_text_ver
                    or row["audio_version"] != expected_audio_ver):
                flash(
                    f"第 {position} 句在你试听后发生了换稿或换录音，"
                    "请重新试听最新录音后再确认，本次确认已退回。",
                    "error",
                )
                return redirect(url_for("librarian_home"))
            if row["audio_file"] is None:
                flash(f"第 {position} 句还没有录音，无法确认。", "error")
                return redirect(url_for("librarian_home"))
            conn.execute(
                """UPDATE sentence
                   SET confirmed = 1, confirm_text_ver = ?,
                       confirm_audio_ver = ?
                   WHERE position = ?""",
                (row["text_version"], row["audio_version"], position),
            )
        flash(f"第 {position} 句已按现稿确认。", "ok")
        return redirect(url_for("librarian_home"))

    @app.route("/librarian/publish", methods=["POST"])
    def publish():
        require_role("librarian")
        conn = get_conn()
        with db.immediate(conn):
            sentences = db.list_sentences(conn)
            if not db.all_confirmed_current(conn):
                # 上架被拒：不动 publication 表，原版保持 is_active。
                detail = "；".join(
                    f"第{s['position']}句：{db.sentence_status(s)}"
                    for s in sentences
                )
                flash(f"上架被拒，仍保留原版上架。未完成项：{detail}", "error")
                return redirect(url_for("librarian_home"))

            cur = conn.execute(
                "INSERT INTO publication(created_at, is_active) VALUES (?, 0)",
                (db.utcnow(),),
            )
            new_id = cur.lastrowid
            for s in sentences:
                conn.execute(
                    """INSERT INTO publication_item
                       (publication_id, position, text, audio_file)
                       VALUES (?, ?, ?, ?)""",
                    (new_id, s["position"], s["text"], s["audio_file"]),
                )
            conn.execute("UPDATE publication SET is_active = 0 WHERE is_active = 1")
            conn.execute(
                "UPDATE publication SET is_active = 1 WHERE id = ?", (new_id,)
            )
        flash(f"新版（第 {new_id} 版）已整版上架。", "ok")
        return redirect(url_for("librarian_home"))

    @app.route("/librarian/audio/<path:filename>")
    def librarian_audio(filename: str):
        require_role("librarian")
        conn = get_conn()
        # 馆员可以试听工作稿中的任意句子录音（含尚未上架的新录音）。
        owned = conn.execute(
            "SELECT 1 FROM sentence WHERE audio_file = ?", (filename,)
        ).fetchone()
        if owned is None or filename != secure_filename(filename):
            abort(404)
        return send_from_directory(cfg.audio_dir, filename, mimetype="audio/mpeg")

    # ------------------------------------------------- librarian group session
    def _json_body() -> dict:
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            abort(400, description="JSON object body required")
        return data

    def _group_payload(conn, session: sqlite3.Row, now: float) -> dict:
        """Snapshot of the group plus the pinned playlist, for the librarian."""
        items = [
            {
                "position": r["position"],
                "text": r["text"],
                "audio_url": url_for(
                    "visitor_audio",
                    publication_id=session["publication_id"],
                    filename=r["audio_file"],
                ),
            }
            for r in db.group_publication_items(conn, session)
        ]
        return {
            "session_id": session["id"],
            "publication_id": session["publication_id"],
            "position": session["position"],
            "state": session["state"],
            "base_pos": session["base_pos"],
            "started_at": session["started_at"],
            "version": session["version"],
            "server_time": now,
            "items": items,
        }

    @app.route("/librarian/group", methods=["GET"])
    def librarian_group_get():
        require_role("librarian")
        conn = get_conn()
        session = db.active_group_session(conn)
        if session is None:
            return {"session": None}
        return {"session": _group_payload(conn, session, time.time())}

    @app.route("/librarian/group/start", methods=["POST"])
    def librarian_group_start():
        """开讲：锁定当前上架版，从该版的某一句首播。同一时间只带一个团。"""
        require_role("librarian")
        conn = get_conn()
        data = _json_body()
        try:
            position = int(data.get("position"))
        except (TypeError, ValueError):
            abort(400, description="missing/invalid position")
        with db.immediate(conn):
            if db.active_group_session(conn) is not None:
                abort(409, description="已有团体在进行中，请先结束当前团体")
            pub = db.active_publication(conn)
            if pub is None:
                abort(409, description="尚无上架版，无法开讲")
            valid = {
                r["position"] for r in db.publication_items(conn, pub["id"])
            }
            if position not in valid:
                abort(400, description="所选句子不在当前上架版中")
            session = db.create_group_session(conn, pub["id"], position, time.time())
        return _group_payload(conn, session, time.time())

    @app.route("/librarian/group/pause", methods=["POST"])
    def librarian_group_pause():
        require_role("librarian")
        conn = get_conn()
        data = _json_body()
        with db.immediate(conn):
            session = db.active_group_session(conn)
            if session is None:
                abort(404, description="没有进行中的团体")
            if session["state"] != "playing":
                abort(409, description="团体当前不在播放中")
            # 以服务端时间线为准冻结进度，不信任前端自报的 currentTime。
            now = time.time()
            pos = max(now - session["started_at"] + session["base_pos"], 0.0)
            session = db.update_group_session(
                conn, session["id"], state="paused", base_pos=pos
            )
        return _group_payload(conn, session, time.time())

    @app.route("/librarian/group/resume", methods=["POST"])
    def librarian_group_resume():
        require_role("librarian")
        conn = get_conn()
        with db.immediate(conn):
            session = db.active_group_session(conn)
            if session is None:
                abort(404, description="没有进行中的团体")
            if session["state"] != "paused":
                abort(409, description="团体当前不在暂停状态")
            now = time.time()
            session = db.update_group_session(
                conn,
                session["id"],
                state="playing",
                started_at=now,
                base_pos=session["base_pos"],
            )
        return _group_payload(conn, session, time.time())

    @app.route("/librarian/group/switch", methods=["POST"])
    def librarian_group_switch():
        """切到同版另一句：新句从头播，版本号 +1 让所有游客换源。"""
        require_role("librarian")
        conn = get_conn()
        data = _json_body()
        try:
            position = int(data.get("position"))
        except (TypeError, ValueError):
            abort(400, description="missing/invalid position")
        with db.immediate(conn):
            session = db.active_group_session(conn)
            if session is None:
                abort(404, description="没有进行中的团体")
            valid = {
                r["position"]
                for r in db.group_publication_items(conn, session)
            }
            if position not in valid:
                abort(400, description="所选句子不在本团体锁定的上架版中")
            now = time.time()
            session = db.update_group_session(
                conn,
                session["id"],
                state="playing",
                position=position,
                started_at=now,
                base_pos=0.0,
            )
        return _group_payload(conn, session, time.time())

    @app.route("/librarian/group/tick", methods=["POST"])
    def librarian_group_tick():
        """馆员端周期心跳：把本端播放位置回写时间线，修正漂移与缓冲抖动。

        只在 playing 时接受；以服务端时钟重定基准（rebase），进度单调不减。
        """
        require_role("librarian")
        conn = get_conn()
        data = _json_body()
        try:
            current = float(data.get("current_time"))
        except (TypeError, ValueError):
            abort(400, description="missing/invalid current_time")
        current = max(0.0, current)
        with db.immediate(conn):
            session = db.active_group_session(conn)
            if session is None:
                abort(404, description="没有进行中的团体")
            if session["state"] != "playing":
                # 状态已被暂停/结束等操作改变：拒绝心跳，让前端按最新状态对齐。
                abort(409, description="团体当前不在播放中")
            now = time.time()
            old_pos = now - session["started_at"] + session["base_pos"]
            if current + 0.5 < old_pos:
                # 明显回拉（超过半秒）才拒绝：前端缓冲恢复、定时器抖动等
                # 造成的小漂移允许用馆员本端实际播放位置重定基准。
                abort(409, description="心跳进度明显落后于团体时间线")
            session = db.update_group_session(
                conn,
                session["id"],
                state="playing",
                started_at=now,
                base_pos=current,
            )
        return _group_payload(conn, session, time.time())

    @app.route("/librarian/group/end", methods=["POST"])
    def librarian_group_end():
        require_role("librarian")
        conn = get_conn()
        with db.immediate(conn):
            session = db.active_group_session(conn)
            if session is None:
                abort(404, description="没有进行中的团体")
            db.close_group_session(conn, session["id"])
        return {"ok": True}

    # --------------------------------------------------------------- visitor
    @app.route("/visitor", methods=["GET"])
    def visitor_home():
        require_role("visitor")
        conn = get_conn()
        pub = db.active_publication(conn)
        if pub is None:
            return render_template("visitor.html", publication=None, items=[])
        items = db.publication_items(conn, pub["id"])
        return render_template(
            "visitor.html", publication=pub, items=items
        )

    @app.route("/visitor/start", methods=["GET"])
    def visitor_start():
        """Called when the visitor starts playing from the beginning.

        Pins whichever publication is active at that moment; a later
        republish does not change the pinned playlist.
        """
        require_role("visitor")
        conn = get_conn()
        pub = db.active_publication(conn)
        if pub is None:
            return {"publication_id": None, "items": []}
        items = [
            {
                "position": r["position"],
                "text": r["text"],
                "audio_url": url_for(
                    "visitor_audio",
                    publication_id=pub["id"],
                    filename=r["audio_file"],
                ),
            }
            for r in db.publication_items(conn, pub["id"])
        ]
        return {"publication_id": pub["id"], "items": items}

    @app.route("/visitor/audio/<int:publication_id>/<path:filename>")
    def visitor_audio(publication_id: int, filename: str):
        require_role("visitor")
        conn = get_conn()
        # 只能取该上架版快照里登记过的文件，防止路径遍历和越权。
        owned = conn.execute(
            """SELECT 1 FROM publication_item
               WHERE publication_id = ? AND audio_file = ?""",
            (publication_id, filename),
        ).fetchone()
        if owned is None or filename != secure_filename(filename):
            abort(404)
        return send_from_directory(cfg.audio_dir, filename, mimetype="audio/mpeg")

    @app.route("/visitor/group", methods=["GET"])
    def visitor_group_get():
        """游客「跟团收听」轮询的唯一数据源：团体当前状态 + 锁定版播放列表。

        游客按返回的时间线自行换算当前进度，从团体当前进度接入；
        暂停期间加入则拿到固定的 base_pos，停在团体的暂停位置。
        """
        require_role("visitor")
        conn = get_conn()
        session = db.active_group_session(conn)
        if session is None:
            return {"session": None, "server_time": time.time()}
        payload = _group_payload(conn, session, time.time())
        return {"session": payload, "server_time": time.time()}

    @app.route("/healthz")
    def healthz():
        return {"status": "ok", "role": cfg.role}

    return app


def _int_form(name: str) -> int:
    try:
        return int(request.form.get(name, ""))
    except (TypeError, ValueError):
        abort(400, description=f"missing/invalid form field: {name}")
