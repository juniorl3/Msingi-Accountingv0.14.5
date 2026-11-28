// Stands in for the Tauri SQL plugin during tests (Node 22+).
// Default: one in-memory SQLite database. With MSINGI_STUB_POOL=N it behaves like the real plugin's pool instead: a file database served by N connections
// that are handed out in rotation, which is what breaks transactions in the app (BEGIN, the writes and COMMIT land on different connections).
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const norm = p => p.map(x => (x === undefined ? null : typeof x === "boolean" ? (x ? 1 : 0) : x));
const POOL = Number(process.env.MSINGI_STUB_POOL || 0);
const file = POOL ? join(mkdtempSync(join(tmpdir(), "msingi-pool-")), "msingi.db") : ":memory:";
globalThis.__stubFile = file; globalThis.__stubPools = []; let loads = 0;
class Pool {
  constructor(n) { this.conns = []; this.idle = []; for (let i = 0; i < n; i++) this.grow(); }
  grow() { const c = new DatabaseSync(file); this.conns.push(c); this.idle.push(c); }
  acquire() { const c = this.idle.shift(); this.idle.push(c); return c; } // first in, first out
  close() { for (const c of this.conns) { try { c.close(); } catch { /* already closed */ } } this.conns = []; this.idle = []; }
}
globalThis.__stubGrow = () => globalThis.__stubPools.at(-1).grow();
export default class Database {
  path = "sqlite:msingi.db";
  static async load() {
    if (globalThis.__stubFailNextLoad) { globalThis.__stubFailNextLoad = false; throw new Error("boom: could not open the database"); }
    const d = new Database();
    if (POOL) { d.pool = new Pool(loads++ === 0 ? POOL : 1); globalThis.__stubPools.push(d.pool); } else d.h = new DatabaseSync(":memory:");
    return d;
  }
  conn() { return this.pool ? this.pool.acquire() : this.h; }
  async execute(sql, p = []) {
    if (globalThis.__stubFailRollback && sql === "ROLLBACK") throw new Error("disk I/O error");
    if (globalThis.__stubGrowOnBegin && this.pool && sql === "BEGIN IMMEDIATE") { globalThis.__stubGrowOnBegin = false; this.pool.grow(); }
    const r = this.conn().prepare(sql).run(...norm(p));
    return { rowsAffected: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) }; }
  async select(sql, p = []) { return this.conn().prepare(sql).all(...norm(p)).map(r => ({ ...r })); }
  async close() { if (this.pool) this.pool.close(); return true; }
}
