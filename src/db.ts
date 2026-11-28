import { invoke } from "@tauri-apps/api/core";
import { BUSY, retryBusy } from "./dbRetry";

/**
 * All database access is performed by one Rust-owned SQLite connection. In
 * particular, a transaction keeps its connection in Rust while JS invokes
 * transaction-scoped commands; it never relies on a SQL plugin connection pool.
 *
 * Calls are serialized here as well as by the Rust mutex. Code inside
 * withTransaction() must use the supplied tx rather than db(), otherwise it
 * would wait for the queue that it is currently holding.
 */
export type Conn = {
  execute(sql: string, params?: unknown[]): Promise<{ rowsAffected: number; lastInsertId?: number }>;
  select<T = unknown>(sql: string, params?: unknown[]): Promise<T>;
};

type DbStatus = {
  single: boolean;
  journalMode: string;
  quickCheckOk: boolean;
  quickCheck: string;
  poolResets: number;
  rollbackFailures: number;
  problems: Array<{ at: string; what: string }>;
};

let tail: Promise<unknown> = Promise.resolve();
function queued<T>(job: () => Promise<T>): Promise<T> {
  const run = tail.then(job);
  tail = run.then(() => undefined, () => undefined);
  return run;
}

const problems: Array<{ at: string; what: string }> = [];
let rollbackFailures = 0;
const note = (what: string) => {
  problems.push({ at: new Date().toISOString(), what });
  if (problems.length > 30) problems.shift();
};
export const dbDiagnostics = () => ({ poolResets: 0, rollbackFailures, problems: [...problems] });

const callExecute = (sql: string, params: unknown[] = []) =>
  invoke<{ rowsAffected: number; lastInsertId?: number }>("database_execute", { sql, params });
const callSelect = <T,>(sql: string, params: unknown[] = []) =>
  invoke<T>("database_select", { sql, params });

const shared: Conn = {
  execute: (sql, params) => queued(() => retryBusy(() => callExecute(sql, params))),
  select: <T,>(sql: string, params?: unknown[]) => queued(() => retryBusy(() => callSelect<T>(sql, params))),
};
export async function db(): Promise<Conn> { return shared; }

/** The Rust backend owns exactly one connection, so pool pinning is guaranteed. */
export async function poolIsSingle(_r?: Pick<Conn, "execute" | "select">): Promise<boolean> { return true; }

/** Checks the active connection and returns the session's database diagnostics. */
export function databaseStatus(): Promise<DbStatus> {
  return queued(() => invoke<DbStatus>("database_status"));
}

const busyMessage = "The database is busy. Another program may have the database open. Nothing was saved. Close other copies of Msingi, wait a few seconds and try again. If the problem continues, contact support.";

/** Runs fn in a transaction pinned to the Rust-owned connection. */
export function withTransaction<T>(fn: (tx: Conn) => Promise<T>): Promise<T> {
  return queued(async () => {
    const txId = await retryBusy(() => invoke<number>("database_tx_begin"));
    const tx: Conn = {
      execute: (sql, params = []) => retryBusy(() => invoke("database_tx_execute", { txId, sql, params })),
      select: <U,>(sql: string, params: unknown[] = []) => retryBusy(() => invoke<U>("database_tx_select", { txId, sql, params })),
    };
    const rollback = async () => {
      try { await invoke("database_tx_rollback", { txId }); return true; }
      catch (e) { rollbackFailures++; note(`Transaction rollback failed: ${String(e).slice(0, 200)}`); return false; }
    };
    let result: T;
    try { result = await fn(tx); }
    catch (e) {
      const rolledBack = await rollback();
      if (BUSY.test(String(e))) throw new Error(busyMessage);
      if (!rolledBack && e instanceof Error) throw new Error(`${e.message} The database transaction was reset; nothing was saved.`);
      throw e;
    }
    try { await retryBusy(() => invoke("database_tx_commit", { txId })); }
    catch (e) {
      await rollback();
      if (BUSY.test(String(e))) throw new Error(busyMessage);
      throw e;
    }
    return result;
  });
}

/** Runs fn on conn when already inside a transaction, otherwise starts one. */
export function inTx<T>(conn: Conn | undefined, fn: (tx: Conn) => Promise<T>): Promise<T> { return conn ? fn(conn) : withTransaction(fn); }

/** The ID SQLite assigned to a newly inserted row. */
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
