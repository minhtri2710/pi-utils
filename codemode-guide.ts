import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { registerWorkerExtension } from "@minhtri2710/pi-durable-shared/worker-extensions";
import type { Config } from "./config.ts";

/** Largest value store() accepts, in characters. */
const STORE_LIMIT = 262144;

export const CODEMODE_GUIDELINES: string[] = [
  "MCP tools are flat: tools.mcp__<server>__<tool>, with each character not valid in a JavaScript identifier replaced by _ (mcp__dev-radius__search is tools.mcp__dev_radius__search).",
  "When unsure a path exists, find it (find or grep) first instead of guessing file names.",
  `Use store() only for small state (at most ${STORE_LIMIT} characters per value); keep large data in files or in the script.`,
  "Wrap independent calls in Promise.allSettled so one failure does not discard the other results.",
  "When a script fails, read the error message and change the script to fix it; never retry the same script unchanged.",
  "read shows at most 2000 lines or 50KB of a file, so its result is not always the whole file: never write it back. Change files with edit, or with node and fs through bash; page with offset and limit to view more.",
  "The sandbox has no setTimeout: to wait, run sleep through bash. For multiline text, backticks or complex regex, use tools.write or a single-quoted heredoc (<<'EOF') instead of inlining it in a shell string.",
];

/** Adds the rules to the codemode entry, in place; rules already there are skipped. */
export function addCodemodeGuidelines(toolGuidelines: Record<string, string[]>) {
  const rules = (toolGuidelines.codemode ??= []);
  for (const rule of CODEMODE_GUIDELINES) if (!rules.includes(rule)) rules.push(rule);
}

type Section = { key: string; render: (input: { agent: { tools: readonly { name: string }[] } }) => string | undefined };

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

/** Puts the guide into the registry of worker extensions. */
export function registerWorkerCodemodeGuide(enabled: () => boolean) {
  return registerWorkerExtension(defineExtension({ name: WORKER_EXTENSION_NAME, sections: [codemodeGuideSection(enabled)] }) as Extension<ToolRegistration>);
}
