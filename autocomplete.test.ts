import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { PAUSE_MS, registerAutocomplete, RETRY_AFTER_MS } from "./autocomplete.ts";
import { continuation, recentTalk } from "./autocomplete-request.ts";
import { readConfig } from "./config.ts";

const usage = (input: number) => ({ input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } });
type Reply = { text?: string; error?: string; wait?: Promise<void> };

function harness(t: TestContext, options: { existing?: (tui: any, theme: any, keys: any) => any } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const handlers: Record<string, Function> = {}, notes: string[] = [], records: any[] = [], requests: { model: string; text: string; signal: AbortSignal }[] = [];
  const settings: { enabled: boolean; model?: string; levels: object } = { enabled: true, levels: {} };
  const replies: Reply[] = [];
  let factory: any, renders = 0;
  const own = { provider: "a", id: "own" };
  const ctx: any = {
    mode: "tui", model: own,
    ui: { notify: (message: string) => notes.push(message), theme: { fg: (_: string, text: string) => `\x1b[2m${text}\x1b[22m` }, getEditorComponent: () => options.existing, setEditorComponent: (next: any) => { factory = next; } },
    sessionManager: { buildContextEntries: () => [{ type: "message", message: { role: "user", content: "earlier words" } }] },
    modelRegistry: {
      find: (provider: string, id: string) => provider === "a" ? { provider, id } : undefined, hasConfiguredAuth: () => true,
      streamSimple: (model: any, context: any, { signal }: any) => {
        requests.push({ model: model.id, text: context.messages[0].content[0].text, signal });
        const reply = replies.shift() ?? {};
        return { result: async () => { await reply.wait; return { provider: "a", model: model.id, stopReason: signal.aborted ? "aborted" : reply.error ? "error" : "stop", errorMessage: reply.error, content: [{ type: "text", text: reply.text ?? "NONE" }], usage: usage(10) }; } };
      },
    },
  };
  const feature = registerAutocomplete({ on: (name: string, fn: Function) => { handlers[name] = fn; }, appendUsage: (record: unknown) => records.push(record) } as never, () => settings as never);
  const open = () => {
    handlers.session_start!({}, ctx);
    if (!factory) return undefined;
    const editor = factory({ requestRender: () => renders++, terminal: { rows: 40 } }, { borderColor: (text: string) => text, selectList: {} }, getKeybindings());
    editor.focused = true;
    return editor;
  };
  const type = (editor: any, text: string) => { for (const char of text) editor.handleInput(char); };
  const settle = async () => { t.mock.timers.tick(PAUSE_MS); for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const screen = (editor: any, width = 60) => editor.render(width).map((line: string) => stripTerminalSequences(line).trimEnd()).filter((line: string) => !/^─+$/.test(line));
  return { settings, replies, requests, notes, records, handlers, feature, ctx, open, type, settle, screen, renders: () => renders };
}

test("a pause in typing asks once, the suggestion shows after the draft, and tab takes it", async (t) => {
  const h = harness(t), editor = h.open();
  h.replies.push({ text: "fix orchestrator now" });
  h.type(editor, "fix orchest");
  assert.equal(h.requests.length, 0, "nothing is sent while typing");
  await h.settle();
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0]!.text, /User: earlier words[\s\S]*<message-being-typed>fix orchest<\/message-being-typed>$/);
  assert.equal(h.renders() > 0, true);
  assert.deepEqual(h.screen(editor), ["fix orchestrator now"]);
  assert.equal(editor.getText(), "fix orchest", "a suggestion is not part of the message");
  editor.handleInput("\t");
  assert.equal(editor.getText(), "fix orchestrator now");
  await h.settle();
  assert.equal(h.requests.length, 1, "taking a suggestion asks for no other");
});

