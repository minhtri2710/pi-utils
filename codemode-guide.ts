import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.ts";

/** Largest value store() accepts, in characters. */
const STORE_LIMIT = 262144;

export const CODEMODE_GUIDELINES: string[] = [
  "Look up a tool before calling it: use searchTools(query), describeNamespace(name) or ALL_TOOLS to get the exact name and arguments. MCP tools are flat: tools.mcp__<server>__<tool>.",
  "When unsure a path exists, find it (find or grep) first instead of guessing file names.",
  `Use store() only for small state (at most ${STORE_LIMIT} characters per value); keep large data in files or in the script.`,
  "Wrap independent calls in Promise.allSettled so one failure does not discard the other results.",
  "When a script fails, read the error message and change the script to fix it; never retry the same script unchanged.",
  "read shows at most 2000 lines or 50KB of a file, so its result is not always the whole file: never write it back. Change files with edit, or with node and fs through bash; page with offset and limit to view more.",
];

/** Adds the rules to the codemode entry, in place; rules already there are skipped. */
export function addCodemodeGuidelines(toolGuidelines: Record<string, string[]>) {
  const rules = (toolGuidelines.codemode ??= []);
  for (const rule of CODEMODE_GUIDELINES) if (!rules.includes(rule)) rules.push(rule);
}

type Tool = { name: string };
type SectionInput = { agent: { tools: Tool[] } };
type Section = { key: string; render: (input: SectionInput, context?: unknown) => string | undefined };
export type WorkerExtension = { name: string; sections?: readonly Section[]; hooks?: readonly unknown[] };

const WORKER_EXTENSIONS = Symbol.for("pi-durable-shared.worker-extensions");
const WORKER_EXTENSION_NAME = "workers.ext.pi-utils-codemode-guide";

/** The rules as a prompt section for durable workers: rendered only while the request offers the codemode tool. */
export function codemodeGuideSection(enabled: () => boolean): Section {
  return {
    key: "codemode_guidelines",
    render: (input) => enabled() && input.agent.tools.some((t) => t.name === "codemode") ? CODEMODE_GUIDELINES.map((r) => `- ${r}`).join("\n") : undefined,
  };
}

/** Pi renders toolGuidelines.codemode only while the codemode tool is selected, so no tool check is needed here. */
export function registerCodemodeGuide(pi: ExtensionAPI, getConfig: (ctx?: ExtensionContext) => Config) {
  pi.on("before_agent_start", async (event, ctx) => {
    if (!getConfig(ctx).codemodeGuide.enabled) return;
    addCodemodeGuidelines(event.systemPromptOptions.toolGuidelines);
  });
}

/** Puts an extension into the registry of worker extensions, keeping the other entries. Returns a function that removes the entry, unless another object has replaced it since. */
export function registerWorkerExtension(extension: WorkerExtension) {
  // shortcut: the Symbol key and the "workers.ext." prefix are pi-durable-shared internals; switch to its registerWorkerExtension if pi-utils ever depends on pi-durable-shared.
  const g = globalThis as Record<symbol, unknown>;
  const registry = (g[WORKER_EXTENSIONS] ??= new Map<string, WorkerExtension>()) as Map<string, WorkerExtension>;
  registry.set(extension.name, extension);
  return () => { if (registry.get(extension.name) === extension) registry.delete(extension.name); };
}

/** Puts the guide into the registry of worker extensions. */
export function registerWorkerCodemodeGuide(enabled: () => boolean) {
  return registerWorkerExtension({ name: WORKER_EXTENSION_NAME, sections: [codemodeGuideSection(enabled)] });
}
