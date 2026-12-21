import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type IdleCompactConfig = { enabled: boolean; minTokens: number; minCacheTtlSeconds: number };

/** The idle timer fires at this share of the cache TTL after the cache entry was last written or refreshed, as Pi's cache warming refreshes. */
export const IDLE_COMPACT_TTL_SHARE = 0.9;

/** When to compact after the cache entry was written: 90% of its TTL, or undefined when the model has no TTL or it is shorter than `minCacheTtlSeconds`. */
export function idleCompactDelayMs(ttlMs: number | undefined, minCacheTtlSeconds: number): number | undefined {
  if (ttlMs === undefined || ttlMs < minCacheTtlSeconds * 1000) return undefined;
  return Math.floor(ttlMs * IDLE_COMPACT_TTL_SHARE);
}

/** Whether the timer's firing compacts: the feature is on, Pi is idle with nothing queued, and the context holds at least `minTokens` (unknown size never does). */
export function shouldIdleCompact(state: { config: IdleCompactConfig; idle: boolean; pendingMessages: boolean; tokens: number | null | undefined }): boolean {
  const { config, idle, pendingMessages, tokens } = state;
  return config.enabled && idle && !pendingMessages && tokens != null && tokens >= config.minTokens;
}

/**
 * While a large session sits idle, compacts it shortly before its prompt cache entry expires, so the next message sends the
 * summary instead of reprocessing the whole context. One timer, armed at `agent_settled` and at each `cache_warming_decision`
 * whose action is "warm" while idle (the refresh follows at once; a later extension may still override it, which the event does
 * not show, so the timer then counts from a refresh that did not happen), and cancelled by `agent_start`, `model_select`,
 * `session_start`, `session_tree` and `session_shutdown`. The TTL is the model's `promptCache` for the retention in PI_CACHE_RETENTION (Pi's own rule). The config
 * is read again when the timer fires; a failed compaction is reported and not retried.
 */
export function registerIdleCompact(pi: ExtensionAPI, getConfig: () => IdleCompactConfig) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => { clearTimeout(timer); timer = undefined; };
  const fire = (ctx: ExtensionContext) => {
    timer = undefined;
    try {
      if (!shouldIdleCompact({ config: getConfig(), idle: ctx.isIdle(), pendingMessages: ctx.hasPendingMessages(), tokens: ctx.getContextUsage()?.tokens })) return;
      ctx.compact({
        onComplete: () => ctx.ui.notify("Compacted while idle, before the prompt cache expired", "info"),
        onError: (error) => ctx.ui.notify(`Idle compaction failed: ${error.message}`, "error"),
      });
    } catch { /* The context went stale (session replaced or reloaded): nothing to compact. */ }
  };
  const arm = (ctx: ExtensionContext) => {
    cancel();
    const config = getConfig();
    if (!config.enabled || !ctx.model) return;
    const delay = idleCompactDelayMs(getPromptCacheTtlMs(ctx.model, undefined), config.minCacheTtlSeconds);
    if (delay === undefined) return;
    timer = setTimeout(() => fire(ctx), delay);
    timer.unref?.();
  };
  pi.on("agent_settled", async (_event, ctx) => arm(ctx));
  pi.on("cache_warming_decision", (event, ctx) => { if (event.action === "warm" && ctx.isIdle()) arm(ctx); });
  pi.on("agent_start", async () => cancel());
  pi.on("model_select", async () => cancel());
  pi.on("session_start", async () => cancel());
  pi.on("session_tree", async () => cancel());
  pi.on("session_shutdown", async () => cancel());
}
