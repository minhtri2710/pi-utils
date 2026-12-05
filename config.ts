import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CONFIG_FILE = "pi-utils.json";

/** `model` is "provider/id"; unset means the session's own model. */
export type Config = { compact: { enabled: boolean; model?: string }; codemodeGuide: { enabled: boolean } };
export const defaults = (): Config => ({ compact: { enabled: false }, codemodeGuide: { enabled: false } });

/** Sub-features listed in /utils; each id is a key of Config with an `enabled` flag. */
export const FEATURES = [
  { id: "compact", label: "compact", description: "Replace Pi's compaction prompt. Summarizes with compact.model (provider/id) if set, else the session model." },
  { id: "codemodeGuide", label: "codemode-guide", description: "Add rules to the codemode tool's prompt guidelines: look up tool names, verify paths, keep store() small, isolate calls, fix errors, never write back a truncated read." },
] as const satisfies ReadonlyArray<{ id: keyof Config; label: string; description: string }>;

const MODEL = /^[^/\s]+\/\S+$/;

/** The file's JSON object; a parse error names the file, so the user knows which one to fix. */
function parseObject(text: string, file: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) { throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

/** A missing file is the defaults; anything malformed throws, so a bad file is never overwritten. */
export function readConfig(file: string): Config {
  let text: string;
  try { text = readFileSync(file, "utf8").replace(/^\uFEFF/, ""); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults();
    throw error;
  }
  const parsed = parseObject(text, file);
  const { compact, codemodeGuide } = parsed as { compact?: unknown; codemodeGuide?: unknown };
  const result = defaults();
  if (compact !== undefined) {
    const { enabled, model } = featureObject(compact, "compact", file) as { enabled?: unknown; model?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`compact.enabled in ${file} must be true or false`);
    if (model !== undefined && (typeof model !== "string" || !MODEL.test(model))) throw new Error(`compact.model in ${file} must be "provider/id"`);
    result.compact = { enabled: enabled ?? false, ...(model !== undefined ? { model } : {}) };
  }
  if (codemodeGuide !== undefined) {
    const { enabled } = featureObject(codemodeGuide, "codemodeGuide", file) as { enabled?: unknown };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`codemodeGuide.enabled in ${file} must be true or false`);
    result.codemodeGuide = { enabled: enabled ?? false };
  }
  return result;
}

function featureObject(value: unknown, key: string, file: string): object {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${key} in ${file} must be an object`);
  return value;
}

/**
 * Turns one feature on or off in the file: its parsed content is written back with only `<id>.enabled` changed, so keys
 * this version does not know stay and the file keeps its mode. Written beside the file and renamed over it, so a crash
 * or a second Pi never leaves half a file. Resolves symlinks first.
 */
export function writeEnabled(file: string, id: keyof Config, enabled: boolean) {
  let target = file, raw: Record<string, unknown> = {}, mode = 0o600;
  try {
    target = realpathSync(file);
    mode = statSync(target).mode & 0o777;
    raw = parseObject(readFileSync(target, "utf8").replace(/^\uFEFF/, ""), file);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const feature = raw[id];
  raw[id] = { ...(feature && typeof feature === "object" && !Array.isArray(feature) ? feature : {}), enabled };
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx", mode });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
