import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { clearModelCooldowns, demoteModel, modelCooldowns } from "@minhtri2710/pi-durable-shared/cooldowns";
import { modelLoad, readLevels, resetModelLoad, resolveLevel } from "@minhtri2710/pi-durable-shared/levels";
import { workerExtensions } from "@minhtri2710/pi-durable-shared/worker-extensions";
import { FEATURES, readConfig } from "./config.ts";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import utils from "./index.ts";

test("after a reload the worker extensions are withdrawn unless a next instance registered its own", (t) => {
  const ours = () => workerExtensions().filter((item) => item.name.startsWith("workers.ext.pi-utils-"));
  const load = () => {
    const handlers: Record<string, Function> = {};
    utils({ on: (name: string, fn: Function) => { handlers[name] = fn; }, registerCommand: () => {}, registerTool: () => {} } as never);
    return (reason: string) => handlers.session_shutdown!({ type: "session_shutdown", reason });
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shutdownOld = load();
  shutdownOld("reload");
  const shutdownNext = load();
  const replacements = ours();
  assert.equal(replacements.length, 2);
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.deepEqual(ours(), replacements, "the old instance's timer leaves the replacements");
  shutdownNext("reload");
  assert.equal(ours().length, 2, "the extensions stay through the grace");
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.deepEqual(ours(), [], "no instance followed the reload: the extensions are withdrawn");
});

/** pi-utils loaded over an agent directory of its own, with its commands, notes, prompt section and /utils screen. */
function loaded(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-presets-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const handlers: Record<string, Function[]> = {}, commands: Record<string, any> = {}, notes: string[] = [];
  utils({ on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); }, registerCommand: (name: string, command: unknown) => { commands[name] = command; }, registerTool: () => {} } as never);
  t.after(async () => {
    for (const fn of handlers.session_shutdown ?? []) await fn({ type: "session_shutdown", reason: "quit" });
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "pi-utils.json");
  let view: { focused: boolean; handleInput(data: string): void; render(width: number): string[] } | undefined;
  const registry = {
    find: (provider: string, id: string) => provider === "a" || provider === "c" ? { provider, id } : undefined, hasConfiguredAuth: () => true,
    getAvailable: () => [{ provider: "a", id: "big" }, { provider: "a", id: "small" }, { provider: "c", id: "opus" }],
  };
  const ctx = {
    mode: "tui",
    ui: { notify: (message: string) => notes.push(message), custom: async (factory: Function) => { view = factory({ requestRender: () => {} }, { fg: (_color: string, text: string) => text }, getKeybindings(), () => {}); } },
    modelRegistry: registry,
  };
  const run = (args: string) => commands.utils.handler(args, ctx) as Promise<void>;
  const section = async () => {
    const event = { systemPromptOptions: { sections: {} as Record<string, string>, toolGuidelines: {} } };
    for (const fn of handlers.before_agent_start ?? []) await fn(event, ctx);
    return event.systemPromptOptions.sections.model_levels;
  };
  const onDisk = () => JSON.parse(readFileSync(file, "utf8"));
  const write = (value: unknown) => writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  const open = async () => { initTheme(); await run(""); view!.focused = true; return view!; };
  return { dir, file, notes, run, section, onDisk, write, open, registry: registry as never };
}

const preset = (name: string, levels: object) => ({ name, levels });
const TWO = { presets: [preset("gpt", { easy: [{ model: "a/small" }], hard: [{ model: "a/big" }] }), preset("claude", { hard: [{ model: "c/opus", thinking: "high" }] })], activePreset: "gpt" };

