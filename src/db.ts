import Database from "@tauri-apps/plugin-sql";
import { BUSY, retryBusy } from "./dbRetry";

/**
 * Database access, serialised.
 *
 * tauri-plugin-sql hands every execute()/select() call to a pool of SQLite connections and cannot pin a
 * transaction to one of them. Whenever the screens fired reads at the same time (React effects do), the pool
 * opened a second connection, and a transaction's BEGIN, its writes and its COMMIT/ROLLBACK could land on
 * different connections. The result was "database is locked" (code 5) on the first write after the BEGIN,
 * a failed ROLLBACK that left the transaction open, and every later write failing until the app was restarted.
 *
 * To prevent that, every call goes through one queue, so the pool never needs more than one connection, and
 * multi-statement writes use withTransaction(), which holds the queue for the whole transaction.
 * Code running inside withTransaction() MUST use the `tx` it is given and never call db(), or it would wait
 * for the queue that it is itself holding.
 */
export type Conn = {
  execute(sql: string, params?: unknown[]): Promise<{ rowsAffected: number; lastInsertId?: number }>;
  select<T = unknown>(sql: string, params?: unknown[]): Promise<T>;
};

let rawPromise: Promise<Database> | null = null;

/**
 * Open the app-local database once and configure SQLite before exposing it to callers.
 * WAL allows readers to continue while a writer is active; busy_timeout gives short-lived
 * Windows file locks (for example, an antivirus scan) time to clear. These settings do not
 * replace the application-level queue or transaction handling below.
 * A failed open is forgotten, so the next call tries again instead of failing until the app is restarted.
 */
const raw = () => (rawPromise ??= Database.load("sqlite:msingi.db").then(async database => {
  await retryBusy(() => database.execute("PRAGMA busy_timeout = 8000"));
  await retryBusy(() => database.execute("PRAGMA journal_mode = WAL"));
  await retryBusy(() => database.execute("PRAGMA synchronous = NORMAL"));
  await retryBusy(() => database.execute("PRAGMA foreign_keys = ON"));
  return database;
}).catch(e => { rawPromise = null; throw e; }));

let tail: Promise<unknown> = Promise.resolve();
function queued<T>(job: () => Promise<T>): Promise<T> {
  const run = tail.then(job);
  tail = run.then(() => undefined, () => undefined); // the queue itself never rejects
  return run;
}

/**
 * Is every call reaching the same SQLite connection? Each connection has its own TEMP schema, so a marker table made through one call is
 * missing (or carries a different id) when a later call is served by another connection. Any other failure says nothing and counts as fine.
 */
export async function poolIsSingle(r: Pick<Conn, "execute" | "select">): Promise<boolean> {
  try {
    await r.execute("CREATE TEMP TABLE IF NOT EXISTS _msingi_conn AS SELECT hex(randomblob(8)) AS id");
    const a = await r.select<Array<{ id: string }>>("SELECT id FROM temp._msingi_conn"), b = await r.select<Array<{ id: string }>>("SELECT id FROM temp._msingi_conn");
    return a.length === 1 && b.length === 1 && a[0].id === b[0].id;
  } catch (e) { return !/no such table/i.test(String(e)); }
}

// ---- what has gone wrong since Msingi started (shown on the posting-checks page) ----
export type DbProblem = { at: string; what: string };
const problems: DbProblem[] = []; let poolResets = 0, rollbackFailures = 0;
const note = (what: string) => { problems.push({ at: new Date().toISOString(), what }); if (problems.length > 30) problems.shift(); };
export const dbDiagnostics = () => ({ poolResets, rollbackFailures, problems: [...problems] });

/** Closes every pooled connection (SQLite rolls back anything left open on them) and opens a fresh pool with one connection. Only call while holding the queue. */
async function resetPool(reason: string): Promise<void> {
  poolResets++; note(`Connection pool reset: ${reason}`);
  const old = rawPromise; rawPromise = null;
  try { const r = (await old) as unknown as { close?: (db?: string) => Promise<boolean>; path?: string } | undefined; if (r?.close) await r.close(r.path); } catch { /* it was already closed or never opened */ }
  await raw();
}
/** Runs before every transaction: if the pool has grown past one connection, a transaction's statements would be spread across them and fail as "busy". */
async function ensureSingleConnection(): Promise<void> {
  const r = await raw();
  if (!(await poolIsSingle(r))) await resetPool("more than one database connection was open");
}

const shared: Conn = {
  // A statement that fails with "database is locked" changed nothing, so it is safe to try again a few times.
  execute: (sql, params) => queued(async () => retryBusy(async () => (await raw()).execute(sql, params))),
  select: <T,>(sql: string, params?: unknown[]) => queued(async () => retryBusy(async () => (await raw()).select<T>(sql, params))),
};
export async function db(): Promise<Conn> { return shared; }

/** For the health check: is there one connection, which journal mode is in use, does SQLite's own quick check pass, and what has gone wrong this session. */
export async function databaseStatus() {
  return queued(async () => {
    const r = await raw();
    const single = await poolIsSingle(r);
    const mode = String((await r.select<Array<{ journal_mode: string }>>("PRAGMA journal_mode"))[0]?.journal_mode ?? "unknown");
    const quick = (await r.select<Array<{ quick_check: string }>>("PRAGMA quick_check")).map(x => String(x.quick_check));
    return { single, journalMode: mode, quickCheckOk: quick.length === 1 && quick[0] === "ok", quickCheck: quick.slice(0, 3).join("; "), ...dbDiagnostics() };
  });
}

