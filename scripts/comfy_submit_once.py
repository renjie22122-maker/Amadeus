"""Submit an authorized ComfyUI workflow once per stable operation key.

Keep the SQLite ledger beside project work across restarts. An ambiguous
transport outcome requires reconciliation; invoking this function never retries it.
"""
import hashlib
import json
from pathlib import Path
import sqlite3
import urllib.request
import uuid


def submit_once(ledger, key, workflow, send=None):
    if not key or not isinstance(workflow, dict) or not workflow:
        raise ValueError("A stable operation key and workflow are required")
    digest = hashlib.sha256(json.dumps(workflow, sort_keys=True, separators=(",", ":"),
                                       ensure_ascii=False).encode()).hexdigest()
    db = sqlite3.connect(Path(ledger), timeout=15)
    try:
        with db:
            db.execute("CREATE TABLE IF NOT EXISTS submissions (key TEXT PRIMARY KEY, digest TEXT NOT NULL, receipt TEXT)")
            inserted = db.execute("INSERT OR IGNORE INTO submissions VALUES (?,?,NULL)", (key, digest)).rowcount
            saved_digest, receipt = db.execute("SELECT digest,receipt FROM submissions WHERE key=?", (key,)).fetchone()
        if saved_digest != digest:
            raise ValueError("Operation key already belongs to a different workflow")
        if not inserted:
            if receipt:
                return receipt
            raise RuntimeError("Submission already reserved. Inspect queue/history before retrying.")
        if send is None:
            def send(payload):
                req = urllib.request.Request("http://127.0.0.1:8188/prompt",
                                             data=json.dumps(payload).encode(),
                                             headers={"Content-Type": "application/json"})
                class NoRedirect(urllib.request.HTTPRedirectHandler):
                    def redirect_request(self, *args):
                        return None
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
                with opener.open(req, timeout=30) as response:
                    return json.load(response)
        receipt = str(uuid.UUID(send({"prompt": workflow, "client_id": str(uuid.uuid4())})["prompt_id"]))
        with db:
            db.execute("UPDATE submissions SET receipt=? WHERE key=?", (receipt,key))
        return receipt
    finally:
        db.close()


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", required=True)
    parser.add_argument("--key", required=True)
    parser.add_argument("--workflow", required=True)
    args = parser.parse_args()
    graph = json.loads(Path(args.workflow).read_text(encoding="utf-8-sig"))
    print("prompt_id", submit_once(args.ledger, args.key, graph), flush=True)
