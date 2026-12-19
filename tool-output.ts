import { open } from "node:fs/promises";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, isBashToolResult, isEditToolResult, isReadToolResult, type ExtensionAPI, type ToolResultEvent } from "@earendil-works/pi-coding-agent";

export type ToolOutputConfig = { bashOutput: boolean; editDiff: boolean; imagePath: boolean };

/** Keeps each line's text after its last carriage return, so progress-bar frames leave only their final state; a CR before a line feed only ends the line. */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text.split("\n").map((line) => {
    const ended = line.replace(/\r+$/, "");
    return ended.slice(ended.lastIndexOf("\r") + 1);
  }).join("\n");
}

const countLineFeeds = (bytes: Buffer) => { let count = 0; for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) count++; return count; };

/**
 * The model's view of a truncated output of `size` bytes and `totalLines` lines: its first third and last two thirds of Pi's line and byte
 * budget, cut on line boundaries, around a marker that names the omitted lines and the full-output file. `head` is the file's first bytes
 * and `tail` its last bytes, the head at least its share of maxBytes and the tail one byte more, to see whether its window starts a line
 * (or each the whole file); they may overlap. Only a line longer than its share is
 * cut inside, at a character boundary. Carriage returns are collapsed in both parts.
 */
export function headTailView(head: Buffer, tail: Buffer, size: number, totalLines: number, path: string, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES): string {
  const headLines = Math.floor(maxLines / 3), headBytes = Math.floor(maxBytes / 3);
  const tailLines = maxLines - headLines, tailBytes = maxBytes - headBytes;
  const headWindow = Math.min(head.length, headBytes);
  let headEnd = 0;
  for (let i = head.indexOf(10), lines = 0; i !== -1 && i < headWindow && lines < headLines; i = head.indexOf(10, i + 1), lines++) headEnd = i + 1;
  if (headEnd === 0) { headEnd = headWindow; while (headEnd > 0 && (head[headEnd]! & 0xc0) === 0x80) headEnd--; }
  const tailOffset = size - tail.length;
  const windowStart = Math.max(0, tail.length - tailBytes);
  let tailStart = -1;
  // Walks back over whole lines from the end; the file's start is a line start too.
  for (let pos = tail.length - (tail[tail.length - 1] === 10 ? 1 : 0), lines = 1; lines <= tailLines; lines++) {
    const lineFeed = pos > 0 ? tail.lastIndexOf(10, pos - 1) : -1;
    if (lineFeed === -1 && tailOffset > 0) break;
    if (lineFeed + 1 < windowStart) break;
    tailStart = lineFeed + 1;
    if (lineFeed === -1) break;
    pos = lineFeed;
  }
  if (tailStart === -1) { tailStart = windowStart; while (tailStart < tail.length && (tail[tailStart]! & 0xc0) === 0x80) tailStart++; }
  const tailAt = Math.max(tailOffset + tailStart, headEnd);
  const headPart = head.subarray(0, headEnd), tailPart = tail.subarray(tailAt - tailOffset);
  const omittedBytes = tailAt - headEnd;
  if (omittedBytes <= 0) return collapseCarriageReturns(headPart.toString("utf8") + tailPart.toString("utf8"));
  const from = countLineFeeds(headPart) + 1;
  const tailFirst = totalLines - countLineFeeds(tailPart) - (tailPart.length && tailPart[tailPart.length - 1] !== 10 ? 1 : 0) + 1;
  const to = Math.max(from, tail[tailAt - tailOffset - 1] === 10 ? tailFirst - 1 : tailFirst);
  const count = to - from + 1;
  const where = from === to ? `line ${from}` : `lines ${from}-${to}`;
  const marker = `${headEnd > 0 && head[headEnd - 1] !== 10 ? "\n" : ""}[... ${count} line${count === 1 ? "" : "s"} omitted (${where}, ${formatSize(omittedBytes)}). Full output, ${totalLines} lines: ${path}. Search it with rg -n 'PATTERN' ${path}, or print a range with sed -n '${from},${Math.min(to, from + 99)}p' ${path} ...]\n`;
  return collapseCarriageReturns(headPart.toString("utf8")) + marker + collapseCarriageReturns(tailPart.toString("utf8"));
}

