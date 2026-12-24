import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { buildPrompt, extractSummary, failure, fileLists, formatFiles, overrideNotice } from "./compact.ts";
import { readConfig, writeEnabled } from "./config.ts";

const ops = (read: string[], edited: string[] = [], written: string[] = []) => ({ read: new Set(read), edited: new Set(edited), written: new Set(written) });

test("buildPrompt wraps the conversation, adds previous summary only when given, and puts extra instructions before the reminder", () => {
  const plain = buildPrompt("CONV");
  assert.ok(plain.startsWith("<conversation>\nCONV\n</conversation>\n\n"));
  assert.ok(!plain.includes("<previous-summary>"));
  assert.ok(!plain.includes("\nAdditional Instructions:\n"));

  const full = buildPrompt("CONV", "OLD", "focus on tests");
  assert.ok(full.includes("<previous-summary>\nOLD\n</previous-summary>"));
  const extra = full.indexOf("\nAdditional Instructions:\nfocus on tests\n");
  assert.ok(extra > 0 && extra < full.indexOf("REMINDER: Do NOT call any tools"));
});

test("extractSummary keeps the last outer summary outside analysis, else the whole reply", () => {
  assert.equal(extractSummary("<analysis>a</analysis>\n<summary>\nbody\n</summary>"), "body");
  assert.equal(extractSummary("<summary>first</summary> <summary>second</summary>"), "second");
  assert.equal(extractSummary("<analysis>model notes <summary>not the answer</summary></analysis>\n<summary>Use `<details><summary>section</summary><p>body</p></details>` and keep reading.</summary>"), "Use `<details><summary>section</summary><p>body</p></details>` and keep reading.");
  assert.equal(extractSummary("<analysis>incomplete <summary>also incomplete</analysis>\n<summary>real answer</summary>"), "real answer");
  assert.equal(extractSummary("  no tags  "), "no tags");
});

test("fileLists merges the previous compaction and lists a modified file only as modified", () => {
  const lists = fileLists(ops(["a", "b"], ["c"]), { readFiles: ["d", "c"], modifiedFiles: ["b"] });
  assert.deepEqual(lists, { readFiles: ["a", "d"], modifiedFiles: ["b", "c"] });
  assert.equal(formatFiles({ readFiles: [], modifiedFiles: [] }), "");
  assert.equal(formatFiles({ readFiles: ["a"], modifiedFiles: ["b"] }), "\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nb\n</modified-files>");
});

test("overrideNotice stays quiet when ours was saved and names the winner otherwise", () => {
  const saved = { summary: "ours", details: { compactor: "pi-vcc" } };
  assert.equal(overrideNotice(undefined, saved, true), undefined);
  assert.equal(overrideNotice("ours", saved, true), undefined);
  assert.equal(overrideNotice("other", saved, true), "the pi-vcc extension produced the compaction instead");
  assert.equal(overrideNotice("other", { summary: "x", details: {} }, true), "another extension produced the compaction instead");
  assert.equal(overrideNotice("other", { summary: "x", details: {} }, false), "pi's own compaction ran instead");
});

test("failure cancels manual and threshold compactions but lets Pi compact on overflow", () => {
  assert.deepEqual(failure("manual"), { cancel: true });
  assert.deepEqual(failure("threshold"), { cancel: true });
  assert.equal(failure("overflow"), undefined);
});

