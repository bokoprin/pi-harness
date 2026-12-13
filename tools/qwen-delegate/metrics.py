"""Private, local counters. Never persist prompts, answers, paths or raw exceptions."""
import re
import sqlite3
import time
import uuid
from collections import Counter
from contextlib import closing
from pathlib import Path

STORE = Path.home() / ".local/state/qwen-delegate"
TIMEOUTS = dict(Summarize=60, Analyze=120, Review=180, Implement=300, Retry=300)
CLIENTS = ("Codex", "Antigravity", "Other")
DECISIONS = ("accepted", "partial", "rejected")
SUCCESS = ("ok", "proposal")


def validate(client, batch):
    if client not in (*CLIENTS, "") or not re.fullmatch(r"[A-Za-z0-9_.-]{0,64}", batch):
        raise ValueError("invalid_filter")


def connect():
    STORE.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = sqlite3.connect(STORE / "history.sqlite", timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("""CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, started INTEGER, client TEXT, batch TEXT, mode TEXT,
        status TEXT, decision TEXT, seconds REAL, queue REAL, inference REAL,
        tokens INTEGER, tools INTEGER, tool_errors INTEGER, truncated INTEGER,
        timeout INTEGER, failure TEXT)""")
    return db


def begin(req):
    client = req.get("Client") or "Other"
    batch = req.get("Batch") or ""
    validate(client, batch)
    mode = req["Mode"]
    limit = int(req.get("TimeoutSec") or TIMEOUTS[mode])
    if not 5 <= limit <= 1800:
        raise ValueError("invalid_timeout")
    key = uuid.uuid4().hex
    with closing(connect()) as db, db:
        db.execute("""INSERT INTO runs(id,started,client,batch,mode,status,timeout)
                      VALUES(?,?,?,?,?,'running',?)""",
                   (key, int(time.time()), client, batch, mode, limit))
    return key


def finish(key, result, clock):
    reason = result.get("reason")
    if reason not in ("busy", "inference_timeout", "hardware_warning", "pi_failed",
                      "server_offline", "model_not_ready", "incomplete_response"):
        reason = "other" if reason else None
    with closing(connect()) as db, db:
        db.execute("""UPDATE runs SET status=?,seconds=?,queue=?,inference=?,tokens=?,
                      tools=?,tool_errors=?,truncated=?,failure=? WHERE id=?""",
                   (result["status"], result["seconds"], clock.get("queue", 0),
                    clock.get("inference", 0), result.get("piTokens"), result.get("tools"),
                    result.get("toolErrors"), int(bool(result.get("truncated"))), reason, key))


def feedback(key, decision):
    if decision not in DECISIONS:
        raise ValueError("invalid_decision")
    with closing(connect()) as db, db:
        changed = db.execute("""UPDATE runs SET decision=? WHERE id=?
                            AND status IN ('ok','proposal')""", (decision, key))
        if changed.rowcount != 1:
            raise ValueError("unknown_or_unsuccessful_run")
    return dict(status="recorded", runId=key, decision=decision)


def report(client="", batch="", days=0, recent=0):
    validate(client, batch)
    if not (0 <= days <= 36500 and 0 <= recent <= 100):
        raise ValueError("invalid_range")
    with closing(connect()) as db:
        rows = [dict(r) for r in db.execute("""SELECT * FROM runs
            WHERE (?='' OR client=?) AND (?='' OR batch=?) AND started>=?
            ORDER BY started DESC, rowid DESC""",
            (client, client, batch, batch, int(time.time())-days*86400 if days else 0))]
    def counts(field):
        return dict(Counter(row[field] for row in rows if row[field]))
    states, decisions = counts("status"), counts("decision")
    done = len(rows) - states.get("running", 0)
    success = sum(states.get(k, 0) for k in SUCCESS)
    reviewed = sum(decisions.values())
    def total(field):
        return round(sum(r[field] or 0 for r in rows), 3)
    return dict(status="report", submitted=len(rows), finished=done, successful=success,
                successRate=success/done if done else None, byStatus=states,
                byMode=counts("mode"), byClient=counts("client"), failures=counts("failure"),
                decisions=decisions, reviewed=reviewed, pendingReview=success-reviewed,
                acceptanceRate=decisions.get("accepted", 0)/reviewed if reviewed else None,
                piTokens=total("tokens"), unknownTokens=sum(r["tokens"] is None for r in rows),
                seconds=total("seconds"), queueSeconds=total("queue"),
                inferenceSeconds=total("inference"), toolErrors=total("tool_errors"),
                truncated=total("truncated"), recent=rows[:recent])