async function readAt(file: Awaited<ReturnType<typeof open>>, length: number, position: number) {
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await file.read(buf, total, length - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buf.subarray(0, total);
}

/** Reads the ends of a full-output file that `headTailView` needs: the head with a few bytes more, to see where a character ends, and the tail with one more. */
export async function readHeadTailView(path: string, totalLines: number) {
  const file = await open(path, "r");
  try {
    let size = (await file.stat()).size;
    const headBytes = Math.floor(DEFAULT_MAX_BYTES / 3);
    const maxHead = headBytes + 4;
    const maxTail = DEFAULT_MAX_BYTES - headBytes + 1;
    const headLen = Math.min(size, maxHead);
    const tailLen = Math.min(size, maxTail);
    let head = await readAt(file, headLen, 0);
    if (head.length < headLen) {
      size = head.length;
      const tail = head.subarray(Math.max(0, head.length - maxTail));
      return headTailView(head, tail, size, totalLines, path);
    }
    const tailStart = size - tailLen;
    let tail = await readAt(file, tailLen, tailStart);
    if (tail.length < tailLen) {
      if (tail.length > 0) {
        size = tailStart + tail.length;
        head = tailStart === 0 ? tail.subarray(0, Math.min(tail.length, maxHead)) : head.subarray(0, Math.min(head.length, size));
      } else {
        size = (await file.stat()).size;
        const retryLen = Math.min(size, maxTail);
        const retryStart = size - retryLen;
        tail = await readAt(file, retryLen, retryStart);
        if (tail.length === 0 && retryLen > 0) {
          size = 0;
          head = Buffer.alloc(0);
        } else if (retryStart === 0) {
          size = tail.length;
          head = tail.subarray(0, Math.min(tail.length, maxHead));
        } else {
          if (tail.length < retryLen) size = retryStart + tail.length;
          head = head.subarray(0, Math.min(head.length, size));
        }
      }
    }
    return headTailView(head, tail, size, totalLines, path);
  } finally { await file.close(); }
}

export const EDIT_DIFF_MAX_CHARS = 3000;

/** The edit's message followed by its diff, cut on a line boundary at `max` characters with a marker. */
export function withEditDiff(text: string, diff: string, max = EDIT_DIFF_MAX_CHARS) {
  if (!diff) return text;
  if (diff.length <= max) return `${text}\n\n${diff}`;
  const cut = diff.lastIndexOf("\n", max);
  const shown = diff.slice(0, cut > 0 ? cut : max);
  const total = diff.split("\n").length;
  return `${text}\n\n${shown}\n[... diff cut at ${shown.split("\n").length} of ${total} lines; read the file to see the rest]`;
}

const IMAGE_NOTE = "Read image file [";

/** Pi's image note with the file path in it: "Read image file <path> [mime]". Other text is returned as it is. */
export function imageNote(text: string, path: string) {
  return text.startsWith(IMAGE_NOTE) ? `Read image file ${path} [${text.slice(IMAGE_NOTE.length)}` : text;
}

type Patch = { content: ToolResultEvent["content"]; structuredContent?: ToolResultEvent["structuredContent"] };
type BashOutput = { output: string; exit_code: number; [key: string]: unknown };

const replaceText = (content: ToolResultEvent["content"], text: string) => {
  const at = content.findIndex((block) => block.type === "text");
  return at < 0 ? content : content.map((block, index) => index === at ? { type: "text" as const, text } : block);
};
const firstText = (content: ToolResultEvent["content"]) => content.find((block) => block.type === "text")?.text;

/**
 * The bash result with carriage returns collapsed, and a truncated output shown as head and tail of its full-output file. Only the model's
 * text changes: structuredContent, which scripts receive as data, is passed back as Pi made it.
 */
export async function bashPatch(event: ToolResultEvent): Promise<Patch | undefined> {
  if (!isBashToolResult(event)) return undefined;
  const text = firstText(event.content);
  if (text === undefined) return undefined;
  const structured = event.structuredContent as BashOutput | undefined;
  const truncation = event.details?.truncation, path = event.details?.fullOutputPath;
  let next = collapseCarriageReturns(text);
  // Pi's text is the output's tail, its marker and the exit status; rebuilt from the full output, the status comes from structuredContent.
  if (truncation?.truncated && path && typeof structured?.exit_code === "number") {
    try {
      const view = await readHeadTailView(path, truncation.totalLines);
      const body = view.endsWith("\n") ? view.slice(0, -1) : view;
      next = structured.exit_code === 0 ? body : `${body}\n\nCommand exited with code ${structured.exit_code}`;
    } catch { /* The file is gone or unreadable: Pi's tail stays. */ }
  }
  if (next === text) return undefined;
  return { content: replaceText(event.content, next), ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}) };
}

/** A successful edit's text with Pi's diff of it appended. Edit has no structuredContent. */
export function editPatch(event: ToolResultEvent): Patch | undefined {
  if (!isEditToolResult(event) || event.isError || !event.details?.diff) return undefined;
  const text = firstText(event.content);
  return text === undefined ? undefined : { content: replaceText(event.content, withEditDiff(text, event.details.diff)) };
}

/** An image read's note naming the file, in the content and in structuredContent's `note` (or its text, when the image could not be processed). */
export function imagePatch(event: ToolResultEvent): Patch | undefined {
  if (!isReadToolResult(event) || typeof event.input.path !== "string") return undefined;
  const text = firstText(event.content);
  if (text === undefined || !text.startsWith(IMAGE_NOTE)) return undefined;
  const note = imageNote(text, event.input.path);
  const structured = event.structuredContent;
  const nextStructured = typeof structured === "string" ? note : structured && typeof structured === "object" && !Array.isArray(structured) && "note" in structured ? { ...structured, note } : structured;
  return { content: replaceText(event.content, note), ...(nextStructured !== undefined ? { structuredContent: nextStructured } : {}) };
}

/** One tool_result handler for the three features, each read from the config at the time of the result. */
export function registerToolOutput(pi: ExtensionAPI, getConfig: () => ToolOutputConfig) {
  pi.on("tool_result", async (event) => {
    const config = getConfig();
    if (config.bashOutput && event.toolName === "bash") return bashPatch(event);
    if (config.editDiff && event.toolName === "edit") return editPatch(event);
    if (config.imagePath && event.toolName === "read") return imagePatch(event);
    return undefined;
  });
}
