import { readJsonObject, updateJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { parsePresets, type LevelEntry, type PresetsConfig, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";

export const CONFIG_FILE = "pi-utils.json";

/** `model` is "provider/id"; unset means the session's own model, for autocomplete the easy level's model first. `presets` hold the task difficulty levels the delegation tools read, one of them active; none by default. */
export type Config = {
  compact: { enabled: boolean; model?: string };
  codemodeGuide: { enabled: boolean };
  modelFallback: { enabled: boolean };
  idleCompact: { enabled: boolean; minTokens: number; minCacheTtlSeconds: number };
  bashOutput: { enabled: boolean };
  editDiff: { enabled: boolean };
  autocomplete: { enabled: boolean; model?: string };
  presets: PresetsConfig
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
  presets: { presets: [] }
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
  const { compact, codemodeGuide, modelFallback, idleCompact, bashOutput, editDiff, autocomplete, presets, activePreset } = parsed as {
    autocomplete?: unknown;
    compact?: unknown;
    codemodeGuide?: unknown;
    modelFallback?: unknown;
    idleCompact?: unknown;
    bashOutput?: unknown;
    editDiff?: unknown;
    presets?: unknown;
    activePreset?: unknown
  };
  const result = defaults();
  result.presets = parsePresets(presets, activePreset, file);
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

/** A preset as the file holds it: keys this version does not know stay on it. */
type StoredPreset = { name: string; levels?: Partial<Record<TaskLevel, unknown>> };
export type PresetsDraft = { presets: StoredPreset[]; active: string | undefined };

/**
 * Applies `change` to the file's presets and writes them back, every other key kept. The file is checked as it is now and
 * as it would be: when either fails, this throws and nothing is written.
 */
export function editPresets(file: string, change: (draft: PresetsDraft) => void) {
  updateJsonObject(file, (raw) => {
    parsePresets(raw.presets, raw.activePreset, file);
    const draft: PresetsDraft = { presets: ((raw.presets ?? []) as StoredPreset[]).map((preset) => ({ ...preset })), active: raw.activePreset as string | undefined };
    change(draft);
    parsePresets(draft.presets, draft.active, file);
    if (draft.presets.length) { raw.presets = draft.presets; raw.activePreset = draft.active; }
    else { delete raw.presets; delete raw.activePreset; }
  });
}

function presetAt({ presets }: PresetsDraft, name: string) {
  const at = presets.findIndex((preset) => preset.name === name);
  if (at < 0) throw new Error(`No preset named ${name}`);
  return at;
}

/** Appends an empty preset; the first one becomes active. */
export function addPreset(draft: PresetsDraft, name: string) {
  if (draft.presets.some((preset) => preset.name === name)) throw new Error(`A preset named ${name} already exists`);
  draft.presets.push({ name });
  draft.active ??= name;
}

/** Removes a preset; when it was the active one, the next in the list (the first after the last) becomes active. */
export function removePreset(draft: PresetsDraft, name: string) {
  const at = presetAt(draft, name);
  draft.presets.splice(at, 1);
  if (draft.active === name) draft.active = draft.presets[at % draft.presets.length]?.name;
}

export function usePreset(draft: PresetsDraft, name: string) {
  presetAt(draft, name);
  draft.active = name;
}

export function renamePreset(draft: PresetsDraft, name: string, next: string) {
  const at = presetAt(draft, name);
  if (next !== name && draft.presets.some((preset) => preset.name === next)) throw new Error(`A preset named ${next} already exists`);
  draft.presets[at] = { ...draft.presets[at]!, name: next };
  if (draft.active === name) draft.active = next;
}

/** Moves a preset one place up or down the borrowing order; the ends stay put. */
export function movePreset(draft: PresetsDraft, name: string, by: -1 | 1) {
  const from = presetAt(draft, name), to = from + by;
  if (to < 0 || to >= draft.presets.length) return;
  [draft.presets[from], draft.presets[to]] = [draft.presets[to]!, draft.presets[from]!];
}

/** Sets one level's models of a preset; an empty list removes the level, and the last one removes the preset's `levels`. */
export function setLevel(draft: PresetsDraft, name: string, level: TaskLevel, entries: LevelEntry[]) {
  const at = presetAt(draft, name), levels = { ...draft.presets[at]!.levels };
  if (entries.length) levels[level] = entries; else delete levels[level];
  const preset = { ...draft.presets[at]!, levels };
  if (!Object.keys(levels).length) delete (preset as StoredPreset).levels;
  draft.presets[at] = preset;
}