test("typing along keeps the rest, typing something else drops it and cancels a running request", async (t) => {
  const h = harness(t), editor = h.open();
  h.replies.push({ text: "it is fixed it" });
  h.type(editor, "it is fix");
  await h.settle();
  h.type(editor, "ed");
  assert.deepEqual(h.screen(editor), ["it is fixed it"]);
  await h.settle();
  assert.equal(h.requests.length, 1, "typing what is suggested asks for nothing");
  let release!: () => void;
  h.replies.push({ text: "it is fixedxy later", wait: new Promise<void>((resolve) => { release = resolve; }) });
  h.type(editor, "xy");
  assert.deepEqual(h.screen(editor), ["it is fixedxy"]);
  await h.settle();
  h.type(editor, "z");
  assert.equal(h.requests[1]!.signal.aborted, true);
  release();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(h.screen(editor), ["it is fixedxyz"], "a late reply for an older draft is not shown");
});

test("commands, shell lines, deletions, short drafts and a cursor inside the text ask for nothing", async (t) => {
  const h = harness(t);
  for (const keys of [["/model x"], ["!ls -la"], ["ab"], ["hello", "\x7f"], ["hello", "\x1b[D", "x"]]) {
    const editor = h.open();
    // Only the last key decides: the ones before are followed by others within the pause.
    for (const key of keys) key.startsWith("\x1b") || key === "\x7f" ? editor.handleInput(key) : h.type(editor, key);
    await h.settle();
    assert.equal(h.requests.length, 0, JSON.stringify(keys));
  }
});

test("the model is autocomplete.model, else the easy level's, else the session's", async (t) => {
  const h = harness(t), editor = h.open();
  const ask = async () => { h.type(editor, " word"); await h.settle(); return h.requests.at(-1)!.model; };
  h.type(editor, "go");
  assert.equal(await ask(), "own");
  h.settings.levels = { easy: [{ model: "a/easy" }] };
  assert.equal(await ask(), "easy");
  h.settings.model = "a/chosen";
  assert.equal(await ask(), "chosen");
});

test("an easy-level model out of quota is cooled down, so the next request goes to the next preset's", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-autocomplete-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  const h = harness(t), editor = h.open();
  h.settings.levels = { easy: [{ model: "a/easy", preset: 0 }, { model: "a/spare", preset: 1 }] };
  h.replies.push({ error: "429 quota, reset after 2h" });
  h.type(editor, "hello");
  await h.settle();
  t.mock.timers.tick(RETRY_AFTER_MS);
  h.type(editor, " there");
  await h.settle();
  assert.deepEqual(h.requests.map((request) => request.model), ["easy", "spare"]);
});

test("a failure is told once and pauses requests; usage is recorded once per sent message", async (t) => {
  const h = harness(t), editor = h.open();
  h.replies.push({ error: "quota" }, { text: "NONE" }, { error: "quota" });
  h.type(editor, "hello");
  await h.settle();
  assert.deepEqual(h.notes, ["pi-utils autocomplete: quota"]);
  h.type(editor, " there");
  await h.settle();
  assert.equal(h.requests.length, 1, "paused");
  t.mock.timers.tick(RETRY_AFTER_MS);
  h.type(editor, " you");
  await h.settle();
  assert.equal(h.requests.length, 2);
  h.type(editor, " all");
  await h.settle();
  assert.equal(h.notes.length, 1, "told once");
  assert.equal(h.records.length, 0);
  await h.handlers.input!({});
  assert.deepEqual(h.records.map((record) => [record.kind, record.provider, record.model, record.usage.input, record.usage.cost.total]), [["autocomplete", "a", "own", 30, 1.5]]);
  await h.handlers.session_shutdown!({});
  assert.equal(h.records.length, 1);
});

test("a key typed while the session shuts down starts nothing", async (t) => {
  const h = harness(t), editor = h.open();
  h.type(editor, "hello");
  await h.handlers.session_shutdown!({});
  h.type(editor, " there");
  await h.settle();
  assert.equal(h.requests.length, 0);
  assert.equal(editor.getText(), "hello there");
});

test("the editor it puts in place recalls the session's messages", (t) => {
  const editor = harness(t).open();
  editor.handleInput("\x1b[A");
  assert.equal(editor.getText(), "earlier words");
});

test("off by default: the editor is left alone until it is turned on, and turning it off stops requests", async (t) => {
  const h = harness(t);
  h.settings.enabled = false;
  assert.equal(h.open(), undefined);
  h.settings.enabled = true;
  const editor = h.open();
  h.settings.enabled = false;
  h.type(editor, "hello there");
  await h.settle();
  assert.equal(h.requests.length, 0);
});