test("commands create, list, switch, edit and remove presets, keeping keys they do not know", async (t) => {
  const h = loaded(t);
  await h.run("presets");
  assert.match(h.notes.at(-1)!, /No presets yet: \/utils preset add <name>/);
  await h.run("level hard add a/big");
  assert.match(h.notes.at(-1)!, /No preset yet/);
  assert.equal(await h.section(), undefined, "no presets, no section");

  h.write({ compact: { enabled: true, note: "kept" }, mine: 1 });
  await h.run("preset add gpt");
  assert.equal(h.notes.at(-1), "pi-utils: added preset gpt; gpt is active");
  await h.run("preset add claude");
  await h.run("level hard add a/big high");
  assert.equal(h.notes.at(-1), "pi-utils: gpt hard: a/big (high)");
  await h.run("level claude hard add c/opus");
  assert.deepEqual(h.onDisk(), { compact: { enabled: true, note: "kept" }, mine: 1, presets: [preset("gpt", { hard: [{ model: "a/big", thinking: "high" }] }), preset("claude", { hard: [{ model: "c/opus" }] })], activePreset: "gpt" });
  assert.match((await h.section())!, /^- hard: a\/big \(high\)\n.*borrows/m);
  await h.run("preset use claude");
  assert.equal(h.notes.at(-1), "pi-utils: claude is the active preset");
  assert.match((await h.section())!, /^- hard: c\/opus\n.*borrows/m);
  demoteModel("a/big", "429 reset after 2h");
  await h.run("presets");
  assert.match(h.notes.at(-1)!, /  gpt\n    easy: not set\n    medium: not set\n    hard: a\/big \(high\)\n\* claude \(active\)\n[\s\S]*\nCooling down, skipped until:\n  \d{4}-\d\d-\d\d \d\d:\d\d a\/big\n/);

  const before = h.onDisk();
  for (const bad of ["preset add gpt", "preset use none", "preset remove none", "level none hard add a/big", "level hard add b/unknown", "level hard add a/x huge", "level extreme add a/x", "level hard remove a/none", "level hard", "preset add", "levels"]) {
    const count = h.notes.length;
    await h.run(bad);
    assert.equal(h.notes.length, count + 1, bad);
    assert.deepEqual(h.onDisk(), before, bad);
  }
  await h.run("cooldowns clear a/other");
  assert.match(h.notes.at(-1)!, /a\/other is not cooling down/);
  demoteModel("c/opus");
  await h.run("cooldowns clear a/big");
  assert.deepEqual([...modelCooldowns().keys()], ["c/opus"]);
  await h.run("cooldowns clear");
  assert.equal(modelCooldowns().size, 0);

  await h.run("preset remove claude");
  assert.equal(h.notes.at(-1), "pi-utils: removed preset claude; gpt is active", "removing the active preset moves to the next, wrapping round");
  await h.run("level gpt hard clear");
  assert.deepEqual(h.onDisk().presets, [{ name: "gpt" }]);
  await h.run("preset remove gpt");
  assert.equal(h.notes.at(-1), "pi-utils: removed preset gpt; no preset is left");
  assert.deepEqual(h.onDisk(), { compact: { enabled: true, note: "kept" }, mine: 1 });

  h.write({ presets: [{ name: "gpt", note: "kept", levels: { hard: [{ model: "a/big", thinking: "xhigh", max: 2 }] } }], activePreset: "gpt" });
  await h.run("level gpt hard add a/big high");
  assert.deepEqual(h.onDisk().presets, [{ name: "gpt", note: "kept", levels: { hard: [{ model: "a/big", thinking: "high", max: 2 }] } }], "re-adding keeps max, and a preset's unknown keys stay");
});

test("a bad presets config is named by file and field and never overwritten", async (t) => {
  const h = loaded(t);
  for (const [value, message] of [
    [{ presets: [{ name: "a" }, { name: "a" }], activePreset: "a" }, /presets\[1\]\.name in .*pi-utils\.json repeats "a"/],
    [{ presets: [{ name: "" }], activePreset: "" }, /presets\[0\]\.name in .*pi-utils\.json must be a non-empty name/],
    [{ presets: [{ name: "a" }], activePreset: "b" }, /activePreset in .*pi-utils\.json must be the name of one of its presets/],
    [{ presets: [{ name: "a", levels: { hard: "a/x" } }], activePreset: "a" }, /presets\[0\]\.levels\.hard in .*pi-utils\.json must be an array/],
  ] as const) {
    h.write(value);
    assert.throws(() => readConfig(h.file), message);
    for (const command of ["preset add b", "preset use a", "level a hard add a/big"]) {
      await h.run(command);
      assert.match(h.notes.at(-1)!, /fix .* first/);
      assert.match(h.notes.at(-1)!, message);
    }
    assert.deepEqual(h.onDisk(), value);
  }
});

