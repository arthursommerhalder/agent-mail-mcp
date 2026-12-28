import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import type { Proposal } from "./mail.ts";

type Row = { id: string; payload: string; expires: number; state: string };
export function store(path: string, now = Date.now) {
  const db = new DatabaseSync(path);
  db.exec(`
 PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS drafts(
 id TEXT PRIMARY KEY,account TEXT NOT NULL,request TEXT NOT NULL,payload TEXT NOT NULL,
 expires INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending', UNIQUE(account,request)) STRICT;
 CREATE TABLE IF NOT EXISTS audit(at INTEGER DEFAULT(unixepoch()),event TEXT,account TEXT,id TEXT) STRICT;
 CREATE TRIGGER IF NOT EXISTS immutable BEFORE UPDATE OF id,account,request,payload,expires ON drafts
 BEGIN SELECT RAISE(ABORT,'immutable'); END;
 CREATE TRIGGER IF NOT EXISTS created AFTER INSERT ON drafts
 BEGIN INSERT INTO audit(event,account,id) VALUES('draft',NEW.account,NEW.id); END;
 CREATE TRIGGER IF NOT EXISTS changed AFTER UPDATE OF state ON drafts
 BEGIN INSERT INTO audit(event,account,id) VALUES(NEW.state,NEW.account,NEW.id); END;
 `);
  function get(id: string) {
    const row = db.prepare("SELECT * FROM drafts WHERE id=?").get(id) as
      Row | undefined;
    if (!row) throw Error();
    const { expires, payload, state } = row;
    const digest = createHash("sha256")
      .update(JSON.stringify([id, expires, payload]))
      .digest("hex");
    return {
      id,
      expires,
      digest,
      state: state === "pending" && expires <= now() ? "expired" : state,
      message: JSON.parse(payload) as Proposal & { from: string },
    };
  }
  function draft(p: Proposal, from: string) {
    const payload = JSON.stringify({ ...p, from });
    db.prepare(
      "INSERT INTO drafts(id,account,request,payload,expires) VALUES(?,?,?,?,?) ON CONFLICT(account,request) DO NOTHING",
    ).run(randomUUID(), p.account, p.key, payload, now() + 600000);
    const row = db
      .prepare("SELECT * FROM drafts WHERE account=? AND request=?")
      .get(p.account, p.key) as Row;
    if (row.payload !== payload) throw Error();
    const { id, state, expires } = get(row.id);
    return { id, state, expires };
  }
  // Commit before network I/O. Crashes and lost replies must both prevent resubmission.
  async function approve(
    id: string,
    digest: string,
    send: (p: Proposal & { from: string }) => Promise<void>,
  ) {
    const view = get(id);
    if (view.digest !== digest || view.state !== "pending") throw Error();
    const claimed = db
      .prepare(
        "UPDATE drafts SET state='approved_unknown' WHERE id=? AND state='pending' AND expires>?",
      )
      .run(id, now());
    if (!claimed.changes) throw Error();
    try {
      await send(view.message);
    } catch {
      return { state: "approved_unknown" };
    }
    db.prepare("UPDATE drafts SET state='accepted' WHERE id=?").run(id);
    return { state: "accepted" };
  }
  function audit(event: "read" | "denied" | "failed", account?: string) {
    db.prepare("INSERT INTO audit(event,account) VALUES(?,?)").run(
      event,
      account ?? null,
    );
  }
  return { get, draft, approve, audit, close: () => db.close() };
}
