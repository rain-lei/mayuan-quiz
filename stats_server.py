#!/usr/bin/env python3
"""
Lightweight, zero-dependency anonymous quiz accuracy & option-distribution stats server.
Uses Python 3 stdlib (ThreadingHTTPServer + sqlite3 WAL mode).
"""

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

MAX_BODY_BYTES = 262144
MAX_BATCH_ITEMS = 80
RATE_WINDOW_SEC = 60.0
RATE_MAX_POSTS = 90
RECORD_DEDUP_SEC = 600.0
RECORD_HOUR_WINDOW_SEC = 3600.0
RECORD_MAX_PER_HOUR = 400
DOUBT_RATE_MAX_PER_MIN = 20
DOUBT_TRACK_SEC = 86400.0
MAX_DEDUP_ENTRIES = 40000
SYNC_RATE_MAX_PER_MIN = 60
CAPTCHA_RATE_MAX_PER_MIN = 30
SYNC_CREATE_WINDOW_SEC = 3600.0
SYNC_CREATE_MAX_PER_HOUR = 5
MAX_SYNC_ACCOUNTS = 10000
CAPTCHA_TTL_SEC = 180.0
MAX_ACTIVE_CAPTCHAS = 4000
SYNC_TOKEN_TTL_SEC = 30 * 86400
PIN_FAIL_WINDOW_SEC = 600.0
PIN_FAIL_MAX = 6
KF2026_MAX_CARDS = 500
KF2026_MAX_BATCH = 20
KF2026_IMPORT_MAX_PER_HOUR = 80
KF2026_CREATE_MAX_PER_HOUR = 15
KF2026_NEW_ACTOR_MAX_PER_HOUR = 4
KF2026_QUOTA_LIMITS = {"single": 20, "multiple": 10, "judge": 10}
KF2026_QUOTA_TOTAL = 40
# 2026-12-08 08:10:00 Asia/Shanghai (UTC+8) = 1796688600
KF2026_OPEN_AT = int(os.environ.get("KF2026_OPEN_AT", "1796688600"))
KF2026_ADMIN_KEY = os.environ.get("KF2026_ADMIN_KEY", "").strip()
VALID_CHAPTERS = {"", "导论", "第一章", "第二章", "第三章", "第四章", "第五章", "第六章", "第七章"}
VALID_KF_CARD_TYPES = {"single", "multiple", "judge"}

ALLOWED_SYNC_KEYS = {
    "theme",
    "records",
    "wrongBook",
    "favorites",
    "doubts",
    "notes",
    "daily",
    "settings",
    "lastSession",
    "examHistory",
}

SYNC_ID_RE = re.compile(r"^[A-Z]{4}$")
SYNC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ"
CAPTCHA_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
RESERVED_SYNC_IDS = {
    s.strip().upper()
    for s in os.environ.get("RESERVED_SYNC_IDS", "").split(",")
    if SYNC_ID_RE.match(s.strip().upper())
}

VALID_CHOICE_KEYS = {"A", "B", "C", "D", "E", "F"}
VALID_JUDGE_KEYS = {"true", "false"}
VALID_SHORT_KEYS = {"mastered", "fuzzy", "wrong"}


def hash_pin(pin: str) -> str:
    salt = secrets.token_hex(8)
    digest = hashlib.sha256(f"{salt}:{pin}".encode("utf-8")).hexdigest()
    return f"{salt}:{digest}"


def verify_pin(pin: str, stored_hash: str) -> bool:
    if not stored_hash:
        return True
    if not pin or ":" not in stored_hash:
        return False
    salt, expected = stored_hash.split(":", 1)
    actual = hashlib.sha256(f"{salt}:{pin}".encode("utf-8")).hexdigest()
    return secrets.compare_digest(actual, expected)


def render_captcha_svg(code: str) -> str:
    """Generate a compact, distorted SVG graphic CAPTCHA (zero external dependencies)."""
    bg_colors = ("#f8f5ef", "#f4f6fa", "#f9f4f2", "#f3f7f4")
    fg_palette = ("#a8201a", "#1d4ed8", "#0f766e", "#7c3aed", "#b45309", "#1e293b")
    bg = secrets.choice(bg_colors)
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="136" height="44" viewBox="0 0 136 44">',
        f'<rect width="136" height="44" rx="8" fill="{bg}"/>',
    ]
    # Interference Bezier curves
    for _ in range(4):
        x1 = secrets.randbelow(25)
        y1 = 6 + secrets.randbelow(32)
        cx = 35 + secrets.randbelow(66)
        cy = secrets.randbelow(44)
        x2 = 110 + secrets.randbelow(26)
        y2 = 6 + secrets.randbelow(32)
        col = secrets.choice(fg_palette)
        parts.append(
            f'<path d="M{x1},{y1} Q{cx},{cy} {x2},{y2}" fill="none" stroke="{col}" stroke-opacity="0.28" stroke-width="1.6"/>'
        )
    # Noise dots
    for _ in range(28):
        dx = 4 + secrets.randbelow(128)
        dy = 4 + secrets.randbelow(36)
        r = 1 + (secrets.randbelow(2) * 0.6)
        col = secrets.choice(fg_palette)
        parts.append(f'<circle cx="{dx}" cy="{dy}" r="{r:.1f}" fill="{col}" fill-opacity="0.32"/>')
    # Distorted characters
    for idx, ch in enumerate(code):
        x = 16 + idx * 29 + secrets.randbelow(7)
        y = 29 + secrets.randbelow(8) - 3
        rot = secrets.randbelow(37) - 18
        fs = 23 + secrets.randbelow(5)
        col = secrets.choice(fg_palette)
        parts.append(
            f'<text x="{x}" y="{y}" font-family="ui-monospace,Consolas,Menlo,monospace" '
            f'font-size="{fs}" font-weight="800" fill="{col}" '
            f'transform="rotate({rot} {x} {y})">{ch}</text>'
        )
    parts.append("</svg>")
    return "".join(parts)


