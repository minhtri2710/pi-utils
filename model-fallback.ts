import type { ExtensionAPI, ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { demoteModel } from "@minhtri2710/pi-durable-shared/cooldowns";
import { fallbackModel, formatModelFallback, isTransientModelError, onModelFallback, TASK_LEVELS, type LevelsConfig, type ModelFallback } from "@minhtri2710/pi-durable-shared/levels";

/** The custom message type of a model switch note: in the session file and the model's context, not shown in the chat. */
export const FALLBACK_NOTE = "pi-model-fallback";
const note = (event: ModelFallback) => ({ customType: FALLBACK_NOTE, content: formatModelFallback(event), display: false, details: event });
const noteEntry = (event: ModelFallback) => ({ type: "custom_message" as const, ...note(event) });

/** Model switches one user input may cause, so a run whose every model keeps failing still ends. */
export const MAX_FALLBACKS = 8;

/** The answer the run settles on when it is an error: its entry, to omit from the context, and its message. */
export function failedAnswer(entries: readonly ProjectedSessionEntry[]): { entryId: string; error: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index]!.messages.at(-1);
    // A note another extension or a worker's switch left during the failing turn is written after its answer.
    if (!message || message.role === "custom") continue;
    return message.role === "assistant" && message.stopReason === "error" ? { entryId: entries[index]!.sourceEntry.id, error: message.errorMessage ?? "" } : undefined;
  }
  return undefined;
}

const clip = (text: string, max = 200) => { const line = text.replace(/\s+/g, " ").trim(); return line.length > max ? `${line.slice(0, max - 1)}…` : line; };

/**
 * When a run settles on a transient model error (`isTransientModelError`; an abort never reaches this boundary), switches
 * the session to the next usable model of the levels that list the current one (`fallbackModel`) and runs the failed
 * turn again there: the failed answer is omitted from the context and one continuation is requested. Models tried since
 * the last user input or successful turn are skipped; at most MAX_FALLBACKS switches per user input. Off while `enabled` is false.
 * Each switch, and running out of models, leaves a hidden note (FALLBACK_NOTE) in the session; so does a switch of a worker
 * this session delegated to (reportModelFallback with its session id), added after the current turn without starting one.
 */
export function registerModelFallback(pi: ExtensionAPI, getConfig: () => { enabled: boolean; levels: LevelsConfig }) {
  let attempted: string[] = [], switches = 0, stopListening: (() => void) | undefined;
  pi.on("input", async () => { attempted = []; switches = 0; });
  pi.on("turn_end", async (event) => { if (event.outcome === "completed") attempted = []; });
  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "error" || !ctx.model) return undefined;
    const { enabled, levels } = getConfig();
    if (!enabled) return undefined;
    const failed = failedAnswer(event.context.contextEntries);
    if (!failed || !isTransientModelError("model_error", failed.error)) return undefined;
    const current = { provider: ctx.model.provider, modelId: ctx.model.id }, spec = `${current.provider}/${current.modelId}`;
    if (!TASK_LEVELS.some((level) => levels[level]?.some((entry) => entry.model === spec))) return undefined;
    if (!attempted.includes(spec)) attempted.push(spec);
    const why = clip(failed.error), fallback = { sessionId: ctx.sessionManager.getSessionId(), worker: "main session", from: spec, reason: failed.error };
    // Out of models: the run settles on its error, with the note of what was tried in the session.
    const stop = (message: string) => { ctx.ui.notify(message, "error"); return { entries: [...event.entries, noteEntry({ ...fallback, tried: [...attempted] })] }; };
    if (switches >= MAX_FALLBACKS) {
      // No switch, but later picks still skip the model.
      demoteModel(spec, failed.error);
      return stop(`pi-utils: ${spec} failed (${why}); stopped after ${MAX_FALLBACKS} model switches`);
    }
    for (let next = fallbackModel(levels, ctx.modelRegistry, current, attempted, failed.error); next; next = fallbackModel(levels, ctx.modelRegistry, current, attempted, failed.error)) {
      attempted.push(next.spec);
      const model = ctx.modelRegistry.find(next.provider, next.modelId);
      if (!model || !(await pi.setModel(model).catch(() => false))) continue;
      if (next.thinking) pi.setThinkingLevel(next.thinking);
      switches++;
      ctx.ui.notify(`pi-utils: ${spec} → ${next.spec} (${why})`, "warning");
      // The continued run reads the note in place of the failed answer.
      return { entries: [...event.entries, { type: "context_edit" as const, targetId: failed.entryId, replacement: null }, noteEntry({ ...fallback, to: next.spec })], continue: true };
    }
    return stop(`pi-utils: ${spec} failed (${why}); no other model of its levels is left (tried ${attempted.join(", ")})`);
  });
  return {
    /** From session start: notes the switches workers of `sessionId()` report. */
    listen(sessionId: () => string) {
      stopListening?.();
      stopListening = onModelFallback((event) => {
        if (event.sessionId === sessionId()) void Promise.resolve(pi.sendMessage(note(event), { triggerTurn: false })).catch(() => {});
      });
    },
    /** At session shutdown. */
    stop() { stopListening?.(); stopListening = undefined; },
  };
}
