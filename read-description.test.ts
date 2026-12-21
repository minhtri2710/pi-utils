import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { createReadOverride, registerReadDescription } from "./read-description.ts";

test("the read override drops the opening Devin's content filter rejects and keeps the rest of Pi's read", () => {
  const pi = createReadToolDefinition("/");
  const read = createReadOverride("/", true);
  assert.doesNotMatch(read.description, /Read the contents of a file|text files and images/);
  assert.equal(read.description, pi.description.replace("Read the contents of a file. Supports text files and images (", "Read a file. Supports text and image files ("));
  assert.equal(read.promptSnippet, pi.promptSnippet);
  assert.deepEqual(read.promptGuidelines, pi.promptGuidelines);
  assert.equal(read.outputSchema, pi.outputSchema);
  assert.equal(read.renderCall, pi.renderCall);
  assert.equal(read.renderResult, pi.renderResult);
});

test("the read override still reads a file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "read-description-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "a.txt"), "hello\n");
  const result = await createReadOverride(dir, true).execute("r1", { path: "a.txt" }, undefined, undefined, undefined as never);
  assert.deepEqual(result.content, [{ type: "text", text: "hello\n" }]);
});

test("registerReadDescription replaces builtin read and its own override, never another extension's read or missing read", () => {
  const registered: any[] = [];
  let tools = [{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } }];
  const pi = {
    getAllTools: () => tools,
    getSettings: () => ({}),
    registerTool: (tool: any) => {
      registered.push(tool);
      tools = [{ name: "read", sourceInfo: { source: "local", path: "/ext/pi-utils/index.ts" } }];
    },
  } as any;
  const ctx = { cwd: "/project-a" } as any;

  // Replaces builtin read and records its own source path.
  const ownPath = registerReadDescription(pi, ctx);
  assert.equal(registered.length, 1);
  assert.equal(ownPath, "/ext/pi-utils/index.ts");

  // Re-registers on a subsequent session_start when our own override is still active.
  registerReadDescription(pi, { cwd: "/project-b" } as any, ownPath);
  assert.equal(registered.length, 2);

  // Never replaces another extension's read override (e.g. SSH).
  tools = [{ name: "read", sourceInfo: { source: "local", path: "/ext/pi-ssh/index.ts" } }];
  registerReadDescription(pi, ctx, ownPath);
  assert.equal(registered.length, 2);

  // Does not register read when read is absent from the tool set.
  tools = [];
  registerReadDescription(pi, ctx, ownPath);
  assert.equal(registered.length, 2);
});