test("readConfig: missing file is the defaults, a bad model throws, a valid file round-trips", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-test-"));
  try {
    const file = join(dir, "pi-utils.json");
    assert.deepEqual(readConfig(file), { compact: { enabled: false }, codemodeGuide: { enabled: false }, modelFallback: { enabled: true }, idleCompact: { enabled: true, minTokens: 200_000, minCacheTtlSeconds: 1800 }, bashOutput: { enabled: true }, editDiff: { enabled: true }, autocomplete: { enabled: false }, presets: { presets: [] } });

    writeFileSync(file, JSON.stringify({ compact: { enabled: true, model: "not-a-key" } }));
    assert.throws(() => readConfig(file), /compact\.model/);
    writeFileSync(file, JSON.stringify({ compact: { enabled: "yes" } }));
    assert.throws(() => readConfig(file), /compact\.enabled/);
    writeFileSync(file, "{");
    assert.throws(() => readConfig(file), (error: Error) => error.message.includes(file) && /not valid JSON/.test(error.message));
    assert.throws(() => writeEnabled(file, "compact", true), /not valid JSON/);

    // Only compact.enabled changes: the model, a key this version does not know, and the file's mode stay.
    writeFileSync(file, JSON.stringify({ other: { x: 1 }, compact: { enabled: false, model: "openai/gpt-5", note: "n" } }), { mode: 0o640 });
    chmodSync(file, 0o640);
    writeEnabled(file, "compact", true);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { x: 1 }, compact: { enabled: true, model: "openai/gpt-5", note: "n" } });
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(readFileSync(file, "utf8").endsWith("}\n"), true);
    rmSync(file);
    writeEnabled(file, "compact", true);
    assert.deepEqual(readConfig(file), { compact: { enabled: true }, codemodeGuide: { enabled: false }, modelFallback: { enabled: true }, idleCompact: { enabled: true, minTokens: 200_000, minCacheTtlSeconds: 1800 }, bashOutput: { enabled: true }, editDiff: { enabled: true }, autocomplete: { enabled: false }, presets: { presets: [] } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let settings: Record<string, unknown> = {};
const load = async () => {
  const { default: extension } = await import("./index.ts");
  const handlers: Record<string, unknown> = {}, commands: Record<string, unknown> = {};
  const api = { getSettings: () => settings, getAllTools: () => [], registerTool: () => {}, on: (name: string, handler: unknown) => { handlers[name] = handler; return () => {}; }, registerCommand: (name: string, command: unknown) => { commands[name] = command; } } as unknown as ExtensionAPI;
  const invoke = (registration: Record<string, unknown>, name: string, args: unknown[]) => {
    const value = registration[name];
    const handler = value && typeof value === "object" && "handler" in value ? value.handler : value;
    if (typeof handler !== "function") throw new Error("No registered handler");
    return Reflect.apply(handler, undefined, args);
  };
  extension(api);
  return { event: (name: string, ...args: unknown[]) => invoke(handlers, name, args), command: (name: string, args: string, ctx: unknown) => invoke(commands, name, [args, ctx]) };
};

test("a pi-utils.json edited after session_start is used by compaction and /utils", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  const { event, command } = await load();
  const notes: string[] = [];
  const file = join(dir, "pi-utils.json");
  writeFileSync(file, "{ not json");
  const ctx = { mode: "tui", ui: { notify: (message: string) => notes.push(message), custom: async () => {} }, model: undefined, modelRegistry: { find: () => undefined } };
  await event("session_start", {}, ctx);
  assert.equal(notes.length, 1);
  // Fixed by hand while the session runs: compaction sees it, and /utils no longer refuses.
  writeFileSync(file, JSON.stringify({ compact: { enabled: true, model: "openai/gpt-5" } }));
  notes.length = 0;
  const outcome = await event("session_before_compact", { reason: "manual", signal: new AbortController().signal, preparation: {}, branchEntries: [] }, ctx);
  assert.deepEqual(outcome, { cancel: true });
  assert.match(notes.join("\n"), /Model is unknown or unauthenticated: openai\/gpt-5/);
  notes.length = 0;
  await command("utils", "", ctx);
  assert.deepEqual(notes, []);
});

test("/utils refuses to overwrite a malformed config", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, "pi-utils.json");
  writeFileSync(file, "{ not json");
  const { event, command } = await load();
  const notes: string[] = [];
  let customCalled = false;
  const ctx = { mode: "tui", ui: { notify: (message: string) => notes.push(message), custom: async () => { customCalled = true; } }, modelRegistry: { find: () => undefined } };
  await event("session_start", {}, ctx);
  await command("utils", "", ctx)
  assert.equal(customCalled, false);
  assert.equal(readFileSync(file, "utf8"), "{ not json");
  assert.ok(notes.length > 0);
});

