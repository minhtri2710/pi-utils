import type { ExtensionAPI, ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { fallbackModel, isTransientModelError, TASK_LEVELS, type LevelsConfig } from "@minhtri2710/pi-durable-shared/levels";

/** Model switches one user input may cause, so a run whose every model keeps failing still ends. */
export const MAX_FALLBACKS = 8;

/** The answer the run settles on when it is an error: its entry, to omit from the context, and its message. */
export function failedAnswer(entries: readonly ProjectedSessionEntry[]): { entryId: string; error: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index]!.messages.at(-1);
    if (!message) continue;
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
 */
export function registerModelFallback(pi: ExtensionAPI, getConfig: () => { enabled: boolean; levels: LevelsConfig }) {
  let attempted: string[] = [], switches = 0;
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
    const why = clip(failed.error);
    if (switches >= MAX_FALLBACKS) { ctx.ui.notify(`pi-utils: ${spec} failed (${why}); stopped after ${MAX_FALLBACKS} model switches`, "error"); return undefined; }
    for (let next = fallbackModel(levels, ctx.modelRegistry, current, attempted); next; next = fallbackModel(levels, ctx.modelRegistry, current, attempted)) {
      attempted.push(next.spec);
      const model = ctx.modelRegistry.find(next.provider, next.modelId);
      if (!model || !(await pi.setModel(model).catch(() => false))) continue;
      if (next.thinking) pi.setThinkingLevel(next.thinking);
      switches++;
      ctx.ui.notify(`pi-utils: ${spec} → ${next.spec} (${why})`, "warning");
      return { entries: [...event.entries, { type: "context_edit" as const, targetId: failed.entryId, replacement: null }], continue: true };
    }
    ctx.ui.notify(`pi-utils: ${spec} failed (${why}); no other model of its levels is left (tried ${attempted.join(", ")})`, "error");
    return undefined;
  });
}
