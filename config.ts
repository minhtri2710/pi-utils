import { readJsonObject, updateJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { parseLevels, type LevelEntry, type LevelsConfig, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";

export const CONFIG_FILE = "pi-utils.json";

/** `model` is "provider/id"; unset means the session's own model. `levels` are the task difficulty levels the delegation tools read; none by default. */
export type Config = { compact: { enabled: boolean; model?: string }; codemodeGuide: { enabled: boolean }; modelFallback: { enabled: boolean }; levels: LevelsConfig };
export type FeatureId = "compact" | "codemodeGuide" | "modelFallback";
export const defaults = (): Config => ({ compact: { enabled: false }, codemodeGuide: { enabled: false }, modelFallback: { enabled: true }, levels: {} });

/** Sub-features listed in /utils; each id is a key of Config with an `enabled` flag. */
export const FEATURES = [
  { id: "compact", label: "compact", description: "Replace Pi's compaction prompt. Summarizes with compact.model (provider/id) if set, else the session model." },
  { id: "codemodeGuide", label: "codemode-guide", description: "Add rules to the codemode tool's prompt guidelines: name MCP tools, verify paths, keep store() small, isolate calls, fix errors, never write back a truncated read." },
  { id: "modelFallback", label: "model-fallback", description: "When a turn fails on a transient model error (rate limit, quota, overload, 5xx, connection), switch to the next available model of the levels listing the current one and run the turn again. On by default." },
] as const satisfies ReadonlyArray<{ id: FeatureId; label: string; description: string }>;

const isModel = (spec: string) => !/\s/.test(spec) && parseModel(spec) !== undefined;

/** A missing file is the defaults; anything malformed throws, so a bad file is never overwritten. */
export function readConfig(file: string): Config {
  const parsed = readJsonObject(file);
  if (!parsed) return defaults();
  const { compact, codemodeGuide, modelFallback, levels } = parsed as { compact?: unknown; codemodeGuide?: unknown; modelFallback?: unknown; levels?: unknown };
  const result = defaults();
  result.levels = parseLevels(levels, file);
  if (compact !== undefined) {
    const { enabled, model } = featureObject(compact, "compact", file) as { enabled?: unknown; model?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`compact.enabled in ${file} must be true or false`);
    if (model !== undefined && (typeof model !== "string" || !isModel(model))) throw new Error(`compact.model in ${file} must be "provider/id"`);
    result.compact = { enabled: enabled ?? false, ...(model !== undefined ? { model } : {}) };
  }
  if (codemodeGuide !== undefined) {
    const { enabled } = featureObject(codemodeGuide, "codemodeGuide", file) as { enabled?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`codemodeGuide.enabled in ${file} must be true or false`);
    result.codemodeGuide = { enabled: enabled ?? false };
  }
  if (modelFallback !== undefined) {
    const { enabled } = featureObject(modelFallback, "modelFallback", file) as { enabled?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`modelFallback.enabled in ${file} must be true or false`);
    result.modelFallback = { enabled: enabled ?? true };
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