test("readLevels() is the loaded presets, active first, follows a write by another process without a reload, and is empty after shutdown", async (t) => {
  const h = loaded(t);
  h.write(TWO);
  assert.deepEqual(readLevels().hard, [{ model: "a/big", preset: 0 }, { model: "c/opus", thinking: "high", preset: 1 }]);
  assert.equal(resolveLevel(h.registry, "hard", readLevels(), { reserve: false })?.spec, "a/big");
  execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", h.file, JSON.stringify({ ...TWO, activePreset: "claude" })]);
  assert.equal(resolveLevel(h.registry, "hard", readLevels(), { reserve: false })?.spec, "c/opus");
  resetModelLoad();
});

test("the /utils preset screen creates, switches, edits, reorders, renames, removes and clears cooldowns by keys", async (t) => {
  const h = loaded(t);
  h.write({ compact: { enabled: true, note: "kept" } });
  const view = await h.open();
  const keys = (...data: string[]) => { for (const item of data) view.handleInput(item); };
  const text = (width = 80) => stripTerminalSequences(view.render(width).join("\n")).replaceAll(CURSOR_MARKER, "");
  const [down, enter, escape, shiftUp, backspace] = ["\x1b[B", "\r", "\x1b", "\x1b[1;2A", "\x7f"];
  const names = () => h.onDisk().presets?.map((item: { name: string }) => item.name);

  keys(...FEATURES.map(() => down));
  assert.match(text(), /task presets\s+not set/);
  keys(enter);
  assert.match(text(), /No presets yet: press a to add one/);
  keys("a");
  assert.ok(view.render(80).join("\n").includes(CURSOR_MARKER), "focus reaches the name line through the list's submenu");
  keys(..."gpt", enter, "a", ..."gpt", enter);
  assert.match(h.notes.at(-1)!, /A preset named gpt already exists/);
  assert.match(text(), /New preset/, "a refused name stays to be corrected");
  keys(..."2", enter);
  assert.deepEqual([names(), h.onDisk().activePreset], [["gpt", "gpt2"], "gpt"], "the first preset is the active one");

  keys("r", backspace, backspace, backspace, backspace, ..."claude", enter);
  keys(" ");
  assert.deepEqual([names(), h.onDisk().activePreset], [["gpt", "claude"], "claude"]);
  assert.match(text(), /● claude/);
  keys(shiftUp);
  assert.deepEqual(names(), ["claude", "gpt"]);

  keys(enter);
  assert.match(text(), /Preset claude: models by difficulty/);
  keys(enter, "a");
  assert.ok(view.render(80).join("\n").includes(CURSOR_MARKER), "focus reaches the picker's search line");
  keys(..."opus", enter, "a", ..."small", enter, shiftUp, "t", "t", "t");
  assert.match(text(), /claude · easy: models in order of preference/);
  assert.deepEqual(h.onDisk().presets[0], preset("claude", { easy: [{ model: "a/small", thinking: "low" }, { model: "c/opus" }] }));
  keys("d", "d");
  assert.deepEqual(h.onDisk().presets[0], { name: "claude" });
  keys("a", ..."opus", enter, escape);
  assert.match(text(), /easy: c\/opus/);
  keys(escape);
  assert.match(text(), /● claude\s+easy 1/);

  demoteModel("c/opus", "reset after 2h");
  assert.match(text(), /Cooling down, skipped until:\s+\d{4}-\d\d-\d\d \d\d:\d\d c\/opus[\s\S]*c clear cooldowns/);
  for (const width of [24, 40, 80]) {
    for (const line of view.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    for (const key of ["enter levels", "space use", "a add", "r rename", "d/delete remove", "shift+up/shift+down", "c clear cooldowns", "ctrl+c back"]) assert.match(text(width).replace(/\s+/g, " "), new RegExp(key.replaceAll("+", "\\+")), `${width}: ${key}`);
  }
  keys("c");
  assert.equal(modelCooldowns().size, 0);
  keys("d");
  assert.deepEqual([names(), h.onDisk().activePreset], [["gpt"], "gpt"]);

  h.write("{bad");
  keys("d", "a", "x", enter);
  assert.equal(readFileSync(h.file, "utf8"), "{bad", "a malformed file is never overwritten");
  assert.match(h.notes.at(-1)!, /fix .* first/);
  h.write({ compact: { enabled: true, note: "kept" }, ...TWO });
  keys(escape, escape);
  assert.match(text(), /task presets\s+gpt \+1/, "the row names the active preset");
  clearModelCooldowns();
});

test("the session's own run counts as load on its model while it runs, follows a model change, and ends with the run or a shutdown", async (t) => {
  resetModelLoad();
  t.after(resetModelLoad);
  const handlers: Record<string, Function[]> = {};
  utils({ on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); }, registerCommand: () => {}, registerTool: () => {}, getAllTools: () => [], getSettings: () => ({}) } as never);
  const fire = async (name: string, ctx: object) => { for (const fn of handlers[name] ?? []) await fn({ type: name, reason: "quit" }, ctx); };
  const ctx = { cwd: process.cwd(), model: { provider: "p", id: "astra" }, sessionManager: { getSessionId: () => "main-1" }, ui: { notify() {} } } as any;
  const load = () => Object.fromEntries(modelLoad());
  await fire("turn_start", ctx);
  assert.deepEqual(load(), {}, "nothing before a run starts");
  await fire("agent_start", ctx);
  assert.deepEqual(load(), { "p/astra": 1 });
  ctx.model = { provider: "p", id: "opus" };
  await fire("model_select", ctx);
  assert.deepEqual(load(), { "p/opus": 1 }, "the run moves with the model, counted once");
  await fire("agent_settled", ctx);
  assert.deepEqual(load(), {});
  await fire("agent_start", ctx);
  await fire("session_shutdown", ctx);
  assert.deepEqual(load(), {}, "a shutdown mid-run clears it");
  await fire("model_select", ctx);
  assert.deepEqual(load(), {}, "a model change outside a run is no load");
  // Shutdown without ctx still clears lastMainKey unconditionally.
  await fire("agent_start", ctx);
  assert.deepEqual(load(), { "p/opus": 1 });
  for (const fn of handlers.session_shutdown ?? []) await fn({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(load(), {}, "a shutdown without ctx clears lastMainKey");
  // Session switch via session_start clears the previous session's load unconditionally.
  await fire("agent_start", ctx);
  assert.deepEqual(load(), { "p/opus": 1 });
  const nextCtx = { ...ctx, sessionManager: { getSessionId: () => "main-2" }, modelRegistry: { find: () => undefined }, ui: { notify() {} } };
  await fire("session_start", nextCtx);
  assert.deepEqual(load(), {}, "session_start clears the previous session's load");
});

test("LevelEditor scrolls long model lists to stay within its viewport", async () => {
  initTheme();
  const { LevelEditor } = await import("./level-editor.ts");
  const entries = Array.from({ length: 20 }, (_, i) => ({ model: `a/m${String(i).padStart(2, "0")}` }));
  const models = entries.map((e) => e.model);
  const editor = new LevelEditor("hard", entries, models, () => undefined, () => {}, 5);
  const lines = () => stripTerminalSequences(editor.render(80).join("\n"));
  const visible = () => lines().match(/a\/m\d\d/g) ?? [];
  assert.deepEqual(visible(), ["a/m00", "a/m01", "a/m02", "a/m03", "a/m04"]);
  assert.match(lines(), /\(1\/20\)/);
  const down = "\x1b[B", up = "\x1b[A";
  for (let i = 0; i < 7; i++) editor.handleInput(down);
  assert.deepEqual(visible(), ["a/m03", "a/m04", "a/m05", "a/m06", "a/m07"]);
  assert.match(lines(), /\(8\/20\)/);
  // Wrap upward from index 0 to the end of the list.
  for (let i = 0; i < 8; i++) editor.handleInput(up);
  assert.deepEqual(visible(), ["a/m15", "a/m16", "a/m17", "a/m18", "a/m19"]);
  assert.match(lines(), /\(20\/20\)/);
  // Wrap downward back to the top.
  editor.handleInput(down);
  assert.deepEqual(visible(), ["a/m00", "a/m01", "a/m02", "a/m03", "a/m04"]);
  assert.match(lines(), /\(1\/20\)/);
});

test("LevelChooser and LevelEditor honor injected keybindings instead of global getKeybindings()", async () => {
  initTheme();
  const { LevelChooser, LevelEditor } = await import("./level-editor.ts");
  const customKb = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.cancel": "ctrl+q", "tui.select.down": "j", "tui.select.confirm": "enter" });
  let closedWith: string | undefined;
  let editorClosed = false;
  const chooser = new LevelChooser(
    () => "Levels",
    () => ({ easy: [{ model: "a/1" }, { model: "a/2" }] }),
    (level, close) => new LevelEditor(level, [{ model: "a/1" }, { model: "a/2" }], ["a/1", "a/2"], () => undefined, () => { editorClosed = true; close(); }, 10, customKb),
    (value) => { closedWith = value; },
    customKb,
  );
  assert.match(stripTerminalSequences(chooser.render(80).join("\n")), /ctrl\+q back/);
  chooser.handleInput("\r");
  assert.match(stripTerminalSequences(chooser.render(80).join("\n")), /ctrl\+q back/);
  // Standard escape should NOT close when cancel is remapped to ctrl+q.
  chooser.handleInput("\x1b");
  assert.equal(editorClosed, false);
  // ctrl+q closes the editor, then closes the chooser.
  chooser.handleInput("\x11");
  assert.equal(editorClosed, true);
  assert.equal(closedWith, undefined);
  chooser.handleInput("\x11");
  assert.equal(closedWith, "easy 2");
});

test("reload caches pi-utils.json by (mtimeMs, size, ino), handles ENOENT cleanly, and picks up edits immediately", async (t) => {
  const { mkdtempSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-cache-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const realParse = JSON.parse;
  let parses = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { parses++; return realParse(...args); }) as typeof JSON.parse;
  t.after(() => {
    JSON.parse = realParse;
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const handlers: Record<string, Function[]> = {}, commands: Record<string, any> = {};
  utils({ on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); }, registerCommand: (name: string, command: unknown) => { commands[name] = command; }, registerTool: () => {} } as never);
  const notes: string[] = [];
  const ctx = { mode: "tui", ui: { notify: (message: string) => notes.push(message) }, modelRegistry: { find: () => undefined } };
  const section = async () => {
    const event = { systemPromptOptions: { sections: {} as Record<string, string>, toolGuidelines: {} } };
    for (const fn of handlers.before_agent_start ?? []) await fn(event, ctx);
    return event.systemPromptOptions.sections.model_levels;
  };
  const file = join(dir, "pi-utils.json");

  // Missing file (ENOENT): returns undefined and never parses JSON.
  assert.equal(await section(), undefined);
  assert.equal(await section(), undefined);
  assert.equal(parses, 0);

  // Create file: parses once, then hits cache on repeated hot hook calls.
  writeFileSync(file, JSON.stringify({ presets: [{ name: "p", levels: { easy: [{ model: "a/small" }] } }], activePreset: "p" }));
  assert.match((await section())!, /easy: a\/small/);
  assert.equal(parses, 1);
  for (let i = 0; i < 5; i++) assert.match((await section())!, /easy: a\/small/);
  assert.equal(parses, 1, "unchanged file is not re-parsed on repeated hooks");

  // Edit file: picks up changes immediately on next hook call (single parse).
  writeFileSync(file, JSON.stringify({ presets: [{ name: "p", levels: { hard: [{ model: "a/big-model", thinking: "high" }] } }], activePreset: "p" }));
  assert.match((await section())!, /hard: a\/big-model \(high\)/);
  assert.equal(parses, 2);
  assert.match((await section())!, /hard: a\/big-model \(high\)/);
  assert.equal(parses, 2);

  // Malformed file: cached loadError still blocks /utils level writes and notifies.
  writeFileSync(file, "{broken");
  assert.equal(await section(), undefined);
  assert.equal(parses, 3);
  await commands.utils.handler("level easy add a/x", ctx);
  assert.equal(parses, 3, "malformed cache hit avoids re-parsing");
  assert.match(notes.at(-1)!, /fix .* first/);

  // Delete file (ENOENT): clears error and returns defaults without re-parsing.
  unlinkSync(file);
  assert.equal(await section(), undefined);
  assert.equal(await section(), undefined);
  assert.equal(parses, 3);
});

