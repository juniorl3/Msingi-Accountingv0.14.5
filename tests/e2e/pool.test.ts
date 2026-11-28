// Exercises the same Rust-command bridge used in production. The stub backend
// owns one SQLite connection, so BEGIN, writes, reads, and COMMIT stay pinned.
process.env.MSINGI_STUB_POOL = "2";
import assert from "node:assert/strict";
const D: any = await import(new URL("../../src/db.ts", import.meta.url).pathname);
const d = await D.db();
await d.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
const count = async () => (await d.select("SELECT COUNT(*) n FROM t"))[0].n;

const result = await D.withTransaction(async (tx: any) => {
  await tx.execute("INSERT INTO t(v) VALUES(?)", ["a"]);
  await tx.execute("INSERT INTO t(v) VALUES(?)", ["b"]);
  return (await tx.select("SELECT COUNT(*) n FROM t"))[0].n;
});
assert.equal(result, 2);
assert.equal(await count(), 2);

await assert.rejects(D.withTransaction(async (tx: any) => {
  await tx.execute("INSERT INTO t(v) VALUES(?)", ["rolled back"]);
  throw new Error("stop");
}), /stop/);
assert.equal(await count(), 2, "failed transaction was rolled back");

const simultaneous = await Promise.all(Array.from({ length: 10 }, (_, i) =>
  D.withTransaction(async (tx: any) => {
    await tx.execute("INSERT INTO t(v) VALUES(?)", [`parallel-${i}`]);
    return (await tx.select("SELECT COUNT(*) n FROM t"))[0].n;
  })
));
assert.equal(simultaneous.length, 10);
assert.equal(await count(), 12);
const status = await D.databaseStatus();
assert.equal(status.single, true);
assert.equal(status.quickCheckOk, true);
console.log("dedicated database connection tests passed");
