#!/usr/bin/env python3
"""
Lightweight, zero-dependency anonymous quiz accuracy & option-distribution stats server.
Uses Python 3 stdlib (ThreadingHTTPServer + sqlite3 WAL mode).
"""

import argparse
import hashlib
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
MAX_BATCH_ITEMS = 120
RATE_WINDOW_SEC = 60.0
RATE_MAX_POSTS = 240
PIN_FAIL_WINDOW_SEC = 600.0
PIN_FAIL_MAX = 6

SYNC_ID_RE = re.compile(r"^[A-Z]{4}$")
SYNC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ"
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


class StatsStore:
    def __init__(self, db_path: str, questions_js_path: str):
        self.db_path = db_path
        self.valid_questions = self._load_valid_questions(questions_js_path)
        self.lock = threading.Lock()
        self.rate_lock = threading.Lock()
        self.rate_buckets: dict[str, deque] = {}
        self.pin_fail_buckets: dict[str, deque] = {}
        self.last_rate_prune = time.monotonic()
        self._summary_cache: bytes | None = None

        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.execute("PRAGMA synchronous=NORMAL;")
        self.conn.execute("PRAGMA busy_timeout=5000;")
        self._init_schema()

    def _load_valid_questions(self, questions_js_path: str) -> dict[str, str]:
        """Return { q_id: section } whitelist from questions.js or questions.json."""
        valid: dict[str, str] = {}
        if not questions_js_path or not os.path.exists(questions_js_path):
            return valid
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
        return valid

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
                """
            )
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

    def record_single(self, item: dict) -> dict | None:
        parsed = self._sanitize_item(item)
        if not parsed:
            return None
        qid, correct, keys = parsed
        now_ts = int(time.time())
        with self.lock:
            self._record_one_unlocked(qid, correct, keys, now_ts)
            self.conn.commit()
            self._summary_cache = None
            stat = self._get_question_stat_unlocked(qid)
            total_a, total_c, total_d = self._get_totals_unlocked()
        return {"ok": True, "id": qid, "stat": stat, "totalAttempts": total_a, "totalCorrect": total_c, "totalDoubts": total_d}

    def record_doubt(self, qid, action: str = "add") -> dict | None:
        if not isinstance(qid, str) or qid not in self.valid_questions:
            return None
        delta = -1 if str(action).lower() == "remove" else 1
        now_ts = int(time.time())
        with self.lock:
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

    def record_batch(self, items: list) -> dict:
        if not isinstance(items, list):
            return {"ok": False, "error": "invalid items"}
        cleaned = []
        for it in items[:MAX_BATCH_ITEMS]:
            p = self._sanitize_item(it)
            if p:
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
        raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        if len(raw.encode("utf-8")) > MAX_BODY_BYTES - 2048:
            return None
        return raw

    def sync_create(self, data, custom_id=None, pin=None) -> tuple[int, dict]:
        payload = self._serialize_sync_data(data)
        if payload is None:
            return 400, {"ok": False, "error": "同步数据格式无效或超出大小限制"}
        norm_pin = self._normalize_pin(pin)
        if norm_pin is None:
            return 400, {"ok": False, "error": "验证码长度需为 4–16 位（或留空不设）"}
        pin_hash = hash_pin(norm_pin) if norm_pin else ""
        now_ts = int(time.time())

        with self.lock:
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
        return 200, {"ok": True, "syncId": sid, "hasPin": bool(pin_hash), "updatedAt": now_ts}

    def sync_pull(self, raw_id, pin, ip: str) -> tuple[int, dict]:
        sid = self._normalize_sync_id(raw_id)
        if not sid:
            return 400, {"ok": False, "error": "同步码必须是 4 个英文字母"}
        if self._is_pin_locked_out(ip, sid):
            return 429, {"ok": False, "error": "验证码错误次数过多，请 10 分钟后再试"}

        with self.lock:
            row = self.conn.execute(
                "SELECT payload, pin_hash, updated_at FROM user_sync WHERE sync_id = ?", (sid,)
            ).fetchone()
        if not row:
            return 404, {"ok": False, "error": f"同步码 {sid} 不存在，请检查拼写或先生成"}
        payload_str, pin_hash, updated_at = row
        if pin_hash:
            if not verify_pin(str(pin or "").strip(), pin_hash):
                self._record_pin_failure(ip, sid)
                return 403, {"ok": False, "needPin": True, "error": "该同步码已开启验证码保护，请输入正确的验证码"}
            self._clear_pin_failures(ip, sid)
        try:
            parsed = json.loads(payload_str)
        except Exception:
            parsed = {"records": {}}
        return 200, {
            "ok": True,
            "syncId": sid,
            "hasPin": bool(pin_hash),
            "updatedAt": updated_at,
            "data": parsed,
        }

    def sync_push(self, raw_id, data, pin, ip: str) -> tuple[int, dict]:
        sid = self._normalize_sync_id(raw_id)
        if not sid:
            return 400, {"ok": False, "error": "同步码必须是 4 个英文字母"}
        if self._is_pin_locked_out(ip, sid):
            return 429, {"ok": False, "error": "验证码错误次数过多，请 10 分钟后再试"}
        payload = self._serialize_sync_data(data)
        if payload is None:
            return 400, {"ok": False, "error": "同步数据格式无效或超出大小限制"}
        now_ts = int(time.time())

        with self.lock:
            row = self.conn.execute("SELECT pin_hash FROM user_sync WHERE sync_id = ?", (sid,)).fetchone()
            if not row:
                return 404, {"ok": False, "error": f"同步码 {sid} 不存在，请先创建"}
            pin_hash = row[0]
            if pin_hash:
                if not verify_pin(str(pin or "").strip(), pin_hash):
                    self._record_pin_failure(ip, sid)
                    return 403, {"ok": False, "needPin": True, "error": "验证码错误，上传已被拦截"}
                self._clear_pin_failures(ip, sid)
            self.conn.execute(
                "UPDATE user_sync SET payload = ?, updated_at = ? WHERE sync_id = ?",
                (payload, now_ts, sid),
            )
            self.conn.commit()
        return 200, {"ok": True, "syncId": sid, "hasPin": bool(pin_hash), "updatedAt": now_ts}

    def sync_set_pin(self, raw_id, current_pin, new_pin, ip: str) -> tuple[int, dict]:
        sid = self._normalize_sync_id(raw_id)
        if not sid:
            return 400, {"ok": False, "error": "同步码必须是 4 个英文字母"}
        if self._is_pin_locked_out(ip, sid):
            return 429, {"ok": False, "error": "验证码错误次数过多，请 10 分钟后再试"}
        norm_new = self._normalize_pin(new_pin)
        if norm_new is None:
            return 400, {"ok": False, "error": "新验证码长度需为 4–16 位（留空则关闭拦截）"}

        with self.lock:
            row = self.conn.execute("SELECT pin_hash FROM user_sync WHERE sync_id = ?", (sid,)).fetchone()
            if not row:
                return 404, {"ok": False, "error": f"同步码 {sid} 不存在"}
            pin_hash = row[0]
            if pin_hash:
                if not verify_pin(str(current_pin or "").strip(), pin_hash):
                    self._record_pin_failure(ip, sid)
                    return 403, {"ok": False, "needPin": True, "error": "原验证码错误，无法修改"}
                self._clear_pin_failures(ip, sid)
            next_hash = hash_pin(norm_new) if norm_new else ""
            self.conn.execute("UPDATE user_sync SET pin_hash = ? WHERE sync_id = ?", (next_hash, sid))
            self.conn.commit()
        return 200, {"ok": True, "syncId": sid, "hasPin": bool(next_hash)}


def make_handler(store: StatsStore):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            # Keep systemd logs concise; silence routine 200s if desired
            pass

        def _client_ip(self) -> str:
            xff = self.headers.get("X-Forwarded-For", "")
            if xff:
                return xff.split(",")[0].strip()
            xri = self.headers.get("X-Real-IP", "")
            if xri:
                return xri.strip()
            return self.client_address[0]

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
            elif path in ("/", "/summary", "/api/stats", "/api/stats/summary"):
                self._send_bytes(200, store.get_summary_bytes())
            else:
                self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self):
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
                res = store.record_single(data)
                if not res:
                    self._send_json(400, {"ok": False, "error": "invalid question id"})
                    return
                self._send_json(200, res)
            elif path in ("/batch", "/api/stats/batch"):
                res = store.record_batch(data.get("items"))
                self._send_json(200 if res.get("ok") else 400, res)
            elif path in ("/doubt", "/api/stats/doubt"):
                res = store.record_doubt(data.get("id"), data.get("action", "add"))
                if not res:
                    self._send_json(400, {"ok": False, "error": "invalid question id"})
                    return
                self._send_json(200, res)
            elif path in ("/sync/create", "/api/stats/sync/create"):
                code, res = store.sync_create(data.get("data"), data.get("customId"), data.get("pin"))
                self._send_json(code, res)
            elif path in ("/sync/pull", "/api/stats/sync/pull"):
                code, res = store.sync_pull(data.get("syncId"), data.get("pin"), ip)
                self._send_json(code, res)
            elif path in ("/sync/push", "/api/stats/sync/push"):
                code, res = store.sync_push(data.get("syncId"), data.get("data"), data.get("pin"), ip)
                self._send_json(code, res)
            elif path in ("/sync/set-pin", "/api/stats/sync/set-pin"):
                code, res = store.sync_set_pin(data.get("syncId"), data.get("currentPin"), data.get("newPin"), ip)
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
