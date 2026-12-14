#!/usr/bin/env python3
"""Print an aggregate-only snapshot. Run on the approved database host."""
import argparse
import datetime as dt
import json
import sqlite3
from pathlib import Path
from time import monotonic


def snapshot(path):
    db = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro",
                         uri=True, timeout=0.25)
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        now = dt.datetime.now(dt.timezone.utc)
        captured = int(now.timestamp() * 1000)
        start = captured - 30 * 86_400_000

        def bound(ms):
            return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")

        lower, upper = bound(start), bound(captured)
        deadline = monotonic() + 4

        def row(sql, *args):
            if monotonic() >= deadline:
                return None
            limit = min(deadline, monotonic() + 1)
            db.set_progress_handler(lambda: int(monotonic() >= limit), 1000)
            try:
                return db.execute(sql, args).fetchone()
            except sqlite3.OperationalError:
                # Missing column/table, contention and interrupted scans are unknown, not zero.
                return None
            finally:
                db.set_progress_handler(None, 0)

        def scalar(sql, *args):
            values = row(sql, *args)
            return None if values is None else values[0]

        new = scalar("SELECT count(*) FROM users WHERE created_at>=? AND created_at<?", lower, upper)
        login = scalar("SELECT count(*) FROM users WHERE created_at<? AND last_login_at>=? AND last_login_at<?",
                       lower, lower, upper)
        rules = row("""SELECT count(*),coalesce(sum(CASE WHEN last_run_status='failed' THEN 1 ELSE 0 END),0)
                       FROM scheduled_analyses WHERE is_active=1""")
        feedback = scalar("""SELECT count(*) FROM feedbacks
                             WHERE replied_at IS NULL AND coalesce(trim(admin_reply),'')=''""")
        return {"version": 1, "source": "tradingagents.sqlite.v1", "capturedAt": captured,
                "windowStart": start, "newAccounts": new, "olderReauthenticated": login,
                "scheduledRules": None if rules is None else {"active": rules[0], "failed": rules[1]},
                "unansweredFeedback": feedback}
    finally:
        db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, type=Path, help="existing SQLite file; read-only")
    print(json.dumps(snapshot(parser.parse_args().db), separators=(",", ":")))
