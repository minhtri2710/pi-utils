import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import utils from "./index.ts";
import { continuePayload } from "./prompt-cache.ts";

type Body = { model: string; max_tokens: number; messages: { role: string; content: unknown }[]; [key: string]: unknown };
type Reply = { text: string } | { tool: string; input: unknown };

/** An SSE reply of Anthropic's Messages API. */
function sse(reply: Reply) {
  const block = "text" in reply ? { type: "text", text: "" } : { type: "tool_use", id: "toolu_1", name: reply.tool, input: {} };
  const delta = "text" in reply ? { type: "text_delta", text: reply.text } : { type: "input_json_delta", partial_json: JSON.stringify(reply.input) };
  return [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { input_tokens: 5000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

/**
 * A real Pi session with pi-utils on Pi's Anthropic provider, whose requests go to a local server that records each body as sent. The
 * tools are offered through codemode only, so requests leave out declarations the session's messages hold. The model has the capabilities of current Claude models and a cache lifetime of 11 seconds, so the idle timer fires after 1 second.
 */
async function start(t: test.TestContext, config: unknown, replies: Reply[], extra: (pi: ExtensionAPI) => void = () => {}, keepRecentTokens = 1) {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-cache-session-")), agentDir = join(dir, "agent-files");
  const env = { PI_CODING_AGENT_DIR: dir, PI_CACHE_RETENTION: undefined };
  for (const [name, value] of Object.entries(env)) {
    const prior = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
  writeFileSync(join(dir, "pi-utils.json"), JSON.stringify(config));
  writeFileSync(join(dir, "note.txt"), "the note\n");
  const bodies: Body[] = [], notes: string[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    bodies.push(JSON.parse(raw));
    response.writeHead(200, { "content-type": "text/event-stream" }).end(sse(replies.shift()!));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

  const model = (id: string) => ({
    id, name: id, reasoning: true, input: ["text" as const], contextWindow: 1_000_000, maxTokens: 64_000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, promptCache: { short: 11 },
    compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true, supportsStrictTools: true },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens }, cacheWarming: "off", defaultTools: ["+codemode"] });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noSkills: true, extensionFactories: [createCodemodeExtension({ mode: "only" }), utils, extra] });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerProvider("fake", { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "k", api: "anthropic-messages", models: [model("main"), model("other")] });
  await modelRuntime.refresh({ allowNetwork: false });
  const { session } = await createAgentSession({ cwd: dir, agentDir, modelRuntime, model: modelRuntime.getModel("fake", "main")!, thinkingLevel: "medium", resourceLoader, sessionManager: SessionManager.inMemory(dir), settingsManager });
  t.after(() => session.dispose());
  const noticed: (() => void)[] = [];
  await session.bindExtensions({ uiContext: { notify: (message: string, level: string) => { notes.push(`${level}: ${message}`); for (const wake of noticed.splice(0)) wake(); }, setStatus() {}, setWidget() {} } as never });
  return {
    session, bodies, notes,
    notice: () => new Promise<void>((resolve) => { noticed.push(resolve); }),
    summary: () => session.sessionManager.getBranch().flatMap((entry) => entry.type === "compaction" ? [entry.summary] : []).at(-1),
  };
}

/** What the prompt cache holds, as sent: the fields before the messages and each message, without the markers that say where to cache. */
const bytes = (value: unknown) => JSON.stringify(value, (key, item) => key === "cache_control" ? undefined : item);
function assertSharesPrefix(last: Body, next: Body) {
  for (const field of Object.keys({ ...last, ...next }).filter((name) => !["messages", "max_tokens"].includes(name))) assert.equal(bytes(next[field]), bytes(last[field]), field);
  assert.ok(next.messages.length > last.messages.length);
  assert.equal(bytes(next.messages.slice(0, last.messages.length)), bytes(last.messages));
}
const SUMMARY = { text: "<analysis>a</analysis><summary>the summary</summary>" };
const IDLE = { idleCompact: { enabled: true, minTokens: 1, minCacheTtlSeconds: 1 } };
const FAR = { idleCompact: { enabled: false } };

test("an idle compaction sends the last request's own prefix, with the reply and the summary request after it, also while compact is off", async (t) => {
  const s = await start(t, IDLE, [{ text: "first answer" }, { tool: "codemode", input: { code: "return await tools.read({ path: 'note.txt' })" } }, { text: "second answer" }, SUMMARY, { text: "third answer" }]);
  await s.session.prompt("first question");
  s.session.setActiveToolsByName([...s.session.getActiveToolNames(), "grep"]);
  await s.session.prompt("second question");
  await s.notice();
  assert.deepEqual(s.notes, ["info: Compacted while idle, before the prompt cache expired"]);
  assert.equal(s.bodies.length, 4);
  const [last, compaction] = s.bodies.slice(-2) as [Body, Body];
  assert.ok((last.tools as { name: string }[]).some((tool) => tool.name === "codemode") && bytes(last.messages).includes("the note"), "the prefix holds tools and a tool result");
  assert.ok(!(last.tools as { name: string }[]).some((tool) => tool.name === "read"), "only codemode is declared");
  assertSharesPrefix(last, compaction);
  assert.ok(compaction.max_tokens > 1000);
  const added = compaction.messages.slice(last.messages.length);
  assert.deepEqual(added.map((message) => message.role), ["assistant", "user", "system"], "the reply, the summary request, and the thinking level marker every request ends with");
  assert.match(bytes(added[0]), /second answer/);
  assert.match(bytes(added[1]), /CRITICAL: Respond with TEXT ONLY/);
  assert.match(JSON.stringify(added[1]), /"cache_control":/, "a cache lookup starts from the marker");
  assert.match(s.summary()!, /^the summary/);
  await s.session.prompt("third question");
  assert.match(bytes(s.bodies.at(-1)!.messages), /the summary/);
});

test("an idle compaction is skipped, with the reason and without a request, when the cache expired or the prefix cannot be repeated", async (t) => {
  await t.test("expired, as after a sleep", async (t) => {
    const s = await start(t, IDLE, [{ text: "answer" }, { text: "answer" }]);
    await s.session.prompt("question");
    await s.session.prompt("question");
    const now = Date.now;
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 11_000;
    await s.notice();
    assert.deepEqual(s.notes, ["info: Idle compaction skipped: the prompt cache has expired"]);
    assert.equal(s.bodies.length, 2);
    assert.equal(s.summary(), undefined);
  });
  await t.test("another extension rewrote the messages after pi-utils saw them", async (t) => {
    const s = await start(t, IDLE, [{ text: "answer" }, { text: "answer" }], (pi) => pi.on("context_with_system", (event) => ({
      messages: event.messages.map((message) => message.role === "user" ? { ...message, content: [{ type: "text" as const, text: "rewritten" }] } : message),
    })));
    await s.session.prompt("question");
    await s.session.prompt("question");
    await s.notice();
    assert.deepEqual(s.notes, ["info: Idle compaction skipped: the last request cannot be repeated exactly"]);
    assert.equal(s.bodies.length, 2);
  });
});

test("with compact on, /compact continues the cached conversation, and a tool call in place of a summary falls back to a request without tools", async (t) => {
  const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer" }, { text: "answer" }, { tool: "read", input: { path: "note.txt" } }, SUMMARY]);
  await s.session.prompt("question");
  await s.session.prompt("question");
  await s.session.compact("keep the names");
  const [, last, continued, alone] = s.bodies as [Body, Body, Body, Body];
  assertSharesPrefix(last, continued);
  assert.match(bytes(continued.messages), /Additional Instructions:\\nkeep the names/);
  assert.equal(alone.tools, undefined);
  assert.doesNotMatch(JSON.stringify(alone), /cache_control/);
  assert.match(s.summary()!, /^the summary/);
  assert.equal(s.session.sessionManager.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "compaction").length, 1, "the discarded reply is counted");
  assert.deepEqual(s.notes, ["info: pi-utils compact: the model called a tool instead of summarizing, so the summary was made at the full input price"]);
});