const busyMessage = "The database is busy. Another Msingi window or program may have it open. Nothing was saved. Close other copies of Msingi (check Task Manager on Windows), wait a few seconds and try again.";
const RESET_NOTE = " The database connection was reset so that nothing half-saved remains; nothing was saved.";

/** Runs fn inside BEGIN IMMEDIATE ... COMMIT on a single connection. Any error rolls everything back. */
export function withTransaction<T>(fn: (tx: Conn) => Promise<T>): Promise<T> {
  return queued(async () => {
    try { await ensureSingleConnection(); } catch { /* the transaction below reports any real problem */ }
    for (let attempt = 0; ; attempt++) {
      const r = await raw();
      const tx: Conn = { execute: (sql, params) => r.execute(sql, params), select: <U,>(sql: string, params?: unknown[]) => r.select<U>(sql, params) };
      /**
       * Ends the transaction without hiding what happened. "No transaction is active" can mean SQLite already ended it, or that this call reached a
       * different connection than BEGIN did, so the connections are checked; any other failure resets the pool, which discards the open transaction.
       * Returns true when the state is certain.
       */
      const rollback = async (): Promise<boolean> => {
        try { await r.execute("ROLLBACK"); return true; }
        catch (e) {
          if (/no transaction is active|cannot rollback/i.test(String(e))) {
            try { if (await poolIsSingle(r)) return true; } catch { /* treated as uncertain below */ }
            try { await resetPool("a transaction may have been left open on another connection"); } catch { /* reported by the next call */ }
            return false;
          }
          rollbackFailures++; note(`ROLLBACK failed: ${String(e).slice(0, 200)}`);
          try { await resetPool("ROLLBACK failed"); } catch { /* reported by the next call */ }
          return false;
        }
      };
      const fail = async (e: unknown): Promise<never> => {
        const certain = await rollback();
        if (BUSY.test(String(e))) { if (certain) { try { await resetPool("database was busy during a save"); } catch { /* ignore */ } } throw new Error(busyMessage); }
        if (!certain && e instanceof Error) throw new Error(e.message + RESET_NOTE);
        throw e;
      };
      try { await retryBusy(() => r.execute("BEGIN IMMEDIATE")); }
      catch (e) {
        if (!BUSY.test(String(e)) && !/within a transaction/i.test(String(e))) throw e;
        // Nothing has run yet, so starting over on a fresh connection is safe. This clears a transaction left open by an earlier failure.
        if (attempt === 0) { try { await resetPool("could not start a save (database busy)"); continue; } catch { /* fall through to the message */ } }
        throw new Error(busyMessage);
      }
      // Now that the write lock is held, confirm again that every call reaches this connection, before any data is touched.
      let still = false; try { still = await poolIsSingle(r); } catch { still = false; }
      if (!still) {
        await rollback();
        try { await resetPool("the connection changed right after a save began"); } catch { /* ignore */ }
        if (attempt === 0) continue;
        throw new Error(busyMessage);
      }
      let result: T;
      try { result = await fn(tx); } catch (e) { return fail(e); }
      try { await r.execute("COMMIT"); } catch (e) { return fail(e); }
      return result;
    }
  });
}

/** Runs fn on `conn` when the caller already holds a transaction, otherwise in a new one. */
export function inTx<T>(conn: Conn | undefined, fn: (tx: Conn) => Promise<T>): Promise<T> { return conn ? fn(conn) : withTransaction(fn); }

/** The id SQLite assigned to a row just inserted through `result`; throws rather than returning a wrong id. */
export function insertedId(result: { lastInsertId?: number }, what: string): number {
  const id = Number(result.lastInsertId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Msingi could not confirm the new ${what} ID. Nothing was saved; please try again.`);
  return id;
}

export async function initialise() {
  const d = await db();
  await d.execute(`CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('income','expense')),
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    amount REAL NOT NULL CHECK(amount > 0),
    payment_method TEXT NOT NULL DEFAULT 'Cash',
    reference TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await d.execute(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL
  )`);
  await d.execute(`INSERT OR IGNORE INTO settings(key,value) VALUES ('business_name','My Business'),('currency','TZS')`);
}

export type Tx = { id:number; date:string; kind:"income"|"expense"; category:string; description:string; amount:number; payment_method:string; reference?:string; vat_tzs?:number; vat_treatment?:string; vat_rate?:number; amount_includes_vat?:number };
export async function getTransactions(): Promise<Tx[]> {
  const d = await db();
  return await d.select<Tx[]>(`SELECT t.* FROM transactions t
    WHERE NOT EXISTS (
      SELECT 1 FROM journal_entries j
      WHERE j.source_type='transaction' AND j.source_id=CAST(t.id AS TEXT) AND j.status='reversed'
    )
    ORDER BY t.date DESC, t.id DESC`);
}
export async function addTransaction(tx: Omit<Tx,"id">) {
  const d = await db();
  await d.execute("INSERT INTO transactions(date,kind,category,description,amount,payment_method,reference) VALUES(?,?,?,?,?,?,?)",
    [tx.date,tx.kind,tx.category,tx.description,tx.amount,tx.payment_method,tx.reference || ""]);
}
export async function deleteTransaction(id:number) {
  const d = await db();
  await d.execute("DELETE FROM transactions WHERE id = ?",[id]);
}