// Root ignores mode bits (the sandbox guest runs as root, see pi-durable-shared's sandbox.ts), so the failed save is tested only as a regular user.
test("/utils rolls back its selected value when saving fails", { skip: process.getuid?.() === 0 && "uid 0 ignores the read-only mode this needs; runs as a regular user" }, async (t) => {
  initTheme();
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const file = join(dir, "pi-utils.json");
  writeFileSync(file, JSON.stringify({ compact: { enabled: false } }));
  t.after(() => { chmodSync(dir, 0o700); if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  const { command } = await load();
  const notes: string[] = [];
  let rendered = "";
  const ctx = { mode: "tui", ui: { notify: (message: string) => notes.push(message), custom: async (factory: unknown) => {
    if (typeof factory !== "function") throw new Error("Expected custom component factory");
    const component = Reflect.apply(factory, undefined, [{ requestRender() {} }, { fg: (_color: string, text: string) => text }, getKeybindings(), () => {}]) as { handleInput(data: string): void; render(width: number): readonly string[] };
    chmodSync(dir, 0o500);
    try { component.handleInput(" "); rendered = component.render(80).join("\n").replace(/\u001b\[[0-9;]*m/gu, ""); }
    finally { chmodSync(dir, 0o700); }
  } }, modelRegistry: { find: () => undefined } };
  await command("utils", "", ctx);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { compact: { enabled: false } });
  assert.match(rendered, /compact\s+off/);
  assert.ok(notes.some((message) => message.includes("EACCES") || message.includes("permission")));
});

test("compaction handlers save successes, cancel failures, and fall back on overflow", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify({ compact: { enabled: true } }));
  const { event } = await load();
  const notes: string[] = [];
  const model = { id: "fixture", provider: "fixture", reasoning: false };
  let response = fauxAssistantMessage("<summary>safe summary</summary>");
  const ctx = { ui: { notify: (message: string) => notes.push(message) }, model, sessionManager: { getEntries: () => [] }, modelRegistry: { find: () => undefined, streamSimple: () => ({ result: async () => response }) } };
  await event("session_start", {}, ctx);
  const compactionEvent = (reason: "manual" | "threshold" | "overflow") => ({ reason, signal: new AbortController().signal, preparation: { messagesToSummarize: [], turnPrefixMessages: [], firstKeptEntryId: "entry-1", tokensBefore: 100, fileOps: ops(["read.ts"], ["edit.ts"], ["new.ts"]) }, branchEntries: [{ type: "compaction", details: { readFiles: ["previous.ts"], modifiedFiles: ["edit.ts"] } }] });
  const saved = await event("session_before_compact", compactionEvent("manual"), ctx);
  assert.deepEqual(saved, { compaction: { summary: "safe summary\n\n<read-files>\nprevious.ts\nread.ts\n</read-files>\n\n<modified-files>\nedit.ts\nnew.ts\n</modified-files>", firstKeptEntryId: "entry-1", tokensBefore: 100, usage: response.usage, details: { readFiles: ["previous.ts", "read.ts"], modifiedFiles: ["edit.ts", "new.ts"] } } });
  await event("session_compact", { compactionEntry: { summary: "other", details: { compactor: "fixture" } }, fromExtension: true }, ctx);
  assert.match(notes.at(-1)!, /fixture extension produced/);

  const failed = [
    fauxAssistantMessage("error", { stopReason: "error", errorMessage: "fixture error" }),
    fauxAssistantMessage("too long", { stopReason: "length" }),
    fauxAssistantMessage([fauxToolCall("read", { path: "fixture" })]),
    fauxAssistantMessage("<summary>\n</summary>"),
  ];
  for (const result of failed) {
    response = result;
    const noteCount = notes.length;
    const outcome = await event("session_before_compact", compactionEvent("manual"), ctx);
    assert.deepEqual(outcome, { cancel: true });
    assert.ok(notes.length > noteCount);
  }
  response = fauxAssistantMessage("safe summary");
  assert.ok(await event("session_before_compact", compactionEvent("manual"), ctx));
  await event("session_compact_failed", {}, ctx);
  const noteCount = notes.length;
  await event("session_compact", { compactionEntry: { summary: "other", details: {} }, fromExtension: true }, ctx);
  assert.equal(notes.length, noteCount);

  response = fauxAssistantMessage("fixture error", { stopReason: "error", errorMessage: "overflow error" });
  const overflowNoteCount = notes.length;
  assert.equal(await event("session_before_compact", compactionEvent("overflow"), ctx), undefined);
  assert.ok(notes.length > overflowNoteCount);
  assert.match(notes.at(-1)!, /Pi's own compaction runs instead/);
  await event("session_compact_failed", {}, ctx);
});

test("a summary whose compaction ended without session_compact does not make a later compaction look overridden", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify({ compact: { enabled: true } }));
  const { event } = await load();
  const notes: string[] = [];
  const response = fauxAssistantMessage("<summary>ours</summary>");
  const ctx = { ui: { notify: (message: string) => notes.push(message) }, model: { id: "fixture", provider: "fixture", reasoning: false }, modelRegistry: { find: () => undefined, streamSimple: () => ({ result: async () => response }) } };
  const compaction = () => ({ reason: "manual", signal: new AbortController().signal, preparation: { messagesToSummarize: [], turnPrefixMessages: [], firstKeptEntryId: "e", tokensBefore: 1, fileOps: ops([]) }, branchEntries: [] });
  assert.ok(await event("session_before_compact", compaction(), ctx));
  // Pi saved nothing it could find, so neither session_compact nor session_compact_failed came; then compact is turned off.
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify({ compact: { enabled: false } }));
  assert.equal(await event("session_before_compact", compaction(), ctx), undefined);
  await event("session_compact", { compactionEntry: { summary: "pi's own", details: {} }, fromExtension: false }, ctx);
  assert.deepEqual(notes, []);
});

