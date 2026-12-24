import { getCacheWarmingDelayMs, getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IdleRun } from "./compact.ts";
import type { PromptCache } from "./prompt-cache.ts";

export type IdleCompactConfig = { enabled: boolean; minTokens: number; minCacheTtlSeconds: number };

/** When to compact after the cache entry was written: Pi's cache-warming delay (90% of TTL with at least a 10s margin), or undefined when the model has no TTL or it is shorter than `minCacheTtlSeconds`. */
export function idleCompactDelayMs(ttlMs: number | undefined, minCacheTtlSeconds: number): number | undefined {
  if (ttlMs === undefined || ttlMs < minCacheTtlSeconds * 1000) return undefined;
  return getCacheWarmingDelayMs(ttlMs);
}

/** Whether the timer's firing compacts: the feature is on, Pi is idle with nothing queued, and the context holds at least `minTokens` (unknown size never does). */
export function shouldIdleCompact(state: { config: IdleCompactConfig; idle: boolean; pendingMessages: boolean; tokens: number | null | undefined }): boolean {
  const { config, idle, pendingMessages, tokens } = state;
  return config.enabled && idle && !pendingMessages && tokens != null && tokens >= config.minTokens;
}

/**
 * While a large session sits idle, compacts it shortly before its prompt cache entry expires: the summary request reads the
 * conversation from that cache (compact.ts), and the next message sends the summary instead of reprocessing the whole context.
 * One timer, armed at `agent_settled`, counted from the last request, and again by each cache refresh the provider answers while
 * idle (Pi sends no other session request then; a refresh that is skipped or fails leaves the timer as it is), and cancelled by `agent_start`, `model_select`,
 * `session_start`, `session_tree` and `session_shutdown`. The TTL is the model's `promptCache` for the retention in PI_CACHE_RETENTION (Pi's own rule). The config
 * is read again when the timer fires; a failed compaction is reported and not retried.
 */
export function registerIdleCompact(pi: ExtensionAPI, getConfig: () => IdleCompactConfig, cache: Pick<PromptCache, "ageMs">, run: IdleRun) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => { clearTimeout(timer); timer = undefined; };
  const fire = (ctx: ExtensionContext) => {
    timer = undefined;
    try {
      if (!shouldIdleCompact({ config: getConfig(), idle: ctx.isIdle(), pendingMessages: ctx.hasPendingMessages(), tokens: ctx.getContextUsage()?.tokens })) return;
      run.active = true;
      run.skipped = undefined;
      ctx.compact({
        onComplete: () => { run.active = false; ctx.ui.notify("Compacted while idle, before the prompt cache expired", "info"); },
        onError: (error) => {
          run.active = false;
          if (run.skipped) ctx.ui.notify(`Idle compaction skipped: ${run.skipped}`, "info");
          else ctx.ui.notify(`Idle compaction failed: ${error.message}`, "error");
        },
      });
    } catch { run.active = false; /* The context went stale (session replaced or reloaded): nothing to compact. */ }
  };
  const arm = (ctx: ExtensionContext, cacheAgeMs: number) => {
    cancel();
    const config = getConfig();
    if (!config.enabled || !ctx.model) return;
    const delay = idleCompactDelayMs(getPromptCacheTtlMs(ctx.model, undefined), config.minCacheTtlSeconds);
    if (delay === undefined || delay <= cacheAgeMs) return;
    timer = setTimeout(() => fire(ctx), delay - cacheAgeMs);
    timer.unref?.();
  };
  pi.on("agent_settled", async (_event, ctx) => arm(ctx, cache.ageMs()));
  pi.on("after_provider_response", (event, ctx) => { if (event.status < 400 && ctx.isIdle()) arm(ctx, 0); });
  pi.on("agent_start", async () => cancel());
  pi.on("model_select", async () => cancel());
  pi.on("session_start", async () => cancel());
  pi.on("session_tree", async () => cancel());
  pi.on("session_shutdown", async () => cancel());
}
