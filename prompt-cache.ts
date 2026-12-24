import { contentText, getPromptCacheTtlMs, type Message, type Model } from "@earendil-works/pi-ai";
import { convertToLlm, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Payload = Record<string, unknown>;
type SentRequest = {
  model: string;
  thinkingLevel: ExtensionContext["thinkingLevel"];
  messages: ContextWithSystemEvent["messages"];
  /** The newest session entry the request held: what follows it is not in the cache yet. */
  leafId: string | null;
  payload?: Payload;
  usedAt?: number;
};
/** The conversation so far, starting with the messages of the last request, whose payload is in the prompt cache. */
export type CachedConversation = { messages: Message[]; payload: Payload; thinkingLevel: ExtensionContext["thinkingLevel"] };

const specOf = (model: Model<any>) => `${model.provider}/${model.id}`;

/**
 * The sent messages as Pi put them in `payload`: it leaves out the declarations codemode's `only` mode hides after the hook that
 * sees the messages, so those the payload does not declare go. Names are compared without case, as Claude logins send Claude Code's.
 */
function declaredMessages(messages: SentRequest["messages"], payload: Payload) {
  const declared = new Set<string>();
  const systemMessages = Object.values(payload).flatMap((field) => Array.isArray(field) ? field.filter((message) => message?.role === "system") : []);
  JSON.stringify([payload.tools, systemMessages], (key, value) => { if (key === "name" && typeof value === "string") declared.add(value.toLowerCase()); return value; });
  const keep = <T extends { name: string }>(tools: T[] | undefined) => tools?.filter((tool) => declared.has(tool.name.toLowerCase()));
  return messages.map((message) => message.role === "system" ? { ...message, toolsAdded: keep(message.toolsAdded), toolsRemoved: keep(message.toolsRemoved) } : message);
}

/** Pi leaves answers that were aborted or failed out of requests. */
export const isUnfinished = (message: Message) => message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error");

/** An unfinished answer to the last request as plain text: left out, the messages after it would follow that request's own last one and change how it is sent. */
const asText = (message: Message): Message => message.role === "assistant" && isUnfinished(message)
  ? { ...message, stopReason: "stop", content: [{ type: "text", text: `[This answer was stopped before it was finished.] ${contentText(message.content)}`.trim() }] }
  : message;

/** A payload message without what may differ over the same cached text: the moving cache marker, and a lone text block written as a string. */
const cachedForm = (message: unknown) => JSON.stringify(message, (key, value) =>
  key === "cache_control" ? undefined : key === "content" && typeof value === "string" ? [{ type: "text", text: value }] : value);

/**
 * `next` as a continuation of `cached`: every field that is part of the cached prompt (tools, system prompt, thinking) is the
 * cached request's own, and only the messages and the output limit are new. Undefined when the messages do not start with the cached ones.
 */
export function continuePayload(cached: Payload, next: Payload): Payload | undefined {
  // pi-messages (Radius) sends Pi's own messages as `context`, and the output limit in `options`.
  if (cached.context) {
    const context = continuePayload(cached.context as Payload, next.context as Payload);
    return context && { ...cached, context, options: { ...(cached.options as Payload), maxTokens: (next.options as Payload).maxTokens } };
  }
  const key = Array.isArray(cached.messages) ? "messages" : "input";
  const before = cached[key], after = next[key];
  if (!Array.isArray(before) || !Array.isArray(after) || after.length <= before.length) return undefined;
  if (before.some((message, index) => cachedForm(message) !== cachedForm(after[index]))) return undefined;
  const isLimit = ([name]: [string, unknown]) => name.startsWith("max_");
  return { ...Object.fromEntries(Object.entries(cached).filter((field) => !isLimit(field))), ...Object.fromEntries(Object.entries(next).filter(isLimit)), [key]: after };
}

/**
 * Remembers the session's last answered request, on models with a known cache lifetime, so a compaction can continue it.
 * Pi's cache warming repeats that request through the same hooks, but a response status does not show that its stream completed;
 * the `cache_warm` entry Pi writes afterwards does, so a refresh counts from that.
 */
export function trackPromptCache(pi: ExtensionAPI) {
  let sending: SentRequest | undefined, last: SentRequest | undefined;
  pi.on("context_with_system", (event, ctx) => {
    sending = ctx.model && getPromptCacheTtlMs(ctx.model, undefined) !== undefined
      ? { model: specOf(ctx.model), thinkingLevel: ctx.thinkingLevel, messages: event.messages, leafId: ctx.sessionManager.getLeafId() }
      : undefined;
  });
  pi.on("before_provider_request", (event) => { if (sending) sending.payload = event.payload as Payload; });
  pi.on("after_provider_response", (event) => {
    if (!sending?.payload || sending.usedAt !== undefined || event.status >= 400) return;
    sending.usedAt = Date.now();
    last = sending;
  });
  /** Milliseconds since the cache entry was last written or read; undefined when none is known. */
  const ageMs = (ctx: ExtensionContext) => {
    if (last?.usedAt === undefined) return undefined;
    const refresh = ctx.sessionManager.getEntries().findLast((entry) => entry.type === "usage" && entry.kind === "cache_warm");
    return Date.now() - Math.max(last.usedAt, refresh ? Date.parse(refresh.timestamp) : 0);
  };
  return {
    ageMs,
    /** The cached conversation for a request on `model`, why it cannot be used, or undefined when no cached request is known. */
    conversation(ctx: ExtensionContext, model: Model<any>): CachedConversation | string | undefined {
      const age = ageMs(ctx);
      if (!last?.payload || age === undefined) return undefined;
      if (last.model !== specOf(model)) return `${specOf(model)} has no cache of this conversation`;
      const ttl = getPromptCacheTtlMs(model, undefined);
      if (ttl === undefined || age >= ttl) return "the prompt cache has expired";
      const branch = ctx.sessionManager.getBranch(), { leafId } = last;
      const at = branch.findIndex((entry) => entry.id === leafId);
      const added = branch.slice(at + 1), ids = new Set(added.map((entry) => entry.id));
      if (at < 0 || added.some((entry) => entry.type === "compaction" || (entry.type === "context_edit" && !ids.has(entry.targetId)))) return "the conversation changed since its last request";
      const tail = ctx.sessionManager.buildSessionProjection().entries.flatMap((entry) => ids.has(entry.sourceEntry.id) ? entry.messages : []);
      const sent = (last.payload.context as { messages: Message[] } | undefined)?.messages ?? convertToLlm(declaredMessages(last.messages, last.payload));
      return { messages: [...sent, ...convertToLlm(tail).map(asText)], payload: last.payload, thinkingLevel: last.thinkingLevel };
    },
  };
}
export type PromptCache = ReturnType<typeof trackPromptCache>;
