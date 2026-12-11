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
