import { createReadToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readDescription } from "@minhtri2710/pi-durable-shared/read-description";

/** Pi's read tool with the description `readDescription` gives; execution, renderers, output schema, prompt snippet and guidelines are Pi's own. */
export function createReadOverride(cwd: string, autoResizeImages: boolean) {
  const read = createReadToolDefinition(cwd, { autoResizeImages });
  return { ...read, description: readDescription(read.description) };
}

/**
 * Always on: Devin's content filter rejects a system prompt holding Pi's read description, which the codemode section
 * repeats. Called at each session start, for the session's cwd and image setting as Pi builds its own read; replacing
 * a built-in after startup leaves the active tool set as it was. Skips when read is absent or already overridden by
 * another extension (e.g. an SSH read override).
 */
export function registerReadDescription(pi: ExtensionAPI, ctx: ExtensionContext, ownSourcePath?: string): string | undefined {
  const current = pi.getAllTools().find((tool) => tool.name === "read");
  if (!current) return undefined;
  if (current.sourceInfo.source !== "builtin" && current.sourceInfo.path !== ownSourcePath) return undefined;
  pi.registerTool(createReadOverride(ctx.cwd, pi.getSettings().images?.autoResize ?? true));
  return pi.getAllTools().find((tool) => tool.name === "read")?.sourceInfo.path;
}
