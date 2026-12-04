import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CONFIG_FILE = "pi-utils.json";

/** `model` is "provider/id"; unset means the session's own model. */
export type Config = { compact: { enabled: boolean; model?: string } };
export const defaults = (): Config => ({ compact: { enabled: false } });

/** Sub-features listed in /utils; each id is a key of Config with an `enabled` flag. */
export const FEATURES = [
  { id: "compact", label: "compact", description: "Replace Pi's compaction prompt. Summarizes with compact.model (provider/id) if set, else the session model." },
] as const satisfies ReadonlyArray<{ id: keyof Config; label: string; description: string }>;

const MODEL = /^[^/\s]+\/\S+$/;

/** A missing file is the defaults; anything malformed throws, so a bad file is never overwritten. */
export function readConfig(file: string): Config {
  let text: string;
  try { text = readFileSync(file, "utf8").replace(/^\uFEFF/, ""); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults();
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object`);
  const compact = (parsed as { compact?: unknown }).compact;
  if (compact === undefined) return defaults();
  if (!compact || typeof compact !== "object" || Array.isArray(compact)) throw new Error(`compact in ${file} must be an object`);
  const { enabled, model } = compact as { enabled?: unknown; model?: unknown };
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`compact.enabled in ${file} must be true or false`);
  if (model !== undefined && (typeof model !== "string" || !MODEL.test(model))) throw new Error(`compact.model in ${file} must be "provider/id"`);
  return { compact: { enabled: enabled ?? false, ...(model !== undefined ? { model } : {}) } };
}

/** Written beside the file and renamed over it, so a crash or a second Pi never leaves half a file. Resolves symlinks first. */
export function writeConfig(file: string, config: Config) {
  let target = file;
  try { target = realpathSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
