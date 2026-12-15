import assert from "node:assert/strict";
import test from "node:test";
import { MAX_FALLBACKS, registerModelFallback } from "./model-fallback.ts";

const levels = { medium: [{ model: "p/a" }, { model: "nokey/b" }, { model: "p/c", thinking: "high" as const }], hard: [{ model: "p/c" }, { model: "p/d" }] };

function setup(enabled = true) {
  const handlers: Record<string, Function> = {}, notes: string[] = [], thinking: string[] = [];
  let model = { provider: "p", id: "a" };
  const pi = {
    on: (name: string, fn: Function) => { handlers[name] = fn; },
    setModel: async (next: typeof model) => { model = next; return true; },
    setThinkingLevel: (level: string) => { thinking.push(level); },
  };
  registerModelFallback(pi as never, () => ({ enabled, levels }));
  const ctx = {
    get model() { return model; },
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: (m: { provider: string }) => m.provider !== "nokey" },
    ui: { notify: (message: string) => notes.push(message) },
  };
  const settle = (error: string | undefined, outcome = "error") => handlers.agent_before_settle!({
    type: "agent_before_settle", outcome, entries: [], continue: false,
    context: { contextEntries: [
      { sourceEntry: { id: "u1" }, messages: [{ role: "user", content: "hi" }] },
      { sourceEntry: { id: "e1" }, messages: [{ role: "assistant", stopReason: error === undefined ? "stop" : "error", errorMessage: error }] },
      { sourceEntry: { id: "m1" }, messages: [] },
    ] },
  }, ctx);
  return { handlers, notes, thinking, settle, current: () => `${model.provider}/${model.id}`, setCurrent: (spec: string) => { const [provider, id] = spec.split("/"); model = { provider: provider!, id: id! }; } };
}

test("a transient error switches to the next usable model of the current one's levels and reruns the failed turn without its answer", async () => {
  const s = setup();
  assert.deepEqual(await s.settle("429 rate_limit_error: Too many requests"), { entries: [{ type: "context_edit", targetId: "e1", replacement: null }], continue: true });
  assert.equal(s.current(), "p/c", "nokey/b has no credentials");
  assert.deepEqual(s.thinking, ["high"]);
  assert.match(s.notes.at(-1)!, /p\/a → p\/c \(429 rate_limit_error/);
  assert.ok(await s.settle("insufficient_quota"));
  assert.equal(s.current(), "p/d", "the tried p/a is skipped");
  assert.equal(await s.settle("503 Service Unavailable"), undefined, "no model left");
  assert.match(s.notes.at(-1)!, /no other model .*tried p\/a, p\/c, p\/d/);
});

test("aborts, permanent errors, successful runs, models in no level and the off switch do not switch", async () => {
  const s = setup();
  for (const error of ["401 Unauthorized", "400 invalid_request_error", "provider down"]) assert.equal(await s.settle(error), undefined, error);
  assert.equal(await s.settle(undefined, "completed"), undefined);
  assert.equal(await s.settle("429", "aborted"), undefined);
  s.setCurrent("p/unlisted");
  assert.equal(await s.settle("429"), undefined);
  assert.equal(s.current(), "p/unlisted");
  const off = setup(false);
  assert.equal(await off.settle("429"), undefined);
  assert.equal(off.current(), "p/a");
  assert.deepEqual([...s.notes, ...off.notes], []);
});

test("a new user input or a completed turn forgets the tried models; one input switches at most MAX_FALLBACKS times", async () => {
  const s = setup();
  await s.settle("429");
  assert.equal(s.current(), "p/c");
  await s.handlers.turn_end!({ outcome: "completed" });
  await s.settle("429");
  assert.equal(s.current(), "p/d", "p/a was demoted to the end of its level, so non-demoted p/d is picked first");
  await s.handlers.input!({});
  let switched = 2;
  while (await s.settle("429")) { switched++; await s.handlers.turn_end!({ outcome: "completed" }); }
  assert.equal(switched, MAX_FALLBACKS + 2, "the input reset the count of switches");
  assert.match(s.notes.at(-1)!, new RegExp(`stopped after ${MAX_FALLBACKS} model switches`));
});

test("readConfig: modelFallback is on by default, can be turned off, and a malformed value throws", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readConfig } = await import("./config.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-fallback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "pi-utils.json");
  assert.equal(readConfig(file).modelFallback.enabled, true);
  writeFileSync(file, JSON.stringify({ modelFallback: { enabled: false } }));
  assert.equal(readConfig(file).modelFallback.enabled, false);
  writeFileSync(file, JSON.stringify({ modelFallback: { enabled: "no" } }));
  assert.throws(() => readConfig(file), /modelFallback\.enabled/);
});
