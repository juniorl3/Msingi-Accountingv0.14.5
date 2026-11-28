// Guards against release-hygiene slips: stale version labels in the launchers, Windows scripts saved with Unix line endings, CI that skips the tests, tests missing from npm test.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string; scripts: Record<string, string> };
const v = pkg.version, esc = v.replace(/\./g, "\\.");

// launchers sit beside the project folder in a release zip (absent in a bare repository checkout)
for (const f of ["../BUILD_WINDOWS.bat", "../RUN_MINGI.bat"]) {
  if (!existsSync(f)) continue;
  const text = readFileSync(f, "latin1");
  assert.match(text, new RegExp(`v${esc}`), `${f} must name v${v}`);
  const old = text.match(/v0\.\d+\.\d+/g)?.filter(x => x !== `v${v}`) ?? [];
  assert.deepEqual(old, [], `${f} still names another version`);
  const lines = text.split("\n").filter((l, i, a) => i < a.length - 1 || l !== "");
  assert.ok(lines.every(l => l.endsWith("\r")), `${f} must keep Windows (CRLF) line endings or cmd.exe can mis-read its labels`);
}
if (existsSync("../BUILD_Msingi_Accounting.command")) assert.doesNotMatch(readFileSync("../BUILD_Msingi_Accounting.command", "utf8"), /Msingi-Accounting-v\d/, "the Mac DMG name must come from package.json");

// CI must run both test suites before building
if (existsSync(".github/workflows")) for (const f of readdirSync(".github/workflows")) {
  const y = readFileSync(`.github/workflows/${f}`, "utf8");
  if (!/tauri build/.test(y)) continue;
  assert.match(y, /npm test/, `${f} must run npm test`); assert.match(y, /npm run test:e2e/, `${f} must run npm run test:e2e`);
}

// every top-level test file is part of npm test; the database-pool tests need the stub loader and so belong to test:e2e
for (const f of readdirSync("tests").filter(x => x.endsWith(".test.ts"))) assert.ok(pkg.scripts.test.includes(`tests/${f}`), `tests/${f} is not run by npm test`);
assert.ok(pkg.scripts["test:e2e"].includes("tests/e2e/pool.test.ts") && pkg.scripts["test:e2e"].includes("tests/e2e/run.test.ts"));
console.log("release tests passed");