/** The first kept entry of the last compaction and the text of the summary request. */
function cut(s: Awaited<ReturnType<typeof start>>) {
  const branch = s.session.sessionManager.getBranch(), compaction = branch.findLast((entry) => entry.type === "compaction")!;
  const first = branch.find((entry) => entry.id === (compaction as { firstKeptEntryId: string }).firstKeptEntryId)!;
  const asked = s.bodies.at(-1)!.messages.findLast((message) => message.role === "user")!.content as { text: string }[];
  return { message: (first as { message: { role: string; content: unknown } }).message, request: asked.at(-1)!.text };
}

test("the continued request says where the messages Pi keeps start, and that a split turn's start is to be summarized", async (t) => {
  await t.test("the cut is inside a turn", async (t) => {
    const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer ONE" }, { tool: "codemode", input: { code: "return 'TOOL'" } }, { text: "answer TWO" }, SUMMARY]);
    await s.session.prompt("question ONE");
    await s.session.prompt("question TWO");
    await s.session.compact();
    assertSharesPrefix(s.bodies.at(-2)!, s.bodies.at(-1)!);
    const { message, request } = cut(s);
    assert.equal(message.role, "assistant");
    assert.match(bytes(message.content), /answer TWO/);
    assert.match(request, /the last 1 messages before this request/);
    assert.match(request, /the assistant message that starts with the text "answer TWO"/);
    assert.match(request, /start in the middle of a turn/);
  });
  await t.test("the cut is between turns", async (t) => {
    const long = "question TWO " + "x".repeat(400);
    const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer ONE" }, { text: "answer TWO" }, SUMMARY], undefined, 50);
    await s.session.prompt("question ONE");
    await s.session.prompt(long);
    await s.session.compact();
    const { message, request } = cut(s);
    assert.equal(message.role, "user");
    assert.match(request, /the last 2 messages before this request/);
    assert.match(request, /the user message that starts with the text "question TWO x/);
    assert.doesNotMatch(request, /middle of a turn/);
  });
});

test("a paid summary another handler replaces, or cancels, is counted once; a saved one is counted by its compaction", async (t) => {
  const replaced = (pi: ExtensionAPI) => pi.on("session_before_compact", (event) => ({
    compaction: { summary: "theirs", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 1 },
  }));
  const cancelled = (pi: ExtensionAPI) => pi.on("session_before_compact", () => ({ cancel: true }));
  for (const [name, extra, records] of [["replaced", replaced, 1], ["cancelled", cancelled, 1], ["saved", undefined, 0]] as const) {
    await t.test(name, async (t) => {
      const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer" }, { text: "answer" }, SUMMARY], extra);
      await s.session.prompt("question");
      await s.session.prompt("question");
      await s.session.compact().catch((error: Error) => assert.match(error.message, /cancelled/));
      assert.equal(s.bodies.length, 3);
      assert.equal(s.session.sessionManager.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "compaction").length, records);
    });
  }
});

