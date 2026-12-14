import assert from "node:assert/strict";
import test from "node:test";
import { workerExtensions } from "@minhtri2710/pi-durable-shared/worker-extensions";
import utils, { RELOAD_GRACE_MS } from "./index.ts";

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
  assert.match((await section())!, /- hard: a\/big \(xhigh\), a\/small$/);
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
});
