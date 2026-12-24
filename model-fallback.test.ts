import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { clearModelCooldowns, modelCooldowns } from "@minhtri2710/pi-durable-shared/cooldowns";
import { reportModelFallback } from "@minhtri2710/pi-durable-shared/levels";
import { failedAnswer, FALLBACK_NOTE, MAX_FALLBACKS, registerModelFallback } from "./model-fallback.ts";

// Every switch records a cooldown in the agent directory: never the user's.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-utils-fallback-agent-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

const levels = { medium: [{ model: "p/a" }, { model: "nokey/b" }, { model: "p/c", thinking: "high" as const }], hard: [{ model: "p/c" }, { model: "p/d" }] };

function setup(enabled = true) {
  clearModelCooldowns();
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
    sessionManager: { getSessionId: () => "s1" },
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
  assert.deepEqual(await s.settle("429 rate_limit_error: Too many requests"), { entries: [
    { type: "context_edit", targetId: "e1", replacement: null },
    { type: "custom_message", customType: FALLBACK_NOTE, display: false, content: "[model fallback] main session: p/a failed (429 rate_limit_error: Too many requests); continuing on p/c. p/a is skipped for 30m.", details: { sessionId: "s1", worker: "main session", from: "p/a", to: "p/c", reason: "429 rate_limit_error: Too many requests" } },
  ], continue: true });
  assert.equal(s.current(), "p/c", "nokey/b has no credentials");
  assert.deepEqual(s.thinking, ["high"]);
  assert.match(s.notes.at(-1)!, /p\/a → p\/c \(429 rate_limit_error/);
  assert.ok(await s.settle("insufficient_quota"));
  assert.equal(s.current(), "p/d", "the tried p/a is skipped");
  const ended = await s.settle("503 Service Unavailable");
  assert.equal(ended.continue, undefined, "no model left: the run settles on its error");
  assert.deepEqual(ended.entries.map((entry: { content: string }) => entry.content), ["[model fallback] main session: p/d failed (503 Service Unavailable); no other model of its levels is left (tried p/a, p/c, p/d)."]);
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
  assert.equal(s.current(), "p/d", "p/a is cooling down, so p/d, which is not, is picked first");
  await s.handlers.input!({});
  let switched = 2;
  while ((await s.settle("429")).continue) { switched++; await s.handlers.turn_end!({ outcome: "completed" }); }
  assert.equal(switched, MAX_FALLBACKS + 2, "the input reset the count of switches");
  assert.ok(modelCooldowns().has(s.current()), "the model of the last failure is cooling though no switch followed");
  assert.match(s.notes.at(-1)!, new RegExp(`stopped after ${MAX_FALLBACKS} model switches`));
});

test("in a real session the switch leaves a hidden note the next model reads, and a worker's switch is noted only in the session that delegated it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-utils-fallback-session-"));
  const agentDir = join(directory, "agent");
  t.after(() => rm(directory, { recursive: true, force: true }));
  clearModelCooldowns();
  t.after(() => { clearModelCooldowns(); });
  const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }, { id: "b" }] });
  const sessionLevels = { hard: [{ model: "faux/a" }, { model: "faux/b" }] };
  // Pi's own retry off: the failed turn settles on its error, where the fallback takes over.
  const settings = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, extensionFactories: [(pi) => { const fallback = registerModelFallback(pi, () => ({ enabled: true, levels: sessionLevels })); pi.on("session_start", async (_event, ctx) => fallback.listen(() => ctx.sessionManager.getSessionId())); pi.on("session_shutdown", async () => fallback.stop()); }] });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const seen: string[] = [];
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate_limit_error: Too many requests" }),
    (context, _options, _state, model) => {
      seen.push(model.id, JSON.stringify(context.messages));
      return fauxAssistantMessage("done");
    },
  ]);
  const { session } = await createAgentSession({ cwd: directory, agentDir, modelRuntime, model: faux.getModel("a"), thinkingLevel: "off", resourceLoader, sessionManager: SessionManager.inMemory(directory), settingsManager: settings, noTools: "all" });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  await session.prompt("hi");
  assert.equal(seen[0], "b", "the turn ran again on the next model of the level");
  assert.match(seen[1]!, /\[model fallback\] main session: faux\/a failed \(429 rate_limit_error: Too many requests\); continuing on faux\/b/);
  assert.doesNotMatch(seen[1]!, /Too many requests"/, "the failed answer itself is left out");
  const notes = () => session.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === FALLBACK_NOTE) as { content: string; display: boolean }[];
  assert.equal(notes().length, 1);
  assert.equal(notes()[0]!.display, false);
  reportModelFallback({ sessionId: "another-session", worker: "swarm builder-1", from: "faux/a", to: "faux/b", reason: "429" });
  reportModelFallback({ sessionId: session.sessionManager.getSessionId(), worker: "teamwork task 1 (worker)", from: "faux/b", reason: "quota exceeded", tried: ["faux/a", "faux/b"] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(notes().map((entry) => entry.content), [notes()[0]!.content, "[model fallback] teamwork task 1 (worker): faux/b failed (quota exceeded); no other model of its levels is left (tried faux/a, faux/b)."]);
  assert.equal(faux.getPendingResponseCount(), 0, "a worker's note starts no turn");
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

test("a note that lands after the failed answer does not hide it; a user message after it does", () => {
  const failed = { sourceEntry: { id: "e1" }, messages: [{ role: "assistant", stopReason: "error", errorMessage: "429" }] };
  const note = { sourceEntry: { id: "n1" }, messages: [{ role: "custom", customType: FALLBACK_NOTE, content: "a worker switched", display: false }] };
  const user = { sourceEntry: { id: "u2" }, messages: [{ role: "user", content: "hi" }] };
  assert.deepEqual(failedAnswer([failed, note, note] as never), { entryId: "e1", error: "429" });
  assert.equal(failedAnswer([failed, user, note] as never), undefined);
});

test("the reset time in the error is how long the main session's failed model is skipped, and the session stays on the model it moved to", async () => {
  const s = setup(), before = Date.now();
  await s.settle('429: {"code":"model_cooldown","reset_seconds":326480}');
  assert.equal(s.current(), "p/c");
  assert.ok(modelCooldowns().get("p/a")! >= before + 326_480_000);
  clearModelCooldowns();
  assert.equal(await s.settle(undefined, "completed"), undefined);
  assert.equal(s.current(), "p/c", "quota is back, but the session is not moved again");
});