test("a summary on another model is sent as a new prompt without cache writes, and says so", async (t) => {
  const s = await start(t, { compact: { enabled: true, model: "fake/other" }, ...FAR }, [{ text: "answer" }, { text: "answer" }, SUMMARY]);
  await s.session.prompt("question");
  await s.session.prompt("question");
  await s.session.compact();
  const sent = s.bodies.at(-1)!;
  assert.equal(sent.model, "other");
  assert.equal(sent.tools, undefined);
  assert.doesNotMatch(JSON.stringify(sent), /cache_control/);
  assert.deepEqual(s.notes, ["info: pi-utils compact: fake/other has no cache of this conversation, so the summary was made at the full input price"]);
});

test("continuePayload keeps the cached fields, takes the new output limit, and refuses different messages", () => {
  const user = (text: string, extra = {}) => ({ role: "user", content: [{ type: "text", text, ...extra }] });
  const cached = { tools: ["a"], max_tokens: 1, messages: [user("one", { cache_control: { type: "ephemeral" } })] };
  const messages = [{ role: "user", content: "one" }, user("two")];
  assert.deepEqual(continuePayload(cached, { tools: ["a", "hidden"], max_tokens: 9, messages }), { tools: ["a"], max_tokens: 9, messages });
  assert.deepEqual(continuePayload(cached, { messages }), { tools: ["a"], messages }, "a cache refresh's one-token limit is not kept");
  assert.equal(continuePayload(cached, { messages: [user("ONE"), user("two")] }), undefined);
  assert.equal(continuePayload(cached, { messages: [user("one")] }), undefined);
  assert.deepEqual(continuePayload({ context: { messages: [user("one")] }, options: { maxTokens: 1, reasoning: "low" } }, { context: { messages }, options: {} }), { context: { messages }, options: { reasoning: "low", maxTokens: undefined } }, "pi-messages");
});
