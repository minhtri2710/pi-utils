import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { modelLoad, readLevels, resetModelLoad } from "@minhtri2710/pi-durable-shared/levels";
import { workerExtensions } from "@minhtri2710/pi-durable-shared/worker-extensions";
import { FEATURES } from "./config.ts";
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

test("levels: /utils level edits only levels in pi-utils.json, and the prompt gets a section only while a level is set", async (t) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-levels-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  const handlers: Record<string, Function[]> = {}, commands: Record<string, any> = {};
  utils({ on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); }, registerCommand: (name: string, command: unknown) => { commands[name] = command; }, registerTool: () => {} } as never);
  const notes: string[] = [];
  const ctx = { mode: "tui", ui: { notify: (message: string) => notes.push(message) }, modelRegistry: { find: (provider: string, id: string) => provider === "a" ? { provider, id } : undefined } };
  const run = (args: string) => commands.utils.handler(args, ctx);
  const section = async () => { const event = { systemPromptOptions: { sections: {} as Record<string, string>, toolGuidelines: {} } }; for (const fn of handlers.before_agent_start ?? []) await fn(event, ctx); return event.systemPromptOptions.sections.model_levels; };
  const file = join(dir, "pi-utils.json");
  const onDisk = () => JSON.parse(readFileSync(file, "utf8"));

  assert.equal(await section(), undefined, "no levels, no section");
  writeFileSync(file, JSON.stringify({ compact: { enabled: true, note: "kept" } }));
  await run("level hard add a/big high");
  await run("level hard add a/small");
  await run("level hard add a/big xhigh");
  assert.deepEqual(onDisk(), { compact: { enabled: true, note: "kept" }, levels: { hard: [{ model: "a/big", thinking: "xhigh" }, { model: "a/small" }] } }, "re-adding keeps the order and updates thinking");
  assert.match((await section())!, /^- hard: a\/big \(xhigh\), a\/small$/m);
  assert.match((await section())!, /least busy available model[\s\S]*\nPick the lowest level that fits: easy/);
  for (const bad of ["level hard add b/unknown", "level hard add a/x huge", "level extreme add a/x", "level hard remove a/none", "level hard"]) {
    const count = notes.length;
    await run(bad);
    assert.equal(notes.length, count + 1, bad);
  }
  assert.equal(onDisk().levels.hard.length, 2, "a refused command writes nothing");
  await run("levels");
  assert.match(notes.at(-1)!, /easy: not set\nmedium: not set\nhard: a\/big \(xhigh\), a\/small/);
  await run("level hard remove a/big");
  assert.deepEqual(onDisk().levels, { hard: [{ model: "a/small" }] });
  await run("level hard clear");
  assert.deepEqual(onDisk(), { compact: { enabled: true, note: "kept" } }, "the last level cleared removes levels");
  assert.equal(await section(), undefined);
  writeFileSync(file, JSON.stringify({ levels: { hard: "a/x" } }));
  await run("level hard add a/big");
  assert.match(notes.at(-1)!, /fix .* first/);
  assert.deepEqual(onDisk(), { levels: { hard: "a/x" } }, "a malformed file is never overwritten");
  writeFileSync(file, JSON.stringify({ levels: { hard: [{ model: "a/big", thinking: "xhigh", max: 2 }, { model: "a/small" }] } }));
  await run("level hard add a/big high");
  assert.deepEqual(onDisk().levels.hard[0], { model: "a/big", thinking: "high", max: 2 }, "re-adding a capped model keeps its max");
  await run("levels");
  assert.match(notes.at(-1)!, /hard: a\/big \(high, max 2\), a\/small/);
});

