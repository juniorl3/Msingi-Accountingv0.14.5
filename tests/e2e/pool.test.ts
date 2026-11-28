// The SQL plugin's pool can grow past one connection. Then a transaction's BEGIN, writes and COMMIT land on different connections and every write fails as "database is busy".
// Run with: npm run test:e2e   (needs the stub plugin in tests/e2e)
process.env.MSINGI_STUB_POOL = "2";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
const D: any = await import(new URL("../../src/db.ts", import.meta.url).pathname);
const pools = () => (globalThis as any).__stubPools as Array<{ conns: any[] }>;

// 1. a failed first open is not remembered for ever
(globalThis as any).__stubFailNextLoad = true;
await assert.rejects(D.db().then((d: any) => d.select("SELECT 1 AS x")), /boom/);
assert.deepEqual(await (await D.db()).select("SELECT 1 AS x"), [{ x: 1 }], "the next call opens the database again");
const d = await D.db();
await d.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
const count = async () => (await d.select("SELECT COUNT(*) n FROM t"))[0].n;

// 2. the model reproduces the real fault: with two connections in rotation a transaction cannot work
const [c0, c1] = pools().at(-1)!.conns; assert.equal(pools().at(-1)!.conns.length, 2);
c0.exec("BEGIN IMMEDIATE");
assert.throws(() => c1.exec("INSERT INTO t(v) VALUES('x')"), /locked/);
c0.exec("ROLLBACK");

// 3. withTransaction notices the second connection, starts a clean single-connection pool, and the transaction commits
const r = await D.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('a')"); await tx.execute("INSERT INTO t(v) VALUES('b')"); return (await tx.select("SELECT COUNT(*) n FROM t"))[0].n; });
assert.equal(r, 2); assert.equal(await count(), 2);
assert.equal(pools().at(-1)!.conns.length, 1, "the pool was reset to one connection");
assert.ok(await D.poolIsSingle(await D.db()) !== undefined);

// 4. a failing transaction rolls everything back
await assert.rejects(D.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('c')"); throw new Error("stop"); }), /stop/);
assert.equal(await count(), 2);

// 5. the pool grows again and an earlier failure left a transaction open on one connection: the next transaction clears it and works
(globalThis as any).__stubGrow();
const stuck = pools().at(-1)!.conns[0]; stuck.exec("BEGIN IMMEDIATE"); stuck.exec("INSERT INTO t(v) VALUES('stuck')");
await D.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('d')"); });
const rows = (await d.select("SELECT v FROM t ORDER BY id")).map((x: any) => x.v);
assert.deepEqual(rows, ["a", "b", "d"], "the abandoned write was rolled back and the new one saved");

// 6. another program holds the file's write lock for a moment: the transaction waits and then succeeds
const outside = new DatabaseSync((globalThis as any).__stubFile); outside.exec("BEGIN IMMEDIATE");
setTimeout(() => outside.exec("COMMIT"), 600);
await D.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('e')"); });
assert.equal(await count(), 4); outside.close();

// 7. an ordinary query is unaffected by the marker table
assert.deepEqual((await d.select("SELECT name FROM sqlite_master WHERE name='_msingi_conn'")), []);

// 8. a ROLLBACK that really fails is not hidden: the pool is reset, the person is told, the failure is counted, nothing half-saved remains
const diag0 = D.dbDiagnostics(), poolsBefore = pools().length;
(globalThis as any).__stubFailRollback = true;
await assert.rejects(D.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('f')"); throw new Error("stop2"); }), (e: any) => /stop2/.test(e.message) && /connection was reset/.test(e.message));
(globalThis as any).__stubFailRollback = false;
assert.equal(D.dbDiagnostics().rollbackFailures, diag0.rollbackFailures + 1); assert.equal(pools().length, poolsBefore + 1);
assert.match(D.dbDiagnostics().problems.at(-2).what + D.dbDiagnostics().problems.at(-1).what, /ROLLBACK failed/);
assert.equal(await count(), 4, "the unfinished write is gone");

// 9. the pool grows at the very moment a save begins: it is noticed before any data is touched, and the save is repeated on a clean connection
(globalThis as any).__stubGrowOnBegin = true; const poolsBefore9 = pools().length;
await D.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('g')"); });
assert.equal(await count(), 5); assert.ok(pools().length > poolsBefore9);

// 10. the program dies in the middle of a save: after a restart the committed data is intact, the unfinished write is gone, and saving works
const dying = pools().at(-1)!; dying.conns[0].exec("BEGIN IMMEDIATE"); dying.conns[0].exec("INSERT INTO t(v) VALUES('crash')");
(dying as any).close(); // connections vanish with nothing committed
const D2: any = await import(new URL("../../src/db.ts", import.meta.url).pathname + "?restart");
const d2 = await D2.db();
assert.deepEqual((await d2.select("SELECT v FROM t ORDER BY id")).map((x: any) => x.v), ["a", "b", "d", "e", "g"]);
await D2.withTransaction(async (tx: any) => { await tx.execute("INSERT INTO t(v) VALUES('h')"); });
assert.equal((await d2.select("SELECT COUNT(*) n FROM t"))[0].n, 6);

// 11. the health report
const st = await D2.databaseStatus();
assert.equal(st.single, true); assert.equal(st.quickCheckOk, true); assert.equal(st.journalMode, "wal"); assert.equal(st.rollbackFailures, 0, "a fresh start has a clean record");
console.log("db pool tests passed");
