// Stands in for the Rust-owned SQLite connection during e2e tests.
// The production app uses one connection; this bridge models the same commands.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const file = process.env.MSINGI_STUB_POOL ? join(mkdtempSync(join(tmpdir(), "msingi-rust-db-")), "msingi.db") : ":memory:";
const conn = new DatabaseSync(file);
conn.exec("PRAGMA busy_timeout = 8000");
if (file !== ":memory:") conn.exec("PRAGMA journal_mode = WAL");
conn.exec("PRAGMA synchronous = NORMAL");
conn.exec("PRAGMA foreign_keys = ON");
let activeTx = null;
let nextTx = 1;
const params = xs => xs.map(x => x === undefined ? null : typeof x === "boolean" ? (x ? 1 : 0) : x);
const select = (sql, values = []) => conn.prepare(sql).all(...params(values)).map(row => ({ ...row }));
const execute = (sql, values = []) => {
  const result = conn.prepare(sql).run(...params(values));
  return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) };
};
export async function invokeDatabase(command, args = {}) {
  const { sql, params: values = [], txId } = args;
  switch (command) {
    case "database_execute":
      if (activeTx !== null) throw new Error("A database transaction is already in progress.");
      return execute(sql, values);
    case "database_select":
      if (activeTx !== null) throw new Error("A database transaction is already in progress.");
      return select(sql, values);
    case "database_tx_begin":
      if (activeTx !== null) throw new Error("A database transaction is already in progress.");
      conn.exec("BEGIN IMMEDIATE"); activeTx = nextTx++; return activeTx;
    case "database_tx_execute":
      if (activeTx !== txId) throw new Error("This database transaction is no longer active.");
      return execute(sql, values);
    case "database_tx_select":
      if (activeTx !== txId) throw new Error("This database transaction is no longer active.");
      return select(sql, values);
    case "database_tx_commit":
      if (activeTx !== txId) throw new Error("This database transaction is no longer active.");
      conn.exec("COMMIT"); activeTx = null; return null;
    case "database_tx_rollback":
      if (activeTx !== txId) throw new Error("This database transaction is no longer active.");
      conn.exec("ROLLBACK"); activeTx = null; return null;
    case "database_status": {
      const journalMode = select("PRAGMA journal_mode")[0]?.journal_mode ?? "unknown";
      const checks = select("PRAGMA quick_check").map(x => String(x.quick_check));
      return { single: true, journalMode, quickCheckOk: checks.length === 1 && checks[0] === "ok", quickCheck: checks.slice(0, 3).join("; "), poolResets: 0, rollbackFailures: 0, problems: [] };
    }
    default: throw new Error(`Unstubbed Tauri command: ${command}`);
  }
}