class StatsStore:
    def __init__(self, db_path: str, questions_js_path: str):
        self.db_path = db_path
        self.valid_questions, self.question_quota_sec = self._load_valid_questions(questions_js_path)
        self.lock = threading.Lock()
        self.rate_lock = threading.Lock()
        self.rate_buckets: dict[str, deque] = {}
        self.record_hour_buckets: dict[str, deque] = {}
        self.doubt_rate_buckets: dict[str, deque] = {}
        self.sync_rate_buckets: dict[str, deque] = {}
        self.captcha_rate_buckets: dict[str, deque] = {}
        self.create_buckets: dict[str, deque] = {}
        self.kf_import_buckets: dict[str, deque] = {}
        self.kf_create_buckets: dict[str, deque] = {}
        self.kf_new_actor_buckets: dict[str, deque] = {}
        self.pin_fail_buckets: dict[str, deque] = {}
        self.record_dedup: dict[str, float] = {}  # "ip:qid" -> expires_at
        self.doubt_votes: dict[str, float] = {}  # "ip:qid" -> expires_at
        self.captchas: dict[str, tuple[str, float, str]] = {}  # token -> (answer, expires_at, ip)
        self.last_rate_prune = time.monotonic()
        self._summary_cache: bytes | None = None
        self._kf2026_cache: bytes | None = None
        self.kf2026_card_types: dict[str, str] = {}

        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.hmac_key = self._load_or_create_hmac_key(db_path)
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.execute("PRAGMA synchronous=NORMAL;")
        self.conn.execute("PRAGMA busy_timeout=5000;")
        self.conn.execute("PRAGMA wal_autocheckpoint=400;")
        self._init_schema()

    @staticmethod
    def _load_or_create_hmac_key(db_path: str) -> bytes:
        key_path = os.path.join(os.path.dirname(os.path.abspath(db_path)), ".sync_hmac_key")
        try:
            if os.path.exists(key_path):
                with open(key_path, "rb") as f:
                    data = f.read().strip()
                    if len(data) >= 32:
                        return data
        except OSError:
            pass
        key = secrets.token_hex(32).encode("ascii")
        try:
            with open(key_path, "wb") as f:
                f.write(key)
            os.chmod(key_path, 0o600)
        except OSError:
            pass
        return key

    def _issue_sync_token(self, sync_id: str, pin_hash: str) -> str:
        exp = int(time.time()) + SYNC_TOKEN_TTL_SEC
        pv = hashlib.sha256((pin_hash or "").encode("utf-8")).hexdigest()[:12]
        msg = f"{sync_id}:{pv}:{exp}"
        sig = hmac.new(self.hmac_key, msg.encode("ascii"), hashlib.sha256).hexdigest()[:32]
        return f"{msg}:{sig}"

    def _verify_sync_token(self, token: str | None, sync_id: str, pin_hash: str) -> bool:
        if not token or not isinstance(token, str):
            return False
        parts = token.split(":")
        if len(parts) != 4:
            return False
        t_sid, t_pv, t_exp_str, t_sig = parts
        if t_sid != sync_id:
            return False
        try:
            exp = int(t_exp_str)
        except ValueError:
            return False
        if exp < int(time.time()):
            return False
        expected_pv = hashlib.sha256((pin_hash or "").encode("utf-8")).hexdigest()[:12]
        if not secrets.compare_digest(t_pv, expected_pv):
            return False
        msg = f"{t_sid}:{t_pv}:{t_exp_str}"
        expected_sig = hmac.new(self.hmac_key, msg.encode("ascii"), hashlib.sha256).hexdigest()[:32]
        return secrets.compare_digest(t_sig, expected_sig)

    def _issue_kf_token(self, actor_id: str | None = None) -> tuple[str, str]:
        aid = actor_id if (actor_id and re.match(r"^[0-9a-f]{16}$", actor_id)) else secrets.token_hex(8)
        exp = int(time.time()) + SYNC_TOKEN_TTL_SEC
        msg = f"kf26:{aid}:{exp}"
        sig = hmac.new(self.hmac_key, msg.encode("ascii"), hashlib.sha256).hexdigest()[:32]
        return aid, f"{msg}:{sig}"

    def _verify_kf_token(self, token: str | None) -> str | None:
        if not token or not isinstance(token, str):
            return None
        parts = token.split(":")
        if len(parts) != 4 or parts[0] != "kf26":
            return None
        aid, exp_str, sig = parts[1], parts[2], parts[3]
        if not re.match(r"^[0-9a-f]{16}$", aid):
            return None
        try:
            exp = int(exp_str)
        except ValueError:
            return None
        if exp < int(time.time()):
            return None
        msg = f"kf26:{aid}:{exp_str}"
        expected_sig = hmac.new(self.hmac_key, msg.encode("ascii"), hashlib.sha256).hexdigest()[:32]
        return aid if secrets.compare_digest(sig, expected_sig) else None

    def _check_bucket(self, buckets: dict[str, deque], ip: str, window: float, limit: int) -> bool:
        now = time.monotonic()
        with self.rate_lock:
            dq = buckets.setdefault(ip, deque())
            cutoff = now - window
            while dq and dq[0] < cutoff:
                dq.popleft()
            if len(dq) >= limit:
                return False
            dq.append(now)
            return True

    def create_captcha(self, ip: str) -> tuple[int, dict]:
        if not self._check_bucket(self.captcha_rate_buckets, ip, RATE_WINDOW_SEC, CAPTCHA_RATE_MAX_PER_MIN):
            return 429, {"ok": False, "error": "验证码获取过于频繁，请稍后再试"}
        code = "".join(secrets.choice(CAPTCHA_ALPHABET) for _ in range(4))
        token = secrets.token_hex(16)
        now = time.monotonic()
        with self.rate_lock:
            # Prune expired entries if cache grows
            if len(self.captchas) >= MAX_ACTIVE_CAPTCHAS:
                expired = [k for k, v in self.captchas.items() if v[1] <= now]
                for k in expired:
                    del self.captchas[k]
                while len(self.captchas) >= MAX_ACTIVE_CAPTCHAS:
                    self.captchas.pop(next(iter(self.captchas)))
            self.captchas[token] = (code, now + CAPTCHA_TTL_SEC, ip)
        svg = render_captcha_svg(code)
        data_uri = "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")
        return 200, {"ok": True, "token": token, "image": data_uri, "expiresIn": int(CAPTCHA_TTL_SEC)}

    def verify_captcha(self, token, code, ip: str) -> tuple[bool, str]:
        if not isinstance(token, str) or not isinstance(code, str) or not token.strip() or not code.strip():
            return False, "请先输入人机图形验证码"
        tok = token.strip()
        ans = re.sub(r"\s+", "", code).upper()
        now = time.monotonic()
        with self.rate_lock:
            entry = self.captchas.pop(tok, None)  # Single-use: consume immediately
        if not entry:
            return False, "图形验证码已失效，请点击刷新后重试"
        expected, exp_at, orig_ip = entry
        if exp_at < now:
            return False, "图形验证码已过期，请点击刷新"
        if orig_ip != ip:
            return False, "验证环境不匹配，请刷新图形验证码重试"
        if not secrets.compare_digest(ans, expected):
            return False, "图形验证码错误，请刷新后重新输入"
        return True, ""

    def _load_valid_questions(self, questions_js_path: str) -> tuple[dict[str, str], dict[str, str]]:
        """Return ({ q_id: section }, { q_id: quota_section }) whitelist from questions.js."""
        valid: dict[str, str] = {}
        quota_sec: dict[str, str] = {}
        if not questions_js_path or not os.path.exists(questions_js_path):
            return valid, quota_sec
        with open(questions_js_path, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if raw.startswith("window.QUESTION_BANK"):
            idx = raw.find("[")
            raw = raw[idx:]
            if raw.endswith(";"):
                raw = raw[:-1]
        data = json.loads(raw)
        for q in data:
            qid = q.get("id")
            sec = q.get("section")
            if isinstance(qid, str) and isinstance(sec, str):
                valid[qid] = sec
                if sec == "multiple" or q.get("multiSelect") or q.get("multiInSingle"):
                    quota_sec[qid] = "multiple"
                elif sec == "judge":
                    quota_sec[qid] = "judge"
                else:
                    quota_sec[qid] = "single"
        return valid, quota_sec

    def _init_schema(self):
        with self.lock:
            self.conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS question_stats (
                    q_id TEXT PRIMARY KEY,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    correct INTEGER NOT NULL DEFAULT 0,
                    doubts INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS option_stats (
                    q_id TEXT NOT NULL,
                    opt_key TEXT NOT NULL,
                    count INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (q_id, opt_key)
                );
                CREATE TABLE IF NOT EXISTS user_sync (
                    sync_id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    pin_hash TEXT NOT NULL DEFAULT '',
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kf2026_existing (
                    q_id TEXT PRIMARY KEY,
                    freq INTEGER NOT NULL DEFAULT 1,
                    last_at INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS kf2026_cards (
                    card_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    stem TEXT NOT NULL,
                    answer_text TEXT NOT NULL,
                    explanation TEXT NOT NULL DEFAULT '',
                    chapter TEXT NOT NULL DEFAULT '',
                    q_type TEXT NOT NULL DEFAULT 'single',
                    freq INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    last_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kf2026_votes (
                    actor_id TEXT NOT NULL,
                    item_id TEXT NOT NULL,
                    quota_sec TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (actor_id, item_id)
                );
                CREATE TABLE IF NOT EXISTS kf2026_commits (
                    rev INTEGER PRIMARY KEY AUTOINCREMENT,
                    commit_hash TEXT NOT NULL,
                    action TEXT NOT NULL,
                    actor_id TEXT NOT NULL,
                    ip_hash TEXT NOT NULL DEFAULT '',
                    summary TEXT NOT NULL,
                    diff_json TEXT NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    reverted INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kf2026_banned (
                    target TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    reason TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL
                );
                """
            )
            card_cols = {r[1] for r in self.conn.execute("PRAGMA table_info(kf2026_cards)")}
            if "q_type" not in card_cols:
                self.conn.execute("ALTER TABLE kf2026_cards ADD COLUMN q_type TEXT NOT NULL DEFAULT 'single'")
            self.kf2026_card_types = {
                r[0]: (r[1] if r[1] in VALID_KF_CARD_TYPES else "single")
                for r in self.conn.execute("SELECT card_id, q_type FROM kf2026_cards")
            }
            # Safe migration for existing databases lacking the doubts column
            cols = {r[1] for r in self.conn.execute("PRAGMA table_info(question_stats)")}
            if "doubts" not in cols:
                self.conn.execute("ALTER TABLE question_stats ADD COLUMN doubts INTEGER NOT NULL DEFAULT 0")
            # Pre-reserve user's custom 4-letter sync IDs if not yet present
            now_ts = int(time.time())
            empty_payload = json.dumps({"records": {}, "wrongBook": {}, "favorites": {}, "notes": {}}, separators=(",", ":"))
            for rid in RESERVED_SYNC_IDS:
                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO user_sync (sync_id, payload, pin_hash, updated_at)
                    VALUES (?, ?, '', ?)
                    """,
                    (rid, empty_payload, now_ts),
                )
            self.conn.commit()

    def check_rate_limit(self, ip: str) -> bool:
        now = time.monotonic()
        with self.rate_lock:
            if now - self.last_rate_prune > 120.0:
                cutoff = now - RATE_WINDOW_SEC
                stale = [k for k, dq in self.rate_buckets.items() if not dq or dq[-1] < cutoff]
                for k in stale:
                    del self.rate_buckets[k]
                self.last_rate_prune = now
            dq = self.rate_buckets.setdefault(ip, deque())
            cutoff = now - RATE_WINDOW_SEC
            while dq and dq[0] < cutoff:
                dq.popleft()
            if len(dq) >= RATE_MAX_POSTS:
                return False
            dq.append(now)
            return True

    def _sanitize_item(self, item: dict) -> tuple[str, bool, list[str]] | None:
        if not isinstance(item, dict):
            return None
        qid = item.get("id")
        if not isinstance(qid, str) or qid not in self.valid_questions:
            return None
        sec = self.valid_questions[qid]
        correct = bool(item.get("correct"))
        raw_sel = item.get("selected")
        keys: list[str] = []
        if isinstance(raw_sel, list):
            seen = set()
            for v in raw_sel[:6]:
                s = str(v)
                if sec in ("single", "multiple"):
                    s = s.upper()
                    if s in VALID_CHOICE_KEYS and s not in seen:
                        keys.append(s)
                        seen.add(s)
                elif sec == "judge":
                    s = s.lower()
                    if s in VALID_JUDGE_KEYS and s not in seen:
                        keys.append(s)
                        seen.add(s)
                elif sec == "short":
                    s = s.lower()
                    if s in VALID_SHORT_KEYS and s not in seen:
                        keys.append(s)
                        seen.add(s)
        elif raw_sel is not None:
            s = str(raw_sel)
            if sec == "judge":
                s = s.lower()
                if s in VALID_JUDGE_KEYS:
                    keys.append(s)
            elif sec == "short":
                s = s.lower()
                if s in VALID_SHORT_KEYS:
                    keys.append(s)
            elif sec in ("single", "multiple"):
                s = s.upper()
                if s in VALID_CHOICE_KEYS:
                    keys.append(s)
        return (qid, correct, keys)

    def _record_one_unlocked(self, qid: str, correct: bool, keys: list[str], now_ts: int):
        c_inc = 1 if correct else 0
        self.conn.execute(
            """
            INSERT INTO question_stats (q_id, attempts, correct, updated_at)
            VALUES (?, 1, ?, ?)
            ON CONFLICT(q_id) DO UPDATE SET
                attempts = attempts + 1,
                correct = correct + excluded.correct,
                updated_at = excluded.updated_at
            """,
            (qid, c_inc, now_ts),
        )
        for k in keys:
            self.conn.execute(
                """
                INSERT INTO option_stats (q_id, opt_key, count)
                VALUES (?, ?, 1)
                ON CONFLICT(q_id, opt_key) DO UPDATE SET
                    count = count + 1
                """,
                (qid, k),
            )

    def _get_question_stat_unlocked(self, qid: str) -> dict:
        row = self.conn.execute(
            "SELECT attempts, correct, doubts FROM question_stats WHERE q_id = ?", (qid,)
        ).fetchone()
        if not row:
            return {"a": 0, "c": 0, "d": 0, "o": {}}
        opts = {}
        for k, cnt in self.conn.execute(
            "SELECT opt_key, count FROM option_stats WHERE q_id = ?", (qid,)
        ):
            opts[k] = cnt
        out = {"a": row[0], "c": row[1], "o": opts}
        if row[2] > 0:
            out["d"] = row[2]
        return out

    def _get_totals_unlocked(self) -> tuple[int, int, int]:
        row = self.conn.execute(
            "SELECT COALESCE(SUM(attempts), 0), COALESCE(SUM(correct), 0), COALESCE(SUM(doubts), 0) FROM question_stats"
        ).fetchone()
        return (row[0], row[1], row[2]) if row else (0, 0, 0)

    def _allow_record_for_ip(self, ip: str, qid: str) -> bool:
        now = time.monotonic()
        key = f"{ip}:{qid}"
        with self.rate_lock:
            if len(self.record_dedup) > MAX_DEDUP_ENTRIES:
                self.record_dedup = {k: exp for k, exp in self.record_dedup.items() if exp > now}
                if len(self.record_dedup) > MAX_DEDUP_ENTRIES:
                    self.record_dedup.clear()
            exp = self.record_dedup.get(key)
            if exp and exp > now:
                return False
            dq = self.record_hour_buckets.setdefault(ip, deque())
            cutoff = now - RECORD_HOUR_WINDOW_SEC
            while dq and dq[0] < cutoff:
                dq.popleft()
            if len(dq) >= RECORD_MAX_PER_HOUR:
                return False
            dq.append(now)
            self.record_dedup[key] = now + RECORD_DEDUP_SEC
            return True

    def record_single(self, item: dict, ip: str = "") -> dict | None:
        parsed = self._sanitize_item(item)
        if not parsed:
            return None
        qid, correct, keys = parsed
        now_ts = int(time.time())
        accepted = self._allow_record_for_ip(ip, qid) if ip else True
        with self.lock:
            if accepted:
                self._record_one_unlocked(qid, correct, keys, now_ts)
                self.conn.commit()
                self._summary_cache = None
            stat = self._get_question_stat_unlocked(qid)
            total_a, total_c, total_d = self._get_totals_unlocked()
        return {"ok": True, "id": qid, "stat": stat, "totalAttempts": total_a, "totalCorrect": total_c, "totalDoubts": total_d}

    def record_doubt(self, qid, action: str = "add", ip: str = "") -> dict | None:
        if not isinstance(qid, str) or qid not in self.valid_questions:
            return None
        if ip and not self._check_bucket(self.doubt_rate_buckets, ip, RATE_WINDOW_SEC, DOUBT_RATE_MAX_PER_MIN):
            return {"ok": False, "rateLimited": True, "error": "存疑操作过于频繁，请稍后再试"}
        delta = -1 if str(action).lower() == "remove" else 1
        apply_db = True
        if ip:
            now = time.monotonic()
            vkey = f"{ip}:{qid}"
            with self.rate_lock:
                if len(self.doubt_votes) > MAX_DEDUP_ENTRIES:
                    self.doubt_votes = {k: exp for k, exp in self.doubt_votes.items() if exp > now}
                    if len(self.doubt_votes) > MAX_DEDUP_ENTRIES:
                        self.doubt_votes.clear()
                existing_exp = self.doubt_votes.get(vkey, 0.0)
                has_voted = existing_exp > now
                if delta > 0:
                    if has_voted:
                        apply_db = False
                    else:
                        self.doubt_votes[vkey] = now + DOUBT_TRACK_SEC
                else:
                    if not has_voted:
                        apply_db = False
                    else:
                        self.doubt_votes.pop(vkey, None)
        now_ts = int(time.time())
        with self.lock:
            if apply_db:
                if delta > 0:
                    self.conn.execute(
                        """
                        INSERT INTO question_stats (q_id, attempts, correct, doubts, updated_at)
                        VALUES (?, 0, 0, 1, ?)
                        ON CONFLICT(q_id) DO UPDATE SET
                            doubts = doubts + 1,
                            updated_at = excluded.updated_at
                        """,
                        (qid, now_ts),
                    )
                else:
                    self.conn.execute(
                        """
                        UPDATE question_stats
                        SET doubts = CASE WHEN doubts > 0 THEN doubts - 1 ELSE 0 END,
                            updated_at = ?
                        WHERE q_id = ?
                        """,
                        (now_ts, qid),
                    )
                self.conn.commit()
                self._summary_cache = None
            stat = self._get_question_stat_unlocked(qid)
            total_a, total_c, total_d = self._get_totals_unlocked()
        return {"ok": True, "id": qid, "stat": stat, "totalAttempts": total_a, "totalCorrect": total_c, "totalDoubts": total_d}

    def record_batch(self, items: list, ip: str = "") -> dict:
        if not isinstance(items, list):
            return {"ok": False, "error": "invalid items"}
        cleaned = []
        seen_in_batch = set()
        for it in items[:MAX_BATCH_ITEMS]:
            p = self._sanitize_item(it)
            if p and p[0] not in seen_in_batch:
                seen_in_batch.add(p[0])
                if not ip or self._allow_record_for_ip(ip, p[0]):
                    cleaned.append(p)
        now_ts = int(time.time())
        with self.lock:
            for qid, correct, keys in cleaned:
                self._record_one_unlocked(qid, correct, keys, now_ts)
            if cleaned:
                self.conn.commit()
                self._summary_cache = None
            total_a, total_c, total_d = self._get_totals_unlocked()
        return {
            "ok": True,
            "updated": len(cleaned),
            "totalAttempts": total_a,
            "totalCorrect": total_c,
            "totalDoubts": total_d,
        }

    def get_summary_bytes(self) -> bytes:
        with self.lock:
            if self._summary_cache is not None:
                return self._summary_cache
            questions: dict[str, dict] = {}
            total_a = 0
            total_c = 0
            total_d = 0
            for qid, attempts, correct, doubts in self.conn.execute(
                "SELECT q_id, attempts, correct, doubts FROM question_stats WHERE attempts > 0 OR doubts > 0"
            ):
                if qid not in self.valid_questions:
                    continue
                entry = {"a": attempts, "c": correct, "o": {}}
                if doubts > 0:
                    entry["d"] = doubts
                questions[qid] = entry
                total_a += attempts
                total_c += correct
                total_d += doubts
            for qid, opt_key, cnt in self.conn.execute(
                "SELECT q_id, opt_key, count FROM option_stats WHERE count > 0"
            ):
                if qid in questions:
                    questions[qid]["o"][opt_key] = cnt
            payload = {
                "ok": True,
                "totalAttempts": total_a,
                "totalCorrect": total_c,
                "totalDoubts": total_d,
                "activeQuestions": len(questions),
                "questions": questions,
            }
            self._summary_cache = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            return self._summary_cache

    # ================= 4-LETTER CLOUD SYNC =================
    def _is_pin_locked_out(self, ip: str, sync_id: str) -> bool:
        key = f"{ip}:{sync_id}"
        now = time.monotonic()
        with self.rate_lock:
            dq = self.pin_fail_buckets.get(key)
            if not dq:
                return False
            cutoff = now - PIN_FAIL_WINDOW_SEC
            while dq and dq[0] < cutoff:
                dq.popleft()
            return len(dq) >= PIN_FAIL_MAX

    def _record_pin_failure(self, ip: str, sync_id: str):
        key = f"{ip}:{sync_id}"
        now = time.monotonic()
        with self.rate_lock:
            dq = self.pin_fail_buckets.setdefault(key, deque())
            cutoff = now - PIN_FAIL_WINDOW_SEC
            while dq and dq[0] < cutoff:
                dq.popleft()
            dq.append(now)

    def _clear_pin_failures(self, ip: str, sync_id: str):
        key = f"{ip}:{sync_id}"
        with self.rate_lock:
            self.pin_fail_buckets.pop(key, None)

    @staticmethod
    def _normalize_sync_id(raw) -> str | None:
        if not isinstance(raw, str):
            return None
        s = re.sub(r"\s+", "", raw).upper()
        return s if SYNC_ID_RE.match(s) else None

    @staticmethod
    def _normalize_pin(raw) -> str | None:
        if raw is None or raw == "":
            return ""
        if not isinstance(raw, str):
            return None
        s = raw.strip()
        if len(s) < 4 or len(s) > 16:
            return None
        return s

    @staticmethod
    def _serialize_sync_data(data) -> str | None:
        if not isinstance(data, dict) or not isinstance(data.get("records"), dict):
            return None
        sanitized = {k: v for k, v in data.items() if k in ALLOWED_SYNC_KEYS}
        raw = json.dumps(sanitized, ensure_ascii=False, separators=(",", ":"))
        if len(raw.encode("utf-8")) > MAX_BODY_BYTES - 2048:
            return None
        return raw

    def sync_create(self, data, custom_id=None, pin=None, captcha_token=None, captcha_code=None, ip: str = "") -> tuple[int, dict]:
        if not self._check_bucket(self.sync_rate_buckets, ip, RATE_WINDOW_SEC, SYNC_RATE_MAX_PER_MIN):
            return 429, {"ok": False, "error": "同步请求过于频繁，请稍后再试"}
        ok_cap, cap_err = self.verify_captcha(captcha_token, captcha_code, ip)
        if not ok_cap:
            return 403, {"ok": False, "needCaptcha": True, "error": cap_err}
        if not self._check_bucket(self.create_buckets, ip, SYNC_CREATE_WINDOW_SEC, SYNC_CREATE_MAX_PER_HOUR):
            return 429, {"ok": False, "error": "本小时创建同步码次数已达上限，请稍后再试"}

        payload = self._serialize_sync_data(data)
        if payload is None:
            return 400, {"ok": False, "error": "同步数据格式无效或超出大小限制"}
        norm_pin = self._normalize_pin(pin)
        if norm_pin is None:
            return 400, {"ok": False, "error": "口令验证码长度需为 4–16 位（或留空不设）"}
        pin_hash = hash_pin(norm_pin) if norm_pin else ""
        now_ts = int(time.time())

        with self.lock:
            total_rows = self.conn.execute("SELECT COUNT(*) FROM user_sync").fetchone()[0]
            if total_rows >= MAX_SYNC_ACCOUNTS:
                return 503, {"ok": False, "error": "云同步名额已满，请使用本地导入/导出备份"}

            if custom_id is not None and str(custom_id).strip() != "":
                sid = self._normalize_sync_id(str(custom_id))
                if not sid:
                    return 400, {"ok": False, "error": "自定义同步码必须是 4 个英文字母"}
                exists = self.conn.execute("SELECT 1 FROM user_sync WHERE sync_id = ?", (sid,)).fetchone()
                if exists:
                    return 409, {"ok": False, "error": f"同步码 {sid} 已被占用，请换一个或直接拉取绑定"}
            else:
                sid = None
                for _ in range(60):
                    cand = "".join(secrets.choice(SYNC_ALPHABET) for _ in range(4))
                    if cand in RESERVED_SYNC_IDS:
                        continue
                    exists = self.conn.execute("SELECT 1 FROM user_sync WHERE sync_id = ?", (cand,)).fetchone()
                    if not exists:
                        sid = cand
                        break
                if not sid:
                    return 500, {"ok": False, "error": "生成同步码失败，请重试"}

            self.conn.execute(
                "INSERT INTO user_sync (sync_id, payload, pin_hash, updated_at) VALUES (?, ?, ?, ?)",
                (sid, payload, pin_hash, now_ts),
            )
            self.conn.commit()
        sync_token = self._issue_sync_token(sid, pin_hash)
        return 200, {"ok": True, "syncId": sid, "hasPin": bool(pin_hash), "updatedAt": now_ts, "syncToken": sync_token}

    def sync_pull(self, raw_id, pin, ip: str, sync_token=None, captcha_token=None, captcha_code=None) -> tuple[int, dict]:
        if not self._check_bucket(self.sync_rate_buckets, ip, RATE_WINDOW_SEC, SYNC_RATE_MAX_PER_MIN):
            return 429, {"ok": False, "error": "同步请求过于频繁，请稍后再试"}
        sid = self._normalize_sync_id(raw_id)
        if not sid:
            return 400, {"ok": False, "error": "同步码必须是 4 个英文字母"}
        if self._is_pin_locked_out(ip, sid):
            return 429, {"ok": False, "error": "口令错误次数过多，请 10 分钟后再试"}

        with self.lock:
            row = self.conn.execute(
                "SELECT payload, pin_hash, updated_at FROM user_sync WHERE sync_id = ?", (sid,)
            ).fetchone()

        # Check trusted device token first; if absent/invalid, require human CAPTCHA BEFORE revealing existence!
        has_valid_token = bool(row) and self._verify_sync_token(sync_token, sid, row[1])
        if not has_valid_token:
            ok_cap, cap_err = self.verify_captcha(captcha_token, captcha_code, ip)
            if not ok_cap:
                return 403, {"ok": False, "needCaptcha": True, "error": cap_err}

        if not row:
            return 404, {"ok": False, "error": f"同步码 {sid} 不存在，请检查拼写或先生成"}
        payload_str, pin_hash, updated_at = row
        if pin_hash and not has_valid_token:
            if not verify_pin(str(pin or "").strip(), pin_hash):
                self._record_pin_failure(ip, sid)
                return 403, {"ok": False, "needPin": True, "error": "该同步码已开启口令保护，请输入正确的口令验证码"}
            self._clear_pin_failures(ip, sid)
        try:
            parsed = json.loads(payload_str)
        except Exception:
            parsed = {"records": {}}
        new_token = self._issue_sync_token(sid, pin_hash)
        return 200, {
            "ok": True,
            "syncId": sid,
            "hasPin": bool(pin_hash),
            "updatedAt": updated_at,
            "syncToken": new_token,
            "data": parsed,
        }

    def sync_push(self, raw_id, data, pin, ip: str, sync_token=None, captcha_token=None, captcha_code=None) -> tuple[int, dict]:
        if not self._check_bucket(self.sync_rate_buckets, ip, RATE_WINDOW_SEC, SYNC_RATE_MAX_PER_MIN):
            return 429, {"ok": False, "error": "同步请求过于频繁，请稍后再试"}
        sid = self._normalize_sync_id(raw_id)
        if not sid:
            return 400, {"ok": False, "error": "同步码必须是 4 个英文字母"}
        if self._is_pin_locked_out(ip, sid):
            return 429, {"ok": False, "error": "口令错误次数过多，请 10 分钟后再试"}
        payload = self._serialize_sync_data(data)
        if payload is None:
            return 400, {"ok": False, "error": "同步数据格式无效或超出大小限制"}
        now_ts = int(time.time())

        with self.lock:
            row = self.conn.execute("SELECT pin_hash FROM user_sync WHERE sync_id = ?", (sid,)).fetchone()
            has_valid_token = bool(row) and self._verify_sync_token(sync_token, sid, row[0])
            if not has_valid_token:
                ok_cap, cap_err = self.verify_captcha(captcha_token, captcha_code, ip)
                if not ok_cap:
                    return 403, {"ok": False, "needCaptcha": True, "error": cap_err}
            if not row:
                return 404, {"ok": False, "error": f"同步码 {sid} 不存在，请先创建"}
            pin_hash = row[0]
            if pin_hash and not has_valid_token:
                if not verify_pin(str(pin or "").strip(), pin_hash):
                    self._record_pin_failure(ip, sid)
                    return 403, {"ok": False, "needPin": True, "error": "口令验证码错误，上传已被拦截"}
                self._clear_pin_failures(ip, sid)
            self.conn.execute(
                "UPDATE user_sync SET payload = ?, updated_at = ? WHERE sync_id = ?",
                (payload, now_ts, sid),
            )
            self.conn.commit()
        new_token = self._issue_sync_token(sid, pin_hash)
        return 200, {"ok": True, "syncId": sid, "hasPin": bool(pin_hash), "updatedAt": now_ts, "syncToken": new_token}

    def sync_set_pin(self, raw_id, current_pin, new_pin, ip: str, sync_token=None, captcha_token=None, captcha_code=None) -> tuple[int, dict]:
        if not self._check_bucket(self.sync_rate_buckets, ip, RATE_WINDOW_SEC, SYNC_RATE_MAX_PER_MIN):
            return 429, {"ok": False, "error": "同步请求过于频繁，请稍后再试"}
        sid = self._normalize_sync_id(raw_id)
        if not sid:
            return 400, {"ok": False, "error": "同步码必须是 4 个英文字母"}
        if self._is_pin_locked_out(ip, sid):
            return 429, {"ok": False, "error": "口令错误次数过多，请 10 分钟后再试"}
        norm_new = self._normalize_pin(new_pin)
        if norm_new is None:
            return 400, {"ok": False, "error": "新口令长度需为 4–16 位（留空则关闭拦截）"}

        with self.lock:
            row = self.conn.execute("SELECT pin_hash FROM user_sync WHERE sync_id = ?", (sid,)).fetchone()
            has_valid_token = bool(row) and self._verify_sync_token(sync_token, sid, row[0])
            if not has_valid_token:
                ok_cap, cap_err = self.verify_captcha(captcha_token, captcha_code, ip)
                if not ok_cap:
                    return 403, {"ok": False, "needCaptcha": True, "error": cap_err}
            if not row:
                return 404, {"ok": False, "error": f"同步码 {sid} 不存在"}
            pin_hash = row[0]
            if pin_hash:
                if not verify_pin(str(current_pin or "").strip(), pin_hash):
                    self._record_pin_failure(ip, sid)
                    return 403, {"ok": False, "needPin": True, "error": "原口令错误，无法修改"}
                self._clear_pin_failures(ip, sid)
            next_hash = hash_pin(norm_new) if norm_new else ""
            self.conn.execute("UPDATE user_sync SET pin_hash = ? WHERE sync_id = ?", (next_hash, sid))
            self.conn.commit()
        new_token = self._issue_sync_token(sid, next_hash)
        return 200, {"ok": True, "syncId": sid, "hasPin": bool(next_hash), "syncToken": new_token}

    # ================= 2026 KAIFAQU EXAM IMPORT & FREQUENCY =================
    @staticmethod
    def _norm_stem_key(s: str) -> str:
        return re.sub(r"[\s，。？！、；：“”‘’（）()\[\]【】,.?!:;\"'`-]+", "", s or "").lower()

    @staticmethod
    def _sec_label(sec: str) -> str:
        return {"single": "单选题", "multiple": "多选题", "judge": "判断题"}.get(sec, "单选题")

    def _ip_hash(self, ip: str) -> str:
        raw = f"{self.hmac_key.decode('ascii')}:ip:{ip or ''}".encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:12]

    def _is_kf_banned_unlocked(self, actor_id: str, ip_hash: str) -> bool:
        row = self.conn.execute(
            "SELECT 1 FROM kf2026_banned WHERE target = ? OR (target = ? AND ? != '') LIMIT 1",
            (actor_id, ip_hash, ip_hash),
        ).fetchone()
        return bool(row)

    def _capture_kf_snapshot_unlocked(self) -> str:
        existing = [
            list(r)
            for r in self.conn.execute("SELECT q_id, freq, last_at FROM kf2026_existing ORDER BY q_id")
        ]
        cards = [
            list(r)
            for r in self.conn.execute(
                "SELECT card_id, title, stem, answer_text, explanation, chapter, q_type, freq, created_at, last_at FROM kf2026_cards ORDER BY card_id"
            )
        ]
        votes = [
            list(r)
            for r in self.conn.execute("SELECT actor_id, item_id, quota_sec, created_at FROM kf2026_votes ORDER BY actor_id, item_id")
        ]
        return json.dumps({"existing": existing, "cards": cards, "votes": votes}, ensure_ascii=False, separators=(",", ":"))

    def _record_kf_commit_unlocked(
        self, action: str, actor_id: str, ip_hash: str, summary: str, diff_obj: dict, now_ts: int
    ) -> tuple[int, str]:
        prev_row = self.conn.execute("SELECT commit_hash FROM kf2026_commits ORDER BY rev DESC LIMIT 1").fetchone()
        prev_hash = prev_row[0] if prev_row else "00000000"
        diff_str = json.dumps(diff_obj, ensure_ascii=False, separators=(",", ":"))
        chash = hashlib.sha256(f"{prev_hash}|{action}|{actor_id}|{now_ts}|{diff_str}".encode("utf-8")).hexdigest()[:8]
        snap_str = self._capture_kf_snapshot_unlocked()
        cur = self.conn.execute(
            """
            INSERT INTO kf2026_commits (commit_hash, action, actor_id, ip_hash, summary, diff_json, snapshot_json, reverted, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
            """,
            (chash, action, actor_id, ip_hash, summary, diff_str, snap_str, now_ts),
        )
        return int(cur.lastrowid), chash

    def _verify_admin_key(self, raw_key, ip: str) -> tuple[bool, int, str]:
        expected = os.environ.get("KF2026_ADMIN_KEY", KF2026_ADMIN_KEY).strip()
        if not expected:
            return False, 503, "服务端尚未配置管理口令（KF2026_ADMIN_KEY）"
        if ip and self._is_pin_locked_out(ip, "__KF_ADMIN__"):
            return False, 429, "管理口令错误次数过多，请 10 分钟后再试"
        candidate = str(raw_key or "").strip()
        if not candidate or not secrets.compare_digest(candidate, expected):
            if ip:
                self._record_pin_failure(ip, "__KF_ADMIN__")
            return False, 403, "管理口令错误"
        if ip:
            self._clear_pin_failures(ip, "__KF_ADMIN__")
        return True, 200, ""

    def _apply_revert_diff_unlocked(self, actor_id: str, diff_obj: dict) -> int:
        """Surgically undo a single commit's diff without touching later commits. Returns affected item count."""
        affected = 0
        for qid in diff_obj.get("existingAdded", []):
            self.conn.execute("DELETE FROM kf2026_votes WHERE actor_id = ? AND item_id = ?", (actor_id, qid))
            row = self.conn.execute("SELECT freq FROM kf2026_existing WHERE q_id = ?", (qid,)).fetchone()
            if row:
                if row[0] <= 1:
                    self.conn.execute("DELETE FROM kf2026_existing WHERE q_id = ?", (qid,))
                else:
                    self.conn.execute("UPDATE kf2026_existing SET freq = freq - 1 WHERE q_id = ?", (qid,))
                affected += 1
        created_cid = diff_obj.get("cardCreated")
        if created_cid:
            self.conn.execute("DELETE FROM kf2026_votes WHERE item_id = ?", (created_cid,))
            cur = self.conn.execute("DELETE FROM kf2026_cards WHERE card_id = ?", (created_cid,))
            self.kf2026_card_types.pop(created_cid, None)
            if cur.rowcount:
                affected += 1
        upvoted_cid = diff_obj.get("cardUpvoted")
        if upvoted_cid:
            self.conn.execute("DELETE FROM kf2026_votes WHERE actor_id = ? AND item_id = ?", (actor_id, upvoted_cid))
            row = self.conn.execute("SELECT freq FROM kf2026_cards WHERE card_id = ?", (upvoted_cid,)).fetchone()
            if row:
                if row[0] <= 1:
                    self.conn.execute("DELETE FROM kf2026_cards WHERE card_id = ?", (upvoted_cid,))
                    self.kf2026_card_types.pop(upvoted_cid, None)
                else:
                    self.conn.execute("UPDATE kf2026_cards SET freq = freq - 1 WHERE card_id = ?", (upvoted_cid,))
                affected += 1
        return affected

    def _get_actor_quota_unlocked(self, actor_id: str | None) -> dict:
        used = {"single": 0, "multiple": 0, "judge": 0}
        my_ids: list[str] = []
        if actor_id:
            for iid, qsec in self.conn.execute(
                "SELECT item_id, quota_sec FROM kf2026_votes WHERE actor_id = ?", (actor_id,)
            ):
                my_ids.append(iid)
                if qsec in used:
                    used[qsec] += 1
        total_used = sum(used.values())
        return {
            "single": used["single"],
            "multiple": used["multiple"],
            "judge": used["judge"],
            "total": total_used,
            "limits": {**KF2026_QUOTA_LIMITS, "total": KF2026_QUOTA_TOTAL},
            "myIds": my_ids,
        }

    def _build_kf2026_dict_unlocked(self) -> dict:
        existing: dict[str, dict] = {}
        total_reports = 0
        for qid, freq, last_at in self.conn.execute(
            "SELECT q_id, freq, last_at FROM kf2026_existing WHERE freq > 0 ORDER BY freq DESC, last_at DESC"
        ):
            if qid not in self.valid_questions:
                continue
            existing[qid] = {"freq": freq, "lastAt": last_at}
            total_reports += freq
        cards = []
        for cid, title, stem, answer_text, explanation, chapter, q_type, freq, created_at, last_at in self.conn.execute(
            """
            SELECT card_id, title, stem, answer_text, explanation, chapter, q_type, freq, created_at, last_at
            FROM kf2026_cards
            ORDER BY freq DESC, last_at DESC
            """
        ):
            cards.append(
                {
                    "id": cid,
                    "cardTitle": title,
                    "stem": stem,
                    "answerText": answer_text,
                    "explanation": explanation,
                    "chapter": chapter,
                    "qType": q_type if q_type in VALID_KF_CARD_TYPES else "single",
                    "freq": freq,
                    "createdAt": created_at,
                    "lastAt": last_at,
                }
            )
            total_reports += freq
        commit_count = self.conn.execute("SELECT COUNT(*) FROM kf2026_commits").fetchone()[0]
        return {
            "ok": True,
            "existing": existing,
            "cards": cards,
            "totalItems": len(existing) + len(cards),
            "totalReports": total_reports,
            "commitCount": commit_count,
            "limits": {**KF2026_QUOTA_LIMITS, "total": KF2026_QUOTA_TOTAL},
            "openAt": KF2026_OPEN_AT,
            "serverNow": int(time.time()),
            "isOpen": int(time.time()) >= KF2026_OPEN_AT,
        }

    def get_kf2026_bytes(self, kf_token: str | None = None) -> bytes:
        actor_id = self._verify_kf_token(kf_token)
        with self.lock:
            payload = self._build_kf2026_dict_unlocked()
            if actor_id:
                payload["myQuota"] = self._get_actor_quota_unlocked(actor_id)
            return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def _check_kf2026_open(self) -> tuple[bool, dict | None]:
        now_ts = int(time.time())
        if now_ts < KF2026_OPEN_AT:
            return False, {
                "ok": False,
                "lockedBeforeOpen": True,
                "openAt": KF2026_OPEN_AT,
                "serverNow": now_ts,
                "error": "2026 开发区真题导入将于今日 08:10 开放，届时再来提交",
            }
        return True, None

    def _require_kf_human(self, kf_token, captcha_token, captcha_code, ip: str) -> tuple[bool, int, str, str, str]:
        existing_actor = self._verify_kf_token(kf_token)
        if existing_actor:
            aid, next_tok = self._issue_kf_token(existing_actor)
            return True, 200, "", aid, next_tok
        ok_cap, cap_err = self.verify_captcha(captcha_token, captcha_code, ip)
        if not ok_cap:
            return False, 403, cap_err, "", ""
        if ip and not self._check_bucket(self.kf_new_actor_buckets, ip, SYNC_CREATE_WINDOW_SEC, KF2026_NEW_ACTOR_MAX_PER_HOUR):
            return False, 429, "当前网络本小时新建上报身份已达上限，请稍后再试", "", ""
        aid, next_tok = self._issue_kf_token(None)
        return True, 200, "", aid, next_tok

    def kf2026_import_existing(self, raw_ids, ip: str, kf_token=None, captcha_token=None, captcha_code=None) -> tuple[int, dict]:
        is_open, lock_err = self._check_kf2026_open()
        if not is_open:
            return 403, lock_err
        ok_h, err_code, err_h, actor_id, next_token = self._require_kf_human(kf_token, captcha_token, captcha_code, ip)
        if not ok_h:
            return err_code, {"ok": False, "needCaptcha": err_code == 403, "error": err_h}
        if not isinstance(raw_ids, list) or not raw_ids:
            return 400, {"ok": False, "error": "请至少选择 1 道题库已有题目"}
        uniq_ids = []
        seen = set()
        for qid in raw_ids[:KF2026_MAX_BATCH]:
            if isinstance(qid, str) and qid in self.valid_questions and qid not in seen:
                seen.add(qid)
                uniq_ids.append(qid)
        if not uniq_ids:
            return 400, {"ok": False, "error": "所选题目无效"}
        if ip and not self._check_bucket(self.kf_import_buckets, ip, SYNC_CREATE_WINDOW_SEC, KF2026_IMPORT_MAX_PER_HOUR):
            return 429, {"ok": False, "error": "本小时导入次数已达上限，请稍后再试"}

        now_ts = int(time.time())
        ip_h = self._ip_hash(ip)
        with self.lock:
            if self._is_kf_banned_unlocked(actor_id, ip_h):
                return 403, {"ok": False, "error": "当前账号或网络因异常提交已被限制导入"}
            quota = self._get_actor_quota_unlocked(actor_id)
            already = set(quota["myIds"])
            to_add = [qid for qid in uniq_ids if qid not in already]
            skipped = len(uniq_ids) - len(to_add)

            # Check per-section exam paper quota strictly before writing
            add_counts = {"single": 0, "multiple": 0, "judge": 0}
            for qid in to_add:
                qsec = self.question_quota_sec.get(qid, "single")
                add_counts[qsec] += 1
            for sec, delta in add_counts.items():
                if delta > 0 and quota[sec] + delta > KF2026_QUOTA_LIMITS[sec]:
                    rem = max(0, KF2026_QUOTA_LIMITS[sec] - quota[sec])
                    return 400, {
                        "ok": False,
                        "quotaExceeded": True,
                        "kfToken": next_token,
                        "myQuota": quota,
                        "error": f"每人{self._sec_label(sec)}最多上报 {KF2026_QUOTA_LIMITS[sec]} 题（你已报 {quota[sec]} 题，剩余 {rem} 题，本次选了 {delta} 题）",
                    }
            if quota["total"] + len(to_add) > KF2026_QUOTA_TOTAL:
                return 400, {
                    "ok": False,
                    "quotaExceeded": True,
                    "kfToken": next_token,
                    "myQuota": quota,
                    "error": f"每人合计最多上报 {KF2026_QUOTA_TOTAL} 题（单选20+多选10+判断10）",
                }

            for qid in to_add:
                qsec = self.question_quota_sec.get(qid, "single")
                self.conn.execute(
                    "INSERT INTO kf2026_votes (actor_id, item_id, quota_sec, created_at) VALUES (?, ?, ?, ?)",
                    (actor_id, qid, qsec, now_ts),
                )
                self.conn.execute(
                    """
                    INSERT INTO kf2026_existing (q_id, freq, last_at)
                    VALUES (?, 1, ?)
                    ON CONFLICT(q_id) DO UPDATE SET
                        freq = freq + 1,
                        last_at = excluded.last_at
                    """,
                    (qid, now_ts),
                )
            commit_rev = 0
            commit_hash = ""
            if to_add:
                parts = []
                if add_counts["single"]:
                    parts.append(f"单选{add_counts['single']}")
                if add_counts["multiple"]:
                    parts.append(f"多选{add_counts['multiple']}")
                if add_counts["judge"]:
                    parts.append(f"判断{add_counts['judge']}")
                c_summary = f"导入已有真题 {len(to_add)} 题（{'/'.join(parts)}）"
                commit_rev, commit_hash = self._record_kf_commit_unlocked(
                    "import_existing",
                    actor_id,
                    ip_h,
                    c_summary,
                    {"existingAdded": to_add},
                    now_ts,
                )
                self.conn.commit()
                self._kf2026_cache = None
            summary = self._build_kf2026_dict_unlocked()
            new_quota = self._get_actor_quota_unlocked(actor_id)
        return 200, {
            "ok": True,
            "imported": len(to_add),
            "skippedDuplicate": skipped,
            "commitRev": commit_rev,
            "commitHash": commit_hash,
            "kfToken": next_token,
            "myQuota": new_quota,
            "summary": summary,
        }

    def kf2026_create_card(
        self, title, stem, answer_text, explanation, chapter, q_type, ip: str, kf_token=None, captcha_token=None, captcha_code=None
    ) -> tuple[int, dict]:
        is_open, lock_err = self._check_kf2026_open()
        if not is_open:
            return 403, lock_err
        ok_h, err_code, err_h, actor_id, next_token = self._require_kf_human(kf_token, captcha_token, captcha_code, ip)
        if not ok_h:
            return err_code, {"ok": False, "needCaptcha": err_code == 403, "error": err_h}
        if ip and not self._check_bucket(self.kf_create_buckets, ip, SYNC_CREATE_WINDOW_SEC, KF2026_CREATE_MAX_PER_HOUR):
            return 429, {"ok": False, "error": "本小时新增知识卡片已达上限，请稍后再试"}

        clean_title = str(title or "").strip()[:80]
        clean_stem = str(stem or "").strip()
        clean_ans = str(answer_text or "").strip()
        clean_exp = str(explanation or "").strip()[:800]
        clean_ch = str(chapter or "").strip()
        if clean_ch not in VALID_CHAPTERS:
            clean_ch = ""
        clean_qtype = str(q_type or "single").strip().lower()
        if clean_qtype not in VALID_KF_CARD_TYPES:
            clean_qtype = "single"
        if len(clean_stem) < 4 or len(clean_stem) > 400:
            return 400, {"ok": False, "error": "题目/考点提问长度需在 4–400 字之间"}
        if len(clean_ans) < 2 or len(clean_ans) > 800:
            return 400, {"ok": False, "error": "核心结论/答案长度需在 2–800 字之间"}
        if not clean_title:
            clean_title = clean_stem[:24] + ("…" if len(clean_stem) > 24 else "")

        norm_target = self._norm_stem_key(clean_stem)
        now_ts = int(time.time())
        ip_h = self._ip_hash(ip)
        with self.lock:
            if self._is_kf_banned_unlocked(actor_id, ip_h):
                return 403, {"ok": False, "error": "当前账号或网络因异常提交已被限制导入"}
            quota = self._get_actor_quota_unlocked(actor_id)
            already = set(quota["myIds"])

            # Check if identical stem already exists -> merge by incrementing freq
            dup_cid = None
            dup_qtype = clean_qtype
            for cid, existing_stem, existing_qt in self.conn.execute("SELECT card_id, stem, q_type FROM kf2026_cards"):
                if self._norm_stem_key(existing_stem) == norm_target:
                    dup_cid = cid
                    dup_qtype = existing_qt if existing_qt in VALID_KF_CARD_TYPES else "single"
                    break

            if dup_cid:
                if dup_cid in already:
                    summary = self._build_kf2026_dict_unlocked()
                    return 200, {
                        "ok": True,
                        "merged": True,
                        "incremented": False,
                        "cardId": dup_cid,
                        "kfToken": next_token,
                        "myQuota": quota,
                        "summary": summary,
                    }
                if quota[dup_qtype] + 1 > KF2026_QUOTA_LIMITS[dup_qtype]:
                    return 400, {
                        "ok": False,
                        "quotaExceeded": True,
                        "kfToken": next_token,
                        "myQuota": quota,
                        "error": f"每人{self._sec_label(dup_qtype)}最多上报 {KF2026_QUOTA_LIMITS[dup_qtype]} 题（你已报满）",
                    }
                self.conn.execute(
                    "INSERT INTO kf2026_votes (actor_id, item_id, quota_sec, created_at) VALUES (?, ?, ?, ?)",
                    (actor_id, dup_cid, dup_qtype, now_ts),
                )
                self.conn.execute(
                    "UPDATE kf2026_cards SET freq = freq + 1, last_at = ? WHERE card_id = ?",
                    (now_ts, dup_cid),
                )
                commit_rev, commit_hash = self._record_kf_commit_unlocked(
                    "upvote",
                    actor_id,
                    ip_h,
                    f"同题卡片考频 +1：{clean_title[:28]}",
                    {"cardUpvoted": dup_cid},
                    now_ts,
                )
                self.conn.commit()
                self._kf2026_cache = None
                summary = self._build_kf2026_dict_unlocked()
                return 200, {
                    "ok": True,
                    "merged": True,
                    "incremented": True,
                    "cardId": dup_cid,
                    "commitRev": commit_rev,
                    "commitHash": commit_hash,
                    "kfToken": next_token,
                    "myQuota": self._get_actor_quota_unlocked(actor_id),
                    "summary": summary,
                }

            if quota[clean_qtype] + 1 > KF2026_QUOTA_LIMITS[clean_qtype]:
                return 400, {
                    "ok": False,
                    "quotaExceeded": True,
                    "kfToken": next_token,
                    "myQuota": quota,
                    "error": f"每人{self._sec_label(clean_qtype)}最多上报 {KF2026_QUOTA_LIMITS[clean_qtype]} 题（你已报 {quota[clean_qtype]} 题）",
                }
            if quota["total"] + 1 > KF2026_QUOTA_TOTAL:
                return 400, {
                    "ok": False,
                    "quotaExceeded": True,
                    "kfToken": next_token,
                    "myQuota": quota,
                    "error": f"每人合计最多上报 {KF2026_QUOTA_TOTAL} 题（单选20+多选10+判断10）",
                }

            total_cards = self.conn.execute("SELECT COUNT(*) FROM kf2026_cards").fetchone()[0]
            if total_cards >= KF2026_MAX_CARDS:
                return 503, {"ok": False, "error": "2026 开发区知识卡片数量已达上限"}

            cid = "kf26-" + secrets.token_hex(4)
            while cid in self.kf2026_card_types:
                cid = "kf26-" + secrets.token_hex(4)
            self.conn.execute(
                """
                INSERT INTO kf2026_cards (card_id, title, stem, answer_text, explanation, chapter, q_type, freq, created_at, last_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                """,
                (cid, clean_title, clean_stem, clean_ans, clean_exp, clean_ch, clean_qtype, now_ts, now_ts),
            )
            self.conn.execute(
                "INSERT INTO kf2026_votes (actor_id, item_id, quota_sec, created_at) VALUES (?, ?, ?, ?)",
                (actor_id, cid, clean_qtype, now_ts),
            )
            commit_rev, commit_hash = self._record_kf_commit_unlocked(
                "create_card",
                actor_id,
                ip_h,
                f"新增知识卡片（{self._sec_label(clean_qtype)}）：{clean_title[:32]}",
                {"cardCreated": cid, "title": clean_title, "qType": clean_qtype},
                now_ts,
            )
            self.conn.commit()
            self.kf2026_card_types[cid] = clean_qtype
            self._kf2026_cache = None
            summary = self._build_kf2026_dict_unlocked()
            new_quota = self._get_actor_quota_unlocked(actor_id)
        return 200, {
            "ok": True,
            "merged": False,
            "cardId": cid,
            "commitRev": commit_rev,
            "commitHash": commit_hash,
            "kfToken": next_token,
            "myQuota": new_quota,
            "summary": summary,
        }

    def kf2026_upvote(self, item_id, ip: str, kf_token=None, captcha_token=None, captcha_code=None) -> tuple[int, dict]:
        is_open, lock_err = self._check_kf2026_open()
        if not is_open:
            return 403, lock_err
        ok_h, err_code, err_h, actor_id, next_token = self._require_kf_human(kf_token, captcha_token, captcha_code, ip)
        if not ok_h:
            return err_code, {"ok": False, "needCaptcha": err_code == 403, "error": err_h}
        if not isinstance(item_id, str) or not item_id.strip():
            return 400, {"ok": False, "error": "无效的题目编号"}
        iid = item_id.strip()
        is_existing = iid in self.valid_questions
        is_card = iid in self.kf2026_card_types
        if not is_existing and not is_card:
            return 404, {"ok": False, "error": "题目不存在"}
        if ip and not self._check_bucket(self.kf_import_buckets, ip, SYNC_CREATE_WINDOW_SEC, KF2026_IMPORT_MAX_PER_HOUR):
            return 429, {"ok": False, "error": "操作过于频繁，请稍后再试"}

        qsec = self.question_quota_sec.get(iid, "single") if is_existing else self.kf2026_card_types.get(iid, "single")
        now_ts = int(time.time())
        ip_h = self._ip_hash(ip)
        with self.lock:
            if self._is_kf_banned_unlocked(actor_id, ip_h):
                return 403, {"ok": False, "error": "当前账号或网络因异常提交已被限制导入"}
            quota = self._get_actor_quota_unlocked(actor_id)
            if iid in set(quota["myIds"]):
                summary = self._build_kf2026_dict_unlocked()
                return 200, {
                    "ok": True,
                    "id": iid,
                    "incremented": False,
                    "kfToken": next_token,
                    "myQuota": quota,
                    "summary": summary,
                }
            if quota[qsec] + 1 > KF2026_QUOTA_LIMITS[qsec]:
                return 400, {
                    "ok": False,
                    "quotaExceeded": True,
                    "kfToken": next_token,
                    "myQuota": quota,
                    "error": f"每人{self._sec_label(qsec)}最多上报 {KF2026_QUOTA_LIMITS[qsec]} 题（你已报满）",
                }
            if quota["total"] + 1 > KF2026_QUOTA_TOTAL:
                return 400, {
                    "ok": False,
                    "quotaExceeded": True,
                    "kfToken": next_token,
                    "myQuota": quota,
                    "error": f"每人合计最多上报 {KF2026_QUOTA_TOTAL} 题",
                }
            self.conn.execute(
                "INSERT INTO kf2026_votes (actor_id, item_id, quota_sec, created_at) VALUES (?, ?, ?, ?)",
                (actor_id, iid, qsec, now_ts),
            )
            if is_existing:
                self.conn.execute(
                    """
                    INSERT INTO kf2026_existing (q_id, freq, last_at)
                    VALUES (?, 1, ?)
                    ON CONFLICT(q_id) DO UPDATE SET
                        freq = freq + 1,
                        last_at = excluded.last_at
                    """,
                    (iid, now_ts),
                )
                diff_obj = {"existingAdded": [iid]}
                c_sum = f"考频 +1（已有题 {iid}）"
            else:
                self.conn.execute(
                    "UPDATE kf2026_cards SET freq = freq + 1, last_at = ? WHERE card_id = ?",
                    (now_ts, iid),
                )
                diff_obj = {"cardUpvoted": iid}
                c_sum = f"考频 +1（知识卡片 {iid}）"
            commit_rev, commit_hash = self._record_kf_commit_unlocked("upvote", actor_id, ip_h, c_sum, diff_obj, now_ts)
            self.conn.commit()
            self._kf2026_cache = None
            summary = self._build_kf2026_dict_unlocked()
            new_quota = self._get_actor_quota_unlocked(actor_id)
        return 200, {
            "ok": True,
            "id": iid,
            "incremented": True,
            "commitRev": commit_rev,
            "commitHash": commit_hash,
            "kfToken": next_token,
            "myQuota": new_quota,
            "summary": summary,
        }

    # ================= GIT-LIKE COMMIT LOG & ADMIN ROLLBACK =================
    def get_kf2026_commits_bytes(self, limit: int = 80) -> bytes:
        with self.lock:
            rows = self.conn.execute(
                """
                SELECT rev, commit_hash, action, actor_id, ip_hash, summary, diff_json, reverted, created_at
                FROM kf2026_commits
                ORDER BY rev DESC
                LIMIT ?
                """,
                (max(1, min(200, limit)),),
            ).fetchall()
            total = self.conn.execute("SELECT COUNT(*) FROM kf2026_commits").fetchone()[0]
            banned_cnt = self.conn.execute("SELECT COUNT(*) FROM kf2026_banned").fetchone()[0]
        commits = []
        for rev, chash, action, actor_id, ip_h, summary, diff_str, reverted, created_at in rows:
            try:
                diff = json.loads(diff_str)
            except Exception:
                diff = {}
            commits.append(
                {
                    "rev": rev,
                    "hash": chash,
                    "action": action,
                    "actorId": actor_id,
                    "actorShort": actor_id[:6] if actor_id else "admin",
                    "ipShort": ip_h[:6] if ip_h else "",
                    "summary": summary,
                    "diff": diff,
                    "reverted": bool(reverted),
                    "createdAt": created_at,
                }
            )
        payload = {"ok": True, "commits": commits, "totalCommits": total, "bannedCount": banned_cnt}
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def kf2026_admin_verify(self, admin_key, ip: str) -> tuple[int, dict]:
        ok, code, err = self._verify_admin_key(admin_key, ip)
        if not ok:
            return code, {"ok": False, "error": err}
        return 200, {"ok": True}

    def kf2026_admin_revert(self, admin_key, rev, ip: str) -> tuple[int, dict]:
        ok, code, err = self._verify_admin_key(admin_key, ip)
        if not ok:
            return code, {"ok": False, "error": err}
        try:
            target_rev = int(rev)
        except (TypeError, ValueError):
            return 400, {"ok": False, "error": "无效的版本号"}
        now_ts = int(time.time())
        ip_h = self._ip_hash(ip)
        with self.lock:
            row = self.conn.execute(
                "SELECT commit_hash, action, actor_id, diff_json, reverted FROM kf2026_commits WHERE rev = ?",
                (target_rev,),
            ).fetchone()
            if not row:
                return 404, {"ok": False, "error": f"提交 #{target_rev} 不存在"}
            chash, action, orig_actor, diff_str, already_rev = row
            if action not in ("import_existing", "create_card", "upvote"):
                return 400, {"ok": False, "error": "该提交为管理记录，请使用「回滚到此版本」"}
            if already_rev:
                return 400, {"ok": False, "error": f"提交 #{target_rev} 已经被撤销过了"}
            try:
                diff_obj = json.loads(diff_str)
            except Exception:
                diff_obj = {}
            affected = self._apply_revert_diff_unlocked(orig_actor, diff_obj)
            self.conn.execute("UPDATE kf2026_commits SET reverted = 1 WHERE rev = ?", (target_rev,))
            new_rev, new_hash = self._record_kf_commit_unlocked(
                "revert_commit",
                "admin",
                ip_h,
                f"撤销提交 #{target_rev} ({chash}) · 回退 {affected} 项",
                {"revertedRev": target_rev, "revertedHash": chash, "affected": affected},
                now_ts,
            )
            self.conn.commit()
            self._kf2026_cache = None
            summary = self._build_kf2026_dict_unlocked()
        return 200, {"ok": True, "revertedRev": target_rev, "commitRev": new_rev, "commitHash": new_hash, "summary": summary}

    def kf2026_admin_reset(self, admin_key, rev, ip: str) -> tuple[int, dict]:
        ok, code, err = self._verify_admin_key(admin_key, ip)
        if not ok:
            return code, {"ok": False, "error": err}
        try:
            target_rev = int(rev)
        except (TypeError, ValueError):
            return 400, {"ok": False, "error": "无效的版本号"}
        now_ts = int(time.time())
        ip_h = self._ip_hash(ip)
        with self.lock:
            if target_rev == 0:
                snap = {"existing": [], "cards": [], "votes": []}
                label = "初始空状态 (#0)"
            else:
                row = self.conn.execute(
                    "SELECT commit_hash, snapshot_json FROM kf2026_commits WHERE rev = ?", (target_rev,)
                ).fetchone()
                if not row:
                    return 404, {"ok": False, "error": f"提交 #{target_rev} 不存在"}
                snap = json.loads(row[1])
                label = f"#{target_rev} ({row[0]})"

            self.conn.execute("DELETE FROM kf2026_existing")
            self.conn.execute("DELETE FROM kf2026_cards")
            self.conn.execute("DELETE FROM kf2026_votes")
            for qid, freq, last_at in snap.get("existing", []):
                self.conn.execute(
                    "INSERT INTO kf2026_existing (q_id, freq, last_at) VALUES (?, ?, ?)",
                    (qid, freq, last_at),
                )
            self.kf2026_card_types = {}
            for c in snap.get("cards", []):
                self.conn.execute(
                    """
                    INSERT INTO kf2026_cards (card_id, title, stem, answer_text, explanation, chapter, q_type, freq, created_at, last_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    tuple(c),
                )
                self.kf2026_card_types[c[0]] = c[6] if c[6] in VALID_KF_CARD_TYPES else "single"
            for v in snap.get("votes", []):
                self.conn.execute(
                    "INSERT INTO kf2026_votes (actor_id, item_id, quota_sec, created_at) VALUES (?, ?, ?, ?)",
                    tuple(v),
                )
            new_rev, new_hash = self._record_kf_commit_unlocked(
                "reset_to_rev",
                "admin",
                ip_h,
                f"整库回滚至版本 {label}",
                {"resetToRev": target_rev},
                now_ts,
            )
            self.conn.commit()
            self._kf2026_cache = None
            summary = self._build_kf2026_dict_unlocked()
        return 200, {"ok": True, "resetToRev": target_rev, "commitRev": new_rev, "commitHash": new_hash, "summary": summary}

    def kf2026_admin_purge_actor(self, admin_key, target_actor, ban_ip: bool, ip: str) -> tuple[int, dict]:
        ok, code, err = self._verify_admin_key(admin_key, ip)
        if not ok:
            return code, {"ok": False, "error": err}
        aid = str(target_actor or "").strip()
        if not aid or aid == "admin":
            return 400, {"ok": False, "error": "无效的提交者编号"}
        now_ts = int(time.time())
        ip_h = self._ip_hash(ip)
        with self.lock:
            rows = self.conn.execute(
                """
                SELECT rev, diff_json, ip_hash FROM kf2026_commits
                WHERE actor_id = ? AND reverted = 0 AND action IN ('import_existing', 'create_card', 'upvote')
                ORDER BY rev DESC
                """,
                (aid,),
            ).fetchall()
            reverted_revs = []
            target_ip_hashes = set()
            for r_rev, diff_str, r_iph in rows:
                try:
                    diff_obj = json.loads(diff_str)
                except Exception:
                    diff_obj = {}
                self._apply_revert_diff_unlocked(aid, diff_obj)
                self.conn.execute("UPDATE kf2026_commits SET reverted = 1 WHERE rev = ?", (r_rev,))
                reverted_revs.append(r_rev)
                if r_iph:
                    target_ip_hashes.add(r_iph)

            self.conn.execute(
                "INSERT OR REPLACE INTO kf2026_banned (target, kind, reason, created_at) VALUES (?, 'actor', 'admin_purge', ?)",
                (aid, now_ts),
            )
            if ban_ip:
                for tiph in target_ip_hashes:
                    self.conn.execute(
                        "INSERT OR REPLACE INTO kf2026_banned (target, kind, reason, created_at) VALUES (?, 'ip', 'admin_purge', ?)",
                        (tiph, now_ts),
                    )
            new_rev, new_hash = self._record_kf_commit_unlocked(
                "purge_actor",
                "admin",
                ip_h,
                f"封禁并清理提交者 {aid[:6]}（撤销 {len(reverted_revs)} 笔）",
                {"purgedActor": aid, "revertedRevs": reverted_revs, "bannedIp": bool(ban_ip)},
                now_ts,
            )
            self.conn.commit()
            self._kf2026_cache = None
            summary = self._build_kf2026_dict_unlocked()
        return 200, {
            "ok": True,
            "purgedActor": aid,
            "revertedCount": len(reverted_revs),
            "commitRev": new_rev,
            "commitHash": new_hash,
            "summary": summary,
        }


def make_handler(store: StatsStore):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            # Keep systemd logs concise; silence routine 200s if desired
            pass

        def _client_ip(self) -> str:
            # Trust X-Real-IP first (set directly by local Nginx to $remote_addr, immune to XFF spoofing)
            xri = self.headers.get("X-Real-IP", "").strip()
            if xri:
                return xri
            xff = self.headers.get("X-Forwarded-For", "")
            if xff:
                return xff.split(",")[-1].strip()
            return self.client_address[0]

        def _is_origin_allowed(self) -> bool:
            origin = self.headers.get("Origin", "").strip()
            if not origin or origin == "null":
                return True
            try:
                ohost = (urlparse(origin).hostname or "").lower()
            except Exception:
                return False
            req_host = (self.headers.get("Host", "").split(":")[0] or "").lower()
            if ohost in ("localhost", "127.0.0.1") or (req_host and ohost == req_host):
                return True
            if ohost.endswith("xn--dlqv1xmqa933btsgpy4af7a8zhr16d.xyz"):
                return True
            return False

        def _send_bytes(self, status: int, body: bytes):
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, status: int, obj: dict):
            self._send_bytes(status, json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

        def _read_json(self) -> dict | None:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                return None
            if length <= 0 or length > MAX_BODY_BYTES:
                return None
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except Exception:
                return None

        def do_GET(self):
            path = urlparse(self.path).path.rstrip("/") or "/"
            if path in ("/health", "/api/stats/health"):
                self._send_json(200, {"ok": True, "validIds": len(store.valid_questions)})
            elif path in ("/captcha", "/api/stats/captcha"):
                code, res = store.create_captcha(self._client_ip())
                self._send_json(code, res)
            elif path in ("/kf2026", "/api/stats/kf2026"):
                kf_tok = self.headers.get("X-KF-Token", "").strip()
                self._send_bytes(200, store.get_kf2026_bytes(kf_tok or None))
            elif path in ("/kf2026/commits", "/api/stats/kf2026/commits"):
                self._send_bytes(200, store.get_kf2026_commits_bytes())
            elif path in ("/", "/summary", "/api/stats", "/api/stats/summary"):
                self._send_bytes(200, store.get_summary_bytes())
            else:
                self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            if not self._is_origin_allowed():
                self._send_json(403, {"ok": False, "error": "forbidden origin"})
                return
            ip = self._client_ip()
            if not store.check_rate_limit(ip):
                self._send_json(429, {"ok": False, "error": "rate limit exceeded"})
                return
            path = urlparse(self.path).path.rstrip("/") or "/"
            data = self._read_json()
            if data is None:
                self._send_json(400, {"ok": False, "error": "invalid json"})
                return
            if path in ("/record", "/api/stats/record"):
                res = store.record_single(data, ip)
                if not res:
                    self._send_json(400, {"ok": False, "error": "invalid question id"})
                    return
                self._send_json(200, res)
            elif path in ("/batch", "/api/stats/batch"):
                res = store.record_batch(data.get("items"), ip)
                self._send_json(200 if res.get("ok") else 400, res)
            elif path in ("/doubt", "/api/stats/doubt"):
                res = store.record_doubt(data.get("id"), data.get("action", "add"), ip)
                if not res:
                    self._send_json(400, {"ok": False, "error": "invalid question id"})
                    return
                if res.get("rateLimited"):
                    self._send_json(429, res)
                    return
                self._send_json(200, res)
            elif path in ("/sync/create", "/api/stats/sync/create"):
                code, res = store.sync_create(
                    data.get("data"),
                    data.get("customId"),
                    data.get("pin"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                    ip,
                )
                self._send_json(code, res)
            elif path in ("/sync/pull", "/api/stats/sync/pull"):
                code, res = store.sync_pull(
                    data.get("syncId"),
                    data.get("pin"),
                    ip,
                    data.get("syncToken"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                )
                self._send_json(code, res)
            elif path in ("/sync/push", "/api/stats/sync/push"):
                code, res = store.sync_push(
                    data.get("syncId"),
                    data.get("data"),
                    data.get("pin"),
                    ip,
                    data.get("syncToken"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                )
                self._send_json(code, res)
            elif path in ("/sync/set-pin", "/api/stats/sync/set-pin"):
                code, res = store.sync_set_pin(
                    data.get("syncId"),
                    data.get("currentPin"),
                    data.get("newPin"),
                    ip,
                    data.get("syncToken"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                )
                self._send_json(code, res)
            elif path in ("/kf2026/import-existing", "/api/stats/kf2026/import-existing"):
                code, res = store.kf2026_import_existing(
                    data.get("ids"),
                    ip,
                    data.get("kfToken"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                )
                self._send_json(code, res)
            elif path in ("/kf2026/create-card", "/api/stats/kf2026/create-card"):
                code, res = store.kf2026_create_card(
                    data.get("title"),
                    data.get("stem"),
                    data.get("answerText"),
                    data.get("explanation"),
                    data.get("chapter"),
                    data.get("qType"),
                    ip,
                    data.get("kfToken"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                )
                self._send_json(code, res)
            elif path in ("/kf2026/upvote", "/api/stats/kf2026/upvote"):
                code, res = store.kf2026_upvote(
                    data.get("id"),
                    ip,
                    data.get("kfToken"),
                    data.get("captchaToken"),
                    data.get("captchaCode"),
                )
                self._send_json(code, res)
            elif path in ("/kf2026/admin/verify", "/api/stats/kf2026/admin/verify"):
                code, res = store.kf2026_admin_verify(data.get("adminKey"), ip)
                self._send_json(code, res)
            elif path in ("/kf2026/admin/revert", "/api/stats/kf2026/admin/revert"):
                code, res = store.kf2026_admin_revert(data.get("adminKey"), data.get("rev"), ip)
                self._send_json(code, res)
            elif path in ("/kf2026/admin/reset", "/api/stats/kf2026/admin/reset"):
                code, res = store.kf2026_admin_reset(data.get("adminKey"), data.get("rev"), ip)
                self._send_json(code, res)
            elif path in ("/kf2026/admin/purge-actor", "/api/stats/kf2026/admin/purge-actor"):
                code, res = store.kf2026_admin_purge_actor(
                    data.get("adminKey"), data.get("actorId"), bool(data.get("banIp", True)), ip
                )
                self._send_json(code, res)
            else:
                self._send_json(404, {"ok": False, "error": "not found"})

    return Handler


def main():
    parser = argparse.ArgumentParser(description="Mayuan Quiz Stats Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--db", default="/var/lib/mayuan-stats/stats.db")
    parser.add_argument("--questions", default="/var/www/mayuan-quiz/questions.js")
    args = parser.parse_args()

    store = StatsStore(args.db, args.questions)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(store))
    print(f"mayuan-stats listening on http://{args.host}:{args.port} (validIds={len(store.valid_questions)})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
