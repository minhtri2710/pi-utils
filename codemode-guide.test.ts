import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CODEMODE_GUIDELINES, addCodemodeGuidelines, codemodeGuideSection, registerWorkerCodemodeGuide } from "./codemode-guide.ts";
import { readConfig } from "./config.ts";

test("readConfig: codemodeGuide loads alone, defaults off beside compact, and a malformed value throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-guide-"));
  try {
    const file = join(dir, "pi-utils.json");
    writeFileSync(file, JSON.stringify({ codemodeGuide: { enabled: true } }));
    assert.deepEqual(readConfig(file), { compact: { enabled: false }, codemodeGuide: { enabled: true }, modelFallback: { enabled: true }, idleCompact: { enabled: true, minTokens: 200_000, minCacheTtlSeconds: 1800 }, bashOutput: { enabled: true }, editDiff: { enabled: true }, autocomplete: { enabled: false }, presets: { presets: [] } });
    writeFileSync(file, JSON.stringify({ compact: { enabled: true } }));
    assert.equal(readConfig(file).codemodeGuide.enabled, false);
    writeFileSync(file, JSON.stringify({ codemodeGuide: { enabled: "yes" } }));
    assert.throws(() => readConfig(file), /codemodeGuide\.enabled/);
    writeFileSync(file, JSON.stringify({ codemodeGuide: true }));
    assert.throws(() => readConfig(file), /codemodeGuide .* must be an object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first rule gives the flat MCP name and how Pi 1.11.0 maps a server name to a tools identifier", () => {
  const [mcp] = CODEMODE_GUIDELINES;
  assert.match(mcp!, /tools\.mcp__<server>__<tool>/);
  assert.match(mcp!, /not valid in a JavaScript identifier replaced by _/);
  assert.match(mcp!, /mcp__dev-radius__search is tools\.mcp__dev_radius__search/);
});

test("a rule names the sandbox's missing setTimeout and the safe ways to pass multiline text", () => {
  const rule = CODEMODE_GUIDELINES.find((item) => item.includes("setTimeout"));
  assert.ok(rule, "a rule on setTimeout");
  assert.match(rule, /sleep through bash/);
  assert.match(rule, /tools\.write/);
  assert.match(rule, /<<'EOF'/);
});

test("addCodemodeGuidelines adds the rules to codemode only and is idempotent", () => {
  const guidelines: Record<string, string[]> = { bash: ["keep"] };
  addCodemodeGuidelines(guidelines);
  addCodemodeGuidelines(guidelines);
  assert.deepEqual(guidelines.codemode, CODEMODE_GUIDELINES);
  assert.deepEqual(guidelines.bash, ["keep"]);
  assert.deepEqual(Object.keys(guidelines).sort(), ["bash", "codemode"]);

  const existing: Record<string, string[]> = { codemode: ["mine"] };
  addCodemodeGuidelines(existing);
  assert.deepEqual(existing.codemode, ["mine", ...CODEMODE_GUIDELINES]);
});

test("codemodeGuideSection renders every rule only when enabled and the request offers codemode", () => {
  const withCodemode = { agent: { tools: [{ name: "read" }, { name: "codemode" }] } };
  const withoutCodemode = { agent: { tools: [{ name: "read" }] } };
  const on = codemodeGuideSection(() => true);
  assert.equal(on.render(withCodemode), CODEMODE_GUIDELINES.map((r) => `- ${r}`).join("\n"));
  assert.equal(on.render(withoutCodemode), undefined);
  assert.equal(codemodeGuideSection(() => false).render(withCodemode), undefined);
});

test("registerWorkerCodemodeGuide adds a worker extension to the shared registry, keeps other entries, and its unregister removes only its own entry", () => {
  const key = Symbol.for("pi-durable-shared.worker-extensions");
  const g = globalThis as Record<symbol, unknown>;
  const saved = g[key];
  try {
    delete g[key];
    const unregister = registerWorkerCodemodeGuide(() => true);
    const created = g[key] as Map<string, { name: string }>;
    assert.ok(created instanceof Map);
    const names = [...created.keys()];
    assert.equal(names.length, 1);
    assert.ok(names[0]!.startsWith("workers.ext."));
    assert.equal(created.get(names[0]!)!.name, names[0]);

    const other = { name: "workers.ext.other" };
    created.set(other.name, other);
    const unregisterAgain = registerWorkerCodemodeGuide(() => true);
    assert.equal(g[key], created);
    assert.equal(created.get(other.name), other);
    assert.equal(created.size, 2);

    // The first call's entry was replaced by the second's: its unregister leaves the replacement.
    unregister();
    assert.equal(created.size, 2);
    unregisterAgain();
    assert.deepEqual([...created.keys()], [other.name]);
  } finally {
    if (saved === undefined) delete g[key]; else g[key] = saved;
  }
});
