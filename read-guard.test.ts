import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import { createReadGuardExtension, truncatedReadError } from "./read-guard.ts";

const truncation = { truncated: true, truncatedBy: "bytes", maxLines: 2000, maxBytes: 51200 };
const event = (over: Record<string, unknown>) => ({ type: "tool_result", toolCallId: "a/1", toolName: "read", input: { path: "/tmp/big.txt" }, content: [{ type: "text", text: "cut" }], structuredContent: "cut", isError: false, details: { truncation }, parentToolCallId: "a", ...over }) as unknown as ToolResultEvent;

test("a truncated read issued by a script becomes an error that names the path and drops structuredContent", () => {
  const result = truncatedReadError(event({}));
  assert.equal(result?.isError, true);
  assert.equal("structuredContent" in (result ?? {}), false);
  assert.match(result?.content[0]?.text ?? "", /\/tmp\/big\.txt.*2000 lines\/51200 bytes.*edit.*offset and limit/);
});

test("a read the model made, an untruncated nested read and another tool pass through", () => {
  assert.equal(truncatedReadError(event({ parentToolCallId: undefined })), undefined);
  assert.equal(truncatedReadError(event({ details: { truncation: { ...truncation, truncated: false } } })), undefined);
  assert.equal(truncatedReadError(event({ details: undefined })), undefined);
  assert.equal(truncatedReadError(event({ toolName: "grep" })), undefined);
});

test("in a durable worker, a read a script made that came back truncated is an error; the model's own read and a short one pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "read-guard-"));
  try {
    await writeFile(join(dir, "big.txt"), ("y".repeat(99) + "\n").repeat(800));
    await writeFile(join(dir, "small.txt"), "small\n");
    const nested: { file: string; isError: boolean; text: string }[] = [];
    const Script = defineExtension({ name: "fake-script", tools: [defineTool({ name: "script", description: "reads from inside", callers: ["model"], parameters: { type: "object", properties: {} }, execute: async (_args, api, context) => {
      for (const file of ["big.txt", "small.txt"]) { const { isError, diagnostics, structuredOutput } = await api.executeTool("read", { path: join(dir, file) }, context); nested.push({ file, isError, text: JSON.stringify({ diagnostics, structuredOutput }) }); }
      return { output: [{ type: "text", text: "done" }] };
    } })] });
    const Reader = defineExtension({ name: "fake-read", tools: [createReadTool()] });
    const guard = createReadGuardExtension();
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage(fauxToolCall("script", {}), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall("read", { path: join(dir, "big.txt") }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const registry = createRegistry();
    for (const extension of [Reader, Script, guard]) registry.install(extension);
    const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, C);
    harness.resume();
    try {
      const model = faux.getModel();
      const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [Reader, Script, guard] } }, C);
      assert.equal((await (await conversation.submit({ type: "input", content: "go" }, C)).wait(C)).status, "done");
      assert.deepEqual(nested.map(({ file, isError }) => [file, isError]), [["big.txt", true], ["small.txt", false]]);
      assert.match(nested[0]!.text, /read cut .*big\.txt at 2000 lines\/51200 bytes/);
      const reads = (await conversation.context(C)).messages.filter((message) => message.role === "toolResult" && message.toolName === "read");
      assert.equal(reads.length, 1);
      assert.equal((reads[0] as { isError: boolean }).isError, false);
    } finally { await harness.close(C); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
