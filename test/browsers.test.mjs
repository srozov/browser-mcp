import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { devToolsPort } from "../src/browsers.mjs";

const tmp = mkdtempSync(join(tmpdir(), "browser-mcp-browsers-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("the debugging port is waited for until Chrome writes it, a half-written file included", async () => {
  const file = join(tmp, "DevToolsActivePort");
  setTimeout(() => writeFileSync(file, ""), 100);   // created, not written yet
  setTimeout(() => writeFileSync(file, "40123\n/devtools/browser/x\n"), 300);
  const started = Date.now();
  assert.equal(await devToolsPort(tmp), "40123");
  assert.ok(Date.now() - started >= 300);
});

test("no debugging port within the limit fails, naming the file", async () => {
  const dir = mkdtempSync(join(tmp, "none-"));
  await assert.rejects(devToolsPort(dir, 200), /Chrome wrote no debugging port to .*DevToolsActivePort within 0.2 s/);
});