test("levels: while pi-utils is loaded readLevels() is its levels, follows /utils level edits, and is empty after a shutdown that is no reload", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-provider-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify({ levels: { easy: [{ model: "a/small" }] } }));
  const handlers: Record<string, Function> = {}, commands: Record<string, any> = {};
  utils({ on: (name: string, fn: Function) => { handlers[name] = fn; }, registerCommand: (name: string, command: unknown) => { commands[name] = command; }, registerTool: () => {} } as never);
  const ctx = { mode: "tui", ui: { notify: () => {} }, modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) } };
  assert.deepEqual(readLevels(), { easy: [{ model: "a/small" }] });
  await commands.utils.handler("level hard add a/big high", ctx);
  assert.deepEqual(readLevels(), { easy: [{ model: "a/small" }], hard: [{ model: "a/big", thinking: "high" }] });
  await handlers.session_shutdown!({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(readLevels(), {}, "pi-utils is gone, so no extension sees levels");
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

test("levels: the /utils level editor saves each change to levels.<level> only, and never overwrites a malformed file", async (t) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-editor-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); });
  initTheme();
  const file = join(dir, "pi-utils.json");
  const onDisk = () => JSON.parse(readFileSync(file, "utf8"));
  const kept = { compact: { enabled: true, note: "kept" }, levels: { hard: [{ model: "a/old" }] } };
  writeFileSync(file, JSON.stringify(kept));
  const commands: Record<string, any> = {};
  utils({ on: () => {}, registerCommand: (name: string, command: unknown) => { commands[name] = command; }, registerTool: () => {} } as never);
  const notes: string[] = [];
  let view: { focused: boolean; handleInput(data: string): void; render(width: number): string[] } | undefined;
  let customOptions: { blocked?: { kind: string; message: string } } | undefined;
  const ctx = {
    mode: "tui", ui: { notify: (message: string) => notes.push(message), custom: async (factory: Function, options?: { blocked?: { kind: string; message: string } }) => { customOptions = options; view = factory({ requestRender: () => {} }, { fg: (_color: string, text: string) => text }, getKeybindings(), () => {}); } },
    modelRegistry: { getAvailable: () => [{ provider: "a", id: "big" }, { provider: "a", id: "small" }] },
  };
  await commands.utils.handler("", ctx);
  assert.deepEqual(customOptions?.blocked, { kind: "question", message: "Configure pi-utils" });
  const keys = (...data: string[]) => { for (const item of data) view!.handleInput(item); };
  const [down, enter, escape, shiftUp] = ["\x1b[B", "\r", "\x1b", "\x1b[1;2A"];
  const easy = () => onDisk().levels?.easy;

  view!.focused = true;
  keys(...FEATURES.map(() => down), enter, enter);
  keys("a");
  assert.ok(view!.render(80).join("\n").includes(CURSOR_MARKER), "focus reaches the picker's search line through the list's submenu");
  keys("small", enter);
  keys("a", enter);
  assert.deepEqual(easy(), [{ model: "a/small" }, { model: "a/big" }], "the picker leaves out a/small, so the next pick is a/big");
  keys(shiftUp);
  assert.deepEqual(easy(), [{ model: "a/big" }, { model: "a/small" }]);
  keys("t", "t", "t");
  assert.deepEqual(easy(), [{ model: "a/big", thinking: "low" }, { model: "a/small" }]);
  assert.deepEqual({ ...onDisk(), levels: { hard: onDisk().levels.hard } }, kept, "other keys and levels are kept");
  writeFileSync(file, JSON.stringify({ ...kept, levels: { ...kept.levels, easy: [{ model: "a/big", thinking: "low", max: 3 }, { model: "a/small" }] } }));
  keys("t");
  assert.deepEqual(easy(), [{ model: "a/big", thinking: "medium", max: 3 }, { model: "a/small" }], "cycling thinking keeps the entry's max");
  assert.match(stripTerminalSequences(view!.render(80).join("\n")), /a\/big \(medium, max 3\)/);
  writeFileSync(file, "{bad");
  keys("d");
  assert.equal(readFileSync(file, "utf8"), "{bad", "a malformed file is never overwritten");
  assert.match(notes.at(-1)!, /fix .* first/);
  writeFileSync(file, JSON.stringify({ ...kept, levels: { ...kept.levels, easy: [{ model: "a/big", thinking: "low" }, { model: "a/small" }] } }));
  keys("d");
  assert.deepEqual(easy(), [{ model: "a/small" }]);
  keys("d");
  assert.deepEqual(onDisk(), kept, "removing the last model deletes the level");
  keys(escape);
  assert.match(stripTerminalSequences(view!.render(80).join("\n")), /easy: not set\s*\n\s*medium: not set\s*\n\s*hard: a\/old/, "the chooser shows the saved levels");
  keys(escape);
  assert.match(stripTerminalSequences(view!.render(80).join("\n")), /task levels\s+hard 1/, "the row summarizes the saved levels");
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
  writeFileSync(file, JSON.stringify({ levels: { easy: [{ model: "a/small" }] } }));
  assert.match((await section())!, /easy: a\/small/);
  assert.equal(parses, 1);
  for (let i = 0; i < 5; i++) assert.match((await section())!, /easy: a\/small/);
  assert.equal(parses, 1, "unchanged file is not re-parsed on repeated hooks");

  // Edit file: picks up changes immediately on next hook call (single parse).
  writeFileSync(file, JSON.stringify({ levels: { hard: [{ model: "a/big-model", thinking: "high" }] } }));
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

