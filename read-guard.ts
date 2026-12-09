import { isReadToolResult, type ExtensionAPI, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { defineExtension, hook, ToolTask, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { registerWorkerExtension } from "@minhtri2710/pi-durable-shared/worker-extensions";

/** What a script gets instead of a truncated read: an error, so the cut text is never taken for the whole file. */
export function truncatedReadMessage(path: unknown, lines: number, bytes: number) {
  return `read cut ${String(path)} at ${lines} lines/${bytes} bytes, so its text is not the whole file. To change the file use edit, or node with fs through bash; to view more, page with offset and limit.`;
}

/** An error result for a read that a script issued and that came back truncated; undefined for anything else. */
export function truncatedReadError(event: ToolResultEvent) {
  if (!isReadToolResult(event) || !event.parentToolCallId) return undefined;
  const truncation = event.details?.truncation;
  if (!truncation?.truncated) return undefined;
  return { isError: true, content: [{ type: "text" as const, text: truncatedReadMessage(event.input.path, truncation.maxLines, truncation.maxBytes) }] };
}

const WORKER_EXTENSION_NAME = "workers.ext.pi-utils-read-guard";

/** The worker's side of the guard: a nested read that came back truncated is an error with no structuredOutput, so the script's call rejects. */
export function createReadGuardExtension() {
  return defineExtension({
    name: WORKER_EXTENSION_NAME,
    hooks: [hook(ToolTask, {
      afterTool: (call, result) => {
        const truncation = (result.details as { truncation?: { truncated?: boolean; maxLines: number; maxBytes: number } } | undefined)?.truncation;
        if (call.name !== "read" || !call.parent || !truncation?.truncated) return undefined;
        return { isError: true, output: [{ type: "text", text: truncatedReadMessage(call.arguments.path, truncation.maxLines, truncation.maxBytes) }] };
      },
    })],
  });
}

/** Offers the worker guard to durable workers; always on. Returns the function that withdraws it. */
export function registerWorkerReadGuard() {
  return registerWorkerExtension(createReadGuardExtension() as Extension<ToolRegistration>);
}

/** Always on: a script that writes a truncated read back over its file would destroy the rest of it. */
export function registerReadGuard(pi: ExtensionAPI) {
  pi.on("tool_result", async (event) => truncatedReadError(event));
}
