import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildPrompt, extractSummary, failure, fileLists, formatFiles, overrideNotice } from "./compact.ts";
import { readConfig, writeConfig } from "./config.ts";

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
    assert.deepEqual(readConfig(file), { compact: { enabled: false } });

    writeFileSync(file, JSON.stringify({ compact: { enabled: true, model: "not-a-key" } }));
    assert.throws(() => readConfig(file), /compact\.model/);
    writeFileSync(file, JSON.stringify({ compact: { enabled: "yes" } }));
    assert.throws(() => readConfig(file), /compact\.enabled/);
    writeFileSync(file, "{");
    assert.throws(() => readConfig(file));

    const config = { compact: { enabled: true, model: "openai/gpt-5" } };
    writeConfig(file, config);
    assert.deepEqual(readConfig(file), config);
    assert.equal(readFileSync(file, "utf8").endsWith("}\n"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const load = async () => {
  const { default: extension } = await import("./index.ts");
  const handlers: Record<string, unknown> = {}, commands: Record<string, unknown> = {};
  const api = { on: (name: string, handler: unknown) => { handlers[name] = handler; return () => {}; }, registerCommand: (name: string, command: unknown) => { commands[name] = command; } } as unknown as ExtensionAPI;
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
  assert.match(notes.join("\n"), /model openai\/gpt-5 is not registered/);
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

test("/utils rolls back its selected value when saving fails", async (t) => {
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
    const component = Reflect.apply(factory, undefined, [{ requestRender() {} }, { fg: (_color: string, text: string) => text }, {}, () => {}]) as { handleInput(data: string): void; render(width: number): readonly string[] };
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
  const ctx = { ui: { notify: (message: string) => notes.push(message) }, model, modelRegistry: { find: () => undefined, streamSimple: () => ({ result: async () => response }) } };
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
