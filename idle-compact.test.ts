import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "./config.ts";
import { idleCompactDelayMs, registerIdleCompact, shouldIdleCompact, type IdleCompactConfig } from "./idle-compact.ts";

const config: IdleCompactConfig = { enabled: true, minTokens: 200_000, minCacheTtlSeconds: 1800 };

test("the delay is 90% of the cache TTL, and no TTL or one below the minimum gets none", () => {
  assert.equal(idleCompactDelayMs(3_600_000, 1800), 3_240_000, "long retention: 1 hour");
  assert.equal(idleCompactDelayMs(1_800_000, 1800), 1_620_000, "the minimum itself counts");
  assert.equal(idleCompactDelayMs(300_000, 1800), undefined, "the 5-minute tier is skipped");
  assert.equal(idleCompactDelayMs(undefined, 1800), undefined);
  assert.equal(idleCompactDelayMs(60_000, 0), 50_000, "preserves a 10s margin on short TTLs");
  assert.equal(idleCompactDelayMs(10_000, 0), undefined, "refuses TTLs with no 10s margin");
});

test("compaction needs the feature on, an idle Pi with nothing queued, and at least minTokens", () => {
  const ok = { config, idle: true, pendingMessages: false, tokens: 200_000 };
  assert.equal(shouldIdleCompact(ok), true);
  assert.equal(shouldIdleCompact({ ...ok, tokens: 199_999 }), false);
  assert.equal(shouldIdleCompact({ ...ok, tokens: null }), false);
  assert.equal(shouldIdleCompact({ ...ok, idle: false }), false);
  assert.equal(shouldIdleCompact({ ...ok, pendingMessages: true }), false);
  assert.equal(shouldIdleCompact({ ...ok, config: { ...config, enabled: false } }), false);
});

/** Pi's retention is "short" unless PI_CACHE_RETENTION is "long". */
function retention(t: test.TestContext, value: "long" | undefined) {
  const prior = process.env.PI_CACHE_RETENTION;
  if (value) process.env.PI_CACHE_RETENTION = value; else delete process.env.PI_CACHE_RETENTION;
  t.after(() => { if (prior === undefined) delete process.env.PI_CACHE_RETENTION; else process.env.PI_CACHE_RETENTION = prior; });
}

function setup(promptCache: { short?: number; long?: number } | undefined) {
  const handlers: Record<string, Function> = {}, notes: string[] = [];
  let compactions = 0, idle = true, usedAt = Date.now(), failWith: Error | undefined;
  registerIdleCompact({ on: (name: string, fn: Function) => { handlers[name] = fn; } } as never, () => config, { ageMs: () => Date.now() - usedAt }, { active: false });
  const ctx = {
    model: { provider: "p", id: "m", promptCache },
    isIdle: () => idle, hasPendingMessages: () => false, getContextUsage: () => ({ tokens: 300_000 }),
    ui: { notify: (message: string, level: string) => notes.push(`${level}: ${message}`) },
    compact: (options: { onComplete(): void; onError(error: Error): void }) => { compactions++; if (failWith) options.onError(failWith); else options.onComplete(); },
  };
  return { handlers, notes, ctx, compactions: () => compactions, setIdle: (value: boolean) => { idle = value; }, refreshed: () => { usedAt = Date.now(); }, fail: (error: Error) => { failWith = error; } };
}

test("the timer compacts 90% of the TTL after the run settled, a warm refresh moves it, and a short TTL gets no timer", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  retention(t, undefined);
  const short = setup({ short: 300, long: 3600 });
  short.handlers.agent_settled!({}, short.ctx);
  t.mock.timers.tick(10_000_000);
  assert.equal(short.compactions(), 0);
  retention(t, "long");
  const long = setup({ short: 300, long: 3600 });
  long.handlers.agent_settled!({}, long.ctx);
  t.mock.timers.tick(3_000_000);
  long.refreshed();
  t.mock.timers.tick(3_239_999);
  assert.equal(long.compactions(), 0, "the refresh re-armed the timer");
  t.mock.timers.tick(1);
  assert.equal(long.compactions(), 1);
  assert.deepEqual(long.notes, ["info: Compacted while idle, before the prompt cache expired"]);
});

test("a refresh that is only decided, or whose response does not complete, does not move the timer", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  retention(t, "long");
  const s = setup({ long: 3600 });
  s.handlers.agent_settled!({}, s.ctx);
  t.mock.timers.tick(3_000_000);
  s.handlers.cache_warming_decision?.({ action: "warm" }, s.ctx);
  s.handlers.after_provider_response?.({ status: 200 }, s.ctx);
  t.mock.timers.tick(239_999);
  assert.equal(s.compactions(), 0);
  t.mock.timers.tick(1);
  assert.equal(s.compactions(), 1);
});

test("a new run, a model change or a shutdown cancels the timer; a busy Pi compacts nothing and a failure is not retried", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  retention(t, "long");
  for (const event of ["agent_start", "model_select", "session_start", "session_tree", "session_shutdown"]) {
    const s = setup({ long: 3600 });
    s.handlers.agent_settled!({}, s.ctx);
    s.handlers[event]!({}, s.ctx);
    t.mock.timers.tick(3_600_000);
    assert.equal(s.compactions(), 0, event);
  }
  const busy = setup({ long: 3600 });
  busy.handlers.agent_settled!({}, busy.ctx);
  busy.setIdle(false);
  t.mock.timers.tick(3_240_000);
  assert.equal(busy.compactions(), 0);
  const failing = setup({ long: 3600 });
  failing.fail(new Error("no model"));
  failing.handlers.agent_settled!({}, failing.ctx);
  t.mock.timers.tick(10_000_000);
  assert.equal(failing.compactions(), 1, "one attempt, no retry");
  assert.deepEqual(failing.notes, ["error: Idle compaction failed: no model"]);
});

test("readConfig: idleCompact is on with 200000 tokens and 1800 seconds by default, keeps partial values, and invalid ones throw", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-idle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "pi-utils.json");
  const read = (value: unknown) => { writeFileSync(file, JSON.stringify({ idleCompact: value })); return readConfig(file).idleCompact; };
  assert.deepEqual(readConfig(file).idleCompact, config, "a missing file");
  assert.deepEqual(read({}), config);
  assert.deepEqual(read({ enabled: false, minTokens: 500_000 }), { enabled: false, minTokens: 500_000, minCacheTtlSeconds: 1800 });
  for (const bad of [{ enabled: "no" }, { minTokens: 0 }, { minTokens: 1.5 }, { minCacheTtlSeconds: "1800" }, { minCacheTtlSeconds: -1 }]) assert.throws(() => read(bad), /idleCompact\./, JSON.stringify(bad));
  assert.throws(() => read([]), /idleCompact .* must be an object/);
});