test("a compaction aborted by the user cancels quietly, whatever the model call threw", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify({ compact: { enabled: true } }));
  const { event } = await load();
  const notes: string[] = [];
  const controller = new AbortController();
  const model = { id: "m", provider: "p" };
  const ctx = { ui: { notify: (message: string) => notes.push(message) }, model, modelRegistry: { find: () => undefined, streamSimple: () => ({ result: async () => { controller.abort(); throw new Error("The operation was aborted"); } }) } };
  const outcome = await event("session_before_compact", { reason: "manual", signal: controller.signal, preparation: { messagesToSummarize: [], turnPrefixMessages: [], fileOps: { read: new Set(), edited: new Set(), written: new Set() } }, branchEntries: [] }, ctx);
  assert.deepEqual(outcome, { cancel: true });
  assert.deepEqual(notes, []);
});

const withAgentDir = (t: { after(fn: () => void): void }, config: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-fixes-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify(config));
  return dir;
};

test("a config behind a symlink is read with its BOM and written through the link", async (t) => {
  const { lstatSync, symlinkSync } = await import("node:fs");
  const dir = withAgentDir(t, {});
  const realCfg = join(dir, "real.json");
  const linkCfg = join(dir, "link.json");
  writeFileSync(realCfg, `\uFEFF${JSON.stringify({ compact: { enabled: true } })}`);
  symlinkSync(realCfg, linkCfg);
  assert.deepEqual(readConfig(linkCfg), { compact: { enabled: true }, codemodeGuide: { enabled: false }, modelFallback: { enabled: true }, idleCompact: { enabled: true, minTokens: 200_000, minCacheTtlSeconds: 1800 }, bashOutput: { enabled: true }, editDiff: { enabled: true }, autocomplete: { enabled: false }, presets: { presets: [] } });
  writeEnabled(linkCfg, "compact", false);
  assert.equal(lstatSync(linkCfg).isSymbolicLink(), true);
  assert.equal(readConfig(realCfg).compact.enabled, false);
});