test("an editor another extension set is wrapped, and one without Pi's methods is left as it is", async (t) => {
  let made: any;
  const h = harness(t, { existing: (tui, theme, keys) => made = new CustomEditor(tui, theme, keys) });
  assert.equal(h.open(), made);
  t.mock.timers.reset();
  const plain = { render: () => [], handleInput() {}, getText: () => "", setText() {}, invalidate() {} }, { handleInput } = plain;
  const other = harness(t, { existing: () => plain });
  other.open();
  assert.equal(plain.handleInput, handleInput);
});

test("a long suggestion wraps below, and no row is wider than the editor", async (t) => {
  for (const paddingX of [0, 2]) for (const width of [12, 13, 20, 21, 40]) for (const draft of ["sửa lỗi cho", "abc defghi jk", "日本語の文"]) {
    t.mock.timers.reset();
    const h = harness(t), editor = h.open();
    editor.setPaddingX(paddingX);
    const text = " executor đang chạy 日本語 👩‍💻 rồi push luôn nhé";
    h.replies.push({ text: draft + text });
    h.type(editor, draft);
    await h.settle();
    const lines: string[] = editor.render(width);
    for (const line of lines) assert.equal(visibleWidth(line) <= width, true, `${width}/${paddingX}: ${visibleWidth(line)}`);
    const joined = lines.map((line) => stripTerminalSequences(line)).filter((line) => !/^─+$/.test(line)).join("").replace(/\s+/g, "");
    assert.equal(joined, (draft + text).replace(/\s+/g, ""), `${width}/${paddingX}`);
  }
});

test("continuation takes what follows the repeated ending, and nothing from a reply that does not repeat it", () => {
  const long = "please look at the whole orchestrator and then tell me in a few words what the exec";
  for (const [draft, reply, expected] of [
    ["oki sửa cả hai r", "oki sửa cả hai rồi push luôn nhé\n", "ồi push luôn nhé"],
    ["oki sửa cả hai rồi", "Oki sửa cả hai rồi push luôn", " push luôn"],
    ["xem worker có bị ", "xem worker có bị treo không", "treo không"],
    ["change the", "change the theme colors", " theme colors"],
    [long, long.split(" ").slice(-12).join(" ") + "utor does", "utor does"],
    ["first line\nfix the", "fix the bug", " bug"],
    ["fix the ", "fix theme colors", undefined],
    ["push lên main đi.", "NONE", undefined],
    ["no", "NONE", undefined],
    ["push lên main đi.", "push lên main đi, nhớ chạy test", undefined],
    ["push đi", "push đi", undefined],
    ["add a test for the", "two bugs", undefined],
    ["go on", "go on " + "x".repeat(200), undefined],
  ] as const) assert.equal(continuation(draft, reply), expected, `${draft} <- ${reply}`);
});

test("recentTalk keeps the last things said, without tools and thinking", () => {
  const messages = [...Array.from({ length: 8 }, (_, i) => ({ role: "user", content: `old ${i}` })), { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "said" }, { type: "toolCall", id: "1", name: "bash", arguments: {} }] }, { role: "toolResult", content: [{ type: "text", text: "output" }] }];
  assert.equal(recentTalk(messages), ["User: old 3", "User: old 4", "User: old 5", "User: old 6", "User: old 7", "Agent: said"].join("\n\n"));
});

test("readConfig: autocomplete is off by default, takes a model, and a malformed value throws", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-autocomplete-")), file = join(dir, "pi-utils.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (autocomplete: unknown) => { writeFileSync(file, JSON.stringify({ autocomplete })); return readConfig(file).autocomplete; };
  assert.deepEqual(readConfig(file).autocomplete, { enabled: false });
  assert.deepEqual(read({ enabled: true, model: "a/b" }), { enabled: true, model: "a/b" });
  assert.throws(() => read({ enabled: 1 }), /autocomplete\.enabled/);
  assert.throws(() => read({ model: "nope" }), /autocomplete\.model/);
});
