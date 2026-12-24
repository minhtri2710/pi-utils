import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import utils from "./index.ts";
import { continuePayload, trackPromptCache } from "./prompt-cache.ts";

type Body = { model: string; max_tokens: number; messages: { role: string; content: unknown }[]; [key: string]: unknown };
/** `truncated` ends the stream early, `hangs` leaves it open after the first text, and `times` repeats a tool call. */
type Reply = ({ text: string } | { tool: string; input: unknown; times?: number }) & { inputTokens?: number; truncated?: boolean; hangs?: boolean };

/** An SSE reply of Anthropic's Messages API. */
function sse(reply: Reply) {
  const block = (index: number) => "text" in reply ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${index + 1}`, name: reply.tool, input: {} };
  const delta = "text" in reply ? { type: "text_delta", text: reply.text } : { type: "input_json_delta", partial_json: JSON.stringify(reply.input) };
  const blocks = Array.from({ length: "text" in reply ? 1 : reply.times ?? 1 }, (_, index) => [
    { type: "content_block_start", index, content_block: block(index) },
    { type: "content_block_delta", index, delta },
    { type: "content_block_stop", index },
  ]);
  const events = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { input_tokens: reply.inputTokens ?? 5000, output_tokens: 1 } } },
    ...blocks.flat(),
    { type: "message_delta", delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return (reply.hangs ? events.slice(0, 3) : reply.truncated ? events.slice(0, 2) : events).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

/**
 * A real Pi session with pi-utils on Pi's Anthropic provider, whose requests go to a local server that records each body as sent. The
 * tools are offered through codemode only, so requests leave out declarations the session's messages hold. The model has the capabilities of current Claude models and a cache lifetime of 11 seconds, so the idle timer fires after 1 second.
 */
async function start(t: test.TestContext, config: unknown, replies: Reply[], extra: (pi: ExtensionAPI) => void = () => {}, { keepRecentTokens = 1, cacheWarming = "off" as "off" | "idle", before = (_pi: ExtensionAPI) => {} } = {}) {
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
    const reply = replies.shift()!;
    response.writeHead(200, { "content-type": "text/event-stream" }).write(sse(reply));
    if (!reply.hangs) response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

  const model = (id: string) => ({
    id, name: id, reasoning: true, input: ["text" as const], contextWindow: 1_000_000, maxTokens: 64_000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, promptCache: { short: 11 },
    compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true, supportsStrictTools: true },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens }, cacheWarming, defaultTools: ["+codemode"] });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noSkills: true, extensionFactories: [createCodemodeExtension({ mode: "only" }), before, utils, extra] });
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
    const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer ONE" }, { text: "answer TWO" }, SUMMARY], undefined, { keepRecentTokens: 50 });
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

test("what an ordinary session holds besides prompts and answers keeps the cache, with the kept part named as the request shows it", async (t) => {
  type Session = Awaited<ReturnType<typeof start>>["session"];
  const long = (name: string) => `question ${name} ${"x".repeat(400)}`;
  const note = (session: Session) => session.sendCustomMessage({ customType: "note", content: "a note", display: false }, { triggerTurn: false });
  const answerEntry = (session: Session, text: string) => session.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant" && bytes(entry.message.content).includes(text))!.id;
  const abort = async (session: Session, prompt: string) => {
    const answering = new Promise<void>((resolve) => { session.subscribe((event) => { if (event.type === "message_update" && bytes(event.message).includes("PARTIAL")) resolve(); }); });
    const run = session.prompt(prompt);
    await answering;
    await session.abort();
    await run;
  };
  const [ONE, TWO, THREE, FOUR, PARTIAL] = ["ONE", "TWO", "THREE", "FOUR", "PARTIAL"].map((name) => ({ text: `answer ${name}` })) as [Reply, Reply, Reply, Reply, Reply];
  /** The kept messages' number and the start of the first, or why the cache is not used. */
  type Expected = { kept: number; from: string; split?: boolean } | { refused: string };
  const cases: [name: string, replies: Reply[], act: (session: Session) => Promise<unknown>, expected: Expected, keepRecentTokens?: number][] = [
    ["a custom message before the last prompt", [ONE, TWO], async (session) => { await session.prompt("question ONE"); await note(session); await session.prompt(long("TWO")); },
      { kept: 2, from: 'user message that starts with the text "question TWO' }],
    ["a custom message after the last answer", [ONE, TWO], async (session) => { await session.prompt("question ONE"); await session.prompt(long("TWO")); await note(session); },
      { kept: 3, from: 'user message that starts with the text "question TWO' }],
    ["an earlier compaction", [ONE, TWO, SUMMARY, THREE, FOUR], async (session) => { await session.prompt("question ONE"); await session.prompt(long("TWO")); await session.compact(); await session.prompt(long("THREE")); await session.prompt(long("FOUR")); },
      { kept: 2, from: 'user message that starts with the text "question FOUR' }],
    ["a branch summary", [ONE, TWO, { text: "the branch" }, THREE, FOUR], async (session) => { await session.prompt("question ONE"); await session.prompt(long("TWO")); await session.navigateTree(answerEntry(session, "ONE"), { summarize: true }); await session.prompt("question THREE"); await session.prompt(long("FOUR")); },
      { kept: 2, from: 'user message that starts with the text "question FOUR' }],
    ["a thinking level change, where Pi cuts", [ONE, TWO], async (session) => { await session.prompt("question ONE"); session.setThinkingLevel("high"); await session.prompt(long("TWO")); },
      { kept: 2, from: 'user message that starts with the text "question TWO' }],
    ["two tool calls in one answer, where Pi cuts", [ONE, { tool: "codemode", input: { code: "return 'R'" }, times: 2 }, TWO], async (session) => { await session.prompt("question ONE"); await session.prompt(long("TWO")); },
      { kept: 4, from: "assistant message that calls codemode {\"code\":\"return 'R'\"}, codemode {\"code\":\"return 'R'\"}", split: true }, 30],
    ["an aborted last answer", [ONE, TWO, { ...PARTIAL, hangs: true }], async (session) => { await session.prompt("question ONE"); await session.prompt("question TWO"); await abort(session, long("THREE")); },
      { kept: 2, from: 'user message that starts with the text "question THREE' }],
    ["an aborted answer among the kept messages, which requests leave out", [ONE, { ...PARTIAL, hangs: true }, THREE], async (session) => { await session.prompt("question ONE"); await abort(session, long("TWO")); await session.prompt(long("THREE")); },
      { kept: 3, from: 'user message that starts with the text "question TWO' }, 150],
    ["an edit of a message the last request held", [ONE, TWO], async (session) => { await session.prompt("question ONE"); await session.prompt(long("TWO")); session.sessionManager.appendContextEdit(answerEntry(session, "ONE"), { content: [{ type: "text", text: "edited" }] }); },
      { refused: "the conversation changed since its last request" }],
    ["an edit that removes the last answer", [ONE, TWO], async (session) => { await session.prompt("question ONE"); await session.prompt(long("TWO")); session.sessionManager.appendContextEdit(answerEntry(session, "TWO"), null); },
      { refused: "the last request cannot be repeated exactly" }],
  ];
  for (const [name, replies, act, expected, keepRecentTokens = 50] of cases) await t.test(name, async (t) => {
    const s = await start(t, { compact: { enabled: true }, ...FAR }, [...replies, SUMMARY], undefined, { keepRecentTokens });
    await act(s.session);
    const last = s.bodies.at(-1)!, before = s.bodies.length;
    await s.session.compact();
    assert.equal(s.bodies.length, before + 1);
    if ("refused" in expected) {
      assert.equal(s.bodies.at(-1)!.tools, undefined);
      assert.deepEqual(s.notes, [`info: pi-utils compact: ${expected.refused}, so the summary was made at the full input price`]);
      return;
    }
    assertSharesPrefix(last, s.bodies.at(-1)!);
    assert.deepEqual(s.notes, []);
    const { request } = cut(s);
    assert.ok(request.includes(`the last ${expected.kept} messages before this request`), request.slice(-1500));
    assert.ok(request.includes(`The first of them is the ${expected.from}`), request.slice(-1500));
    assert.equal(request.includes("start in the middle of a turn"), expected.split ?? false);
  });
});

test("the kept part is named as the request holds it when an extension rewrote messages, and the cache is not used when it dropped one", async (t) => {
  const run = async (t: test.TestContext, change: (messages: ContextWithSystemEvent["messages"]) => ContextWithSystemEvent["messages"]) => {
    const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer ONE" }, { text: "answer TWO" }, SUMMARY], undefined, {
      keepRecentTokens: 50, before: (pi) => pi.on("context_with_system", (event) => ({ messages: change(event.messages) })),
    });
    await s.session.prompt("question ONE");
    await s.session.prompt("question TWO " + "x".repeat(400));
    await s.session.compact();
    return s;
  };
  await t.test("rewritten", async (t) => {
    const s = await run(t, (messages) => messages.map((message) => message.role === "user" && bytes(message.content).includes("TWO") ? { ...message, content: [{ type: "text" as const, text: "SURROGATE" }] } : message));
    assertSharesPrefix(s.bodies.at(-2)!, s.bodies.at(-1)!);
    assert.match(cut(s).request, /the last 2 messages before this request/);
    assert.match(cut(s).request, /the user message that starts with the text "SURROGATE"/);
    assert.doesNotMatch(cut(s).request, /question TWO/);
  });
  await t.test("dropped", async (t) => {
    const s = await run(t, (messages) => messages.filter((message) => message.role !== "assistant"));
    assert.equal(s.bodies.at(-1)!.tools, undefined);
    assert.deepEqual(s.notes, ["info: pi-utils compact: another extension changed which messages are sent, so the summary was made at the full input price"]);
  });
});

test("only a cache refresh whose response completed renews the cache's age", async (t) => {
  for (const truncated of [false, true]) await t.test(truncated ? "truncated" : "completed", async (t) => {
    let cache!: ReturnType<typeof trackPromptCache>, ctx!: ExtensionContext, decisions = 0;
    const s = await start(t, FAR, [{ text: "answer" }, { text: "r", truncated }], (pi) => {
      cache = trackPromptCache(pi);
      pi.on("cache_warming_decision", (_event, context) => { ctx = context; return { action: decisions++ ? "stop" : "warm" }; });
    }, { cacheWarming: "idle" });
    await s.session.prompt("question");
    // Pi decides again only after the first refresh ended, one delay of a second later.
    while (decisions < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(s.bodies.length, 2);
    assert.equal(s.bodies[1]!.max_tokens, 1);
    const age = cache.ageMs(ctx)!;
    assert.ok(truncated ? age >= 1900 : age < 1900, `${age} ms`);
  });
});

test("a paid summary another handler replaces, or cancels, is counted once; a saved one is counted by its compaction", async (t) => {
  const replaced = (pi: ExtensionAPI) => pi.on("session_before_compact", (event) => ({
    compaction: { summary: "theirs", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 1 },
  }));
  // A second paid summary with the same token counts as ours.
  const paidToo = (pi: ExtensionAPI) => pi.on("session_before_compact", (event) => ({
    compaction: { summary: "theirs", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 1, usage: structuredClone(event.branchEntries.flatMap((entry) => entry.type === "message" && entry.message.role === "assistant" ? [entry.message.usage] : []).at(-1)!) },
  }));
  const cancelled = (pi: ExtensionAPI) => pi.on("session_before_compact", () => ({ cancel: true }));
  for (const [name, extra, records] of [["replaced", replaced, 1], ["replaced by one with equal usage", paidToo, 1], ["cancelled", cancelled, 1], ["saved", undefined, 0]] as const) {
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

test("a second compaction with the first one's summary text is counted by its own entry only", async (t) => {
  const s = await start(t, { compact: { enabled: true }, ...FAR }, [{ text: "answer" }, { text: "answer" }, SUMMARY, { text: "answer" }, { ...SUMMARY, inputTokens: 7000 }]);
  await s.session.prompt("question");
  await s.session.prompt("question");
  await s.session.compact();
  await s.session.prompt("question");
  await s.session.compact();
  const entries = s.session.sessionManager.getEntries();
  assert.deepEqual(entries.flatMap((entry) => entry.type === "compaction" ? [entry.usage!.input] : []), [5000, 7000]);
  assert.equal(entries.filter((entry) => entry.type === "usage").length, 0);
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