test("an unclosed <summary> keeps what was written", () => {
  assert.equal(extractSummary("<analysis>notes</analysis>\n<summary>partial summary"), "partial summary");
});

test("a split turn's prefix is framed in its own tag", () => {
  assert.ok(buildPrompt("CONV", undefined, undefined, "PREFIX").includes("<turn-prefix>\nPREFIX\n</turn-prefix>"));
});

/** A compaction run against a model that answers from `answers` in order; `usages` collects what is recorded as discarded. */
async function compactWith(t: { after(fn: () => void): void }, answers: unknown[]) {
  withAgentDir(t, { compact: { enabled: true } });
  const usages: unknown[] = [], notes: string[] = [], prompts: string[] = [];
  const { default: utils } = await import("./index.ts");
  const handlers: Record<string, Function> = {};
  utils({ on: (name: string, fn: Function) => { handlers[name] = fn; }, registerCommand: () => {}, registerTool: () => {}, getAllTools: () => [], getSettings: () => settings, appendUsage: (u: unknown) => { usages.push(u); } } as never);
  const ctx: any = {
    ui: { notify: (msg: string) => notes.push(msg) },
    model: { id: "m", provider: "p", reasoning: false },
    modelRegistry: { find: () => undefined, streamSimple: (_m: unknown, req: any) => ({ result: async () => { prompts.push(req.messages[0].content[0].text); return answers.shift(); } }) },
  };
  await handlers.session_start({}, ctx);
  const preparation = {
    isSplitTurn: true,
    messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "main msg" }], timestamp: 1 }],
    turnPrefixMessages: [{ role: "user", content: [{ type: "text", text: "split prefix" }], timestamp: 2 }],
    firstKeptEntryId: "e1", tokensBefore: 100, fileOps: ops([]),
  };
  const run = () => handlers.session_before_compact({ reason: "manual", signal: new AbortController().signal, preparation, branchEntries: [] }, ctx);
  return { run, usages, notes, prompts };
}

test("a split turn's prefix reaches the model", async (t) => {
  settings = {};
  const { run, prompts } = await compactWith(t, [fauxAssistantMessage("<summary>ok</summary>")]);
  await run();
  assert.ok(prompts[0].includes("<turn-prefix>"));
});

test("a transient error is retried per Pi's retry settings and its usage is recorded once", async (t) => {
  settings = { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } };
  const { run, usages } = await compactWith(t, [
    { ...fauxAssistantMessage("retry me", { stopReason: "error", errorMessage: "429 rate limit" }), usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    fauxAssistantMessage("<summary>recovered</summary>"),
  ]);
  const result = await run();
  assert.equal(result.compaction.summary, "recovered");
  assert.equal(usages.length, 1);
});

test("with retry disabled a transient error fails the compaction at once", async (t) => {
  settings = { retry: { enabled: false } };
  const { run, usages, prompts } = await compactWith(t, [
    { ...fauxAssistantMessage("no", { stopReason: "error", errorMessage: "429 rate limit" }), usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    fauxAssistantMessage("<summary>never asked</summary>"),
  ]);
  assert.deepEqual(await run(), { cancel: true });
  assert.equal(prompts.length, 1);
  assert.equal(usages.length, 1);
});

test("a provider-side abort cancels with a notice and records its usage", async (t) => {
  settings = {};
  const { run, usages, notes } = await compactWith(t, [{ ...fauxAssistantMessage("aborted by upstream", { stopReason: "aborted" }), usage: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }]);
  assert.deepEqual(await run(), { cancel: true });
  assert.ok(notes.some((n) => /aborted/i.test(n)));
  assert.equal(usages.length, 1);
});
