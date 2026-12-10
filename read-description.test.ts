import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { createReadOverride } from "./read-description.ts";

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
