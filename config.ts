import { readJsonObject, updateJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { parseLevels, type LevelEntry, type LevelsConfig, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";

export const CONFIG_FILE = "pi-utils.json";

/** `model` is "provider/id"; unset means the session's own model, for autocomplete the easy level's model first. `levels` are the task difficulty levels the delegation tools read; none by default. */
export type Config = {
  compact: { enabled: boolean; model?: string };
  codemodeGuide: { enabled: boolean };
  modelFallback: { enabled: boolean };
  idleCompact: { enabled: boolean; minTokens: number; minCacheTtlSeconds: number };
  bashOutput: { enabled: boolean };
  editDiff: { enabled: boolean };
  autocomplete: { enabled: boolean; model?: string };
  levels: LevelsConfig
};
export type FeatureId = "compact" | "codemodeGuide" | "modelFallback" | "idleCompact" | "bashOutput" | "editDiff" | "autocomplete";
export const defaults = (): Config => ({
  compact: { enabled: false },
  codemodeGuide: { enabled: false },
  modelFallback: { enabled: true },
  idleCompact: { enabled: true, minTokens: 200_000, minCacheTtlSeconds: 1800 },
  bashOutput: { enabled: true },
  editDiff: { enabled: true },
  autocomplete: { enabled: false },
  levels: {}
});

/** Sub-features listed in /utils; each id is a key of Config with an `enabled` flag. */
export const FEATURES = [
  { id: "compact", label: "compact", description: "Replace Pi's compaction prompt. Summarizes with compact.model (provider/id) if set, else the session model." },
  { id: "codemodeGuide", label: "codemode-guide", description: "Add rules to the codemode tool's prompt guidelines: name MCP tools, verify paths, keep store() small, isolate calls, fix errors, never write back a truncated read." },
  {
    id: "modelFallback",
    label: "model-fallback",
    description:
      "When a turn fails on a transient model error (rate limit, quota, overload, 5xx, connection), switch to the next available model of the levels listing the current one and run the turn again. On by default."
  },
  {
    id: "idleCompact",
    label: "idle-compact",
    description:
      "Compact a session that sits idle with a large context shortly before its prompt cache expires, so the next" +
        " message sends a summary. Needs idleCompact.minTokens context tokens (200000) and a cache lifetime of" +
        " idleCompact.minCacheTtlSeconds (1800). On by default."
  },
  {
    id: "bashOutput",
    label: "bash-output",
    description:
      "When bash output is truncated, show the model its first third and last two thirds, cut on line boundaries, with the full-output file and how to search it. Collapse progress-bar frames (text before a carriage return). On by default."
  },
  { id: "editDiff", label: "edit-diff", description: "Show the model a successful edit's changed lines with line numbers, up to 3000 characters. On by default." },
  {
    id: "autocomplete",
    label: "autocomplete",
    description:
      "While you type a message, suggest how it goes on in dim text; tab takes it. Each pause in typing sends what you typed and the last messages to autocomplete.model (provider/id), else a model of the easy level, else the session model."
  },
] as const satisfies ReadonlyArray<{ id: FeatureId; label: string; description: string }>;

const isModel = (spec: string) => !/\s/.test(spec) && parseModel(spec) !== undefined;

/** A missing file is the defaults; anything malformed throws, so a bad file is never overwritten. */
export function readConfig(file: string): Config {
  const parsed = readJsonObject(file);
  if (!parsed) return defaults();
  const { compact, codemodeGuide, modelFallback, idleCompact, bashOutput, editDiff, autocomplete, levels } = parsed as {
    autocomplete?: unknown;
    compact?: unknown;
    codemodeGuide?: unknown;
    modelFallback?: unknown;
    idleCompact?: unknown;
    bashOutput?: unknown;
    editDiff?: unknown;
    levels?: unknown
  };
  const result = defaults();
  result.levels = parseLevels(levels, file);
  for (const [key, value] of [["compact", compact], ["autocomplete", autocomplete]] as const) {
    if (value === undefined) continue;
    const { enabled, model } = featureObject(value, key, file) as { enabled?: unknown; model?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`${key}.enabled in ${file} must be true or false`);
    if (model !== undefined && (typeof model !== "string" || !isModel(model))) throw new Error(`${key}.model in ${file} must be "provider/id"`);
    result[key] = { enabled: enabled ?? false, ...(model !== undefined ? { model } : {}) };
  }
  for (const [key, value] of [["codemodeGuide", codemodeGuide], ["modelFallback", modelFallback], ["bashOutput", bashOutput], ["editDiff", editDiff]] as const) {
    if (value === undefined) continue;
    const { enabled } = featureObject(value, key, file) as { enabled?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`${key}.enabled in ${file} must be true or false`);
    if (enabled !== undefined) result[key] = { enabled };
  }
  if (idleCompact !== undefined) {
    const { enabled, minTokens, minCacheTtlSeconds } = featureObject(idleCompact, "idleCompact", file) as { enabled?: unknown; minTokens?: unknown; minCacheTtlSeconds?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`idleCompact.enabled in ${file} must be true or false`);
    for (const [key, value] of [["minTokens", minTokens], ["minCacheTtlSeconds", minCacheTtlSeconds]] as const) {
      if (value !== undefined && !(Number.isSafeInteger(value) && (value as number) > 0)) throw new Error(`idleCompact.${key} in ${file} must be a positive integer`);
    }
    result.idleCompact = { enabled: enabled ?? true, minTokens: (minTokens as number | undefined) ?? result.idleCompact.minTokens, minCacheTtlSeconds: (minCacheTtlSeconds as number | undefined) ?? result.idleCompact.minCacheTtlSeconds };
  }
  return result;
}

function featureObject(value: unknown, key: string, file: string): object {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${key} in ${file} must be an object`);
  return value;
}

/** Turns one feature on or off in the file: its parsed content is written back with only `<id>.enabled` changed, so keys this version does not know stay. */
export function writeEnabled(file: string, id: FeatureId, enabled: boolean) {
  updateJsonObject(file, (raw) => {
    const feature = raw[id];
    raw[id] = { ...(feature && typeof feature === "object" && !Array.isArray(feature) ? feature : {}), enabled };
  });
}

/** Sets one level's models in the file, only `levels.<level>` changing; an empty list removes the level, and the last one removes `levels`. */
export function writeLevel(file: string, level: TaskLevel, entries: LevelEntry[]) {
  updateJsonObject(file, (raw) => {
    const levels = raw.levels && typeof raw.levels === "object" && !Array.isArray(raw.levels) ? { ...(raw.levels as Record<string, unknown>) } : {};
    if (entries.length) levels[level] = entries; else delete levels[level];
    if (Object.keys(levels).length) raw.levels = levels; else delete raw.levels;
  });
}
