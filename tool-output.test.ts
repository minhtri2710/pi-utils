import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBashToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./config.ts";
import { collapseCarriageReturns, EDIT_DIFF_MAX_CHARS, headTailView, imageNote, registerToolOutput, withEditDiff, type ToolOutputConfig } from "./tool-output.ts";

const view = (text: string, totalLines: number, maxLines = 30, maxBytes = 300) => {
  const all = Buffer.from(text);
  return headTailView(all.subarray(0, Math.floor(maxBytes / 3) + 4), all.subarray(Math.max(0, all.length - (maxBytes - Math.floor(maxBytes / 3)) - 1)), all.length, totalLines, "/tmp/full.log", maxLines, maxBytes);
};
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

test("carriage returns keep each line's last frame, and CRLF only ends a line", () => {
  assert.equal(collapseCarriageReturns("10%\r50%\r100%\ndone\r\nnext\r\n"), "100%\ndone\nnext\n");
  assert.equal(collapseCarriageReturns("a\r\r\nb\rc"), "a\nc");
  assert.equal(collapseCarriageReturns("plain\n"), "plain\n");
});

test("head and tail: a third and two thirds of the line budget, on line boundaries, with the omitted range and the file", () => {
  const out = view(numbered(100), 100);
  const lines = out.split("\n");
  assert.deepEqual(lines.slice(0, 10), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`));
  assert.match(lines[10]!, /^\[\.\.\. 70 lines omitted \(lines 11-80, .*\)\. Full output, 100 lines: \/tmp\/full\.log\. Search it with rg -n .*sed -n '11,80p' \/tmp\/full\.log \.\.\.\]$/);
  assert.deepEqual(lines.slice(11, -1), Array.from({ length: 20 }, (_, i) => `line ${i + 81}`));
});

test("head and tail: the byte budget cuts on line boundaries too", () => {
  const long = Array.from({ length: 40 }, (_, i) => `${String(i + 1).padStart(2, "0")} ${"x".repeat(37)}`).join("\n") + "\n";
  const out = view(long, 40, 2000);
  const shown = out.split("\n").filter((line) => !line.startsWith("[..."));
  for (const line of shown.slice(0, -1)) assert.equal(line.length, 40, line);
  assert.ok(Buffer.byteLength(out) - out.split("\n").find((l) => l.startsWith("[..."))!.length <= 300);
  assert.match(out, /^01 x+\n02 x+\n\[\.\.\. 34 lines omitted \(lines 3-36,[^\n]*\]\n37 x+\n38 x+\n39 x+\n40 x+\n$/, "41-byte lines: 2 fit the 100-byte head, 4 the 200-byte tail");
});

test("head and tail: one huge line is cut inside at character boundaries, and the marker names that line", () => {
  const out = view("é".repeat(1000), 1);
  const [head, marker, tail] = out.split("\n");
  assert.equal(head, "é".repeat(50));
  assert.match(marker!, /^\[\.\.\. 1 line omitted \(line 1, /);
  assert.equal(tail, "é".repeat(100));
});

test("head and tail: frames in both parts collapse", () => {
  const text = "a\rA\n" + numbered(100) + "b\rB\n";
  const out = view(text, 102);
  assert.ok(out.startsWith("A\nline 1\n"));
  assert.ok(out.endsWith("line 100\nB\n"));
});

test("edit diff: appended in full under the cap, cut on a line with a marker over it", () => {
  assert.equal(withEditDiff("ok.", "-1 a\n+1 b"), "ok.\n\n-1 a\n+1 b");
  assert.equal(withEditDiff("ok.", ""), "ok.");
  const diff = Array.from({ length: 200 }, (_, i) => `+${String(i + 1).padStart(3)} ${"y".repeat(30)}`).join("\n");
  const out = withEditDiff("ok.", diff);
  assert.ok(out.length <= "ok.\n\n".length + EDIT_DIFF_MAX_CHARS + 100);
  assert.match(out, /\+ {2}1 y+\n[\s\S]*\n\[\.\.\. diff cut at \d+ of 200 lines; read the file to see the rest\]$/);
});

test("image note: names the path and keeps the mime type and hints", () => {
  assert.equal(imageNote("Read image file [image/png]\nResized to 800x600", "shots/a.png"), "Read image file shots/a.png [image/png]\nResized to 800x600");
  assert.equal(imageNote("some text", "a.png"), "some text");
});

function handler(config: Partial<ToolOutputConfig> = {}) {
  let fn: Function | undefined;
  registerToolOutput({ on: (_name: string, f: Function) => { fn = f; } } as never, () => ({ bashOutput: true, editDiff: true, imagePath: true, ...config }));
  return (event: Record<string, unknown>) => fn!({ type: "tool_result", toolCallId: "c", input: {}, isError: false, ...event } as unknown as ToolResultEvent);
}

test("bash: a real truncated result shows head and tail of its file, the exit status, and keeps structuredContent as Pi made it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-bash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bash = createBashToolDefinition(dir);
  const result = await bash.execute("c", { command: "seq 1 5000; printf 'x\\ry\\n'; exit 3" }, undefined, undefined, undefined as never);
  assert.equal(result.details?.truncation?.truncated, true);
  const patched = await handler()({ toolName: "bash", input: { command: "seq" }, ...result, isError: true });
  const text: string = patched.content[0].text;
  assert.ok(text.startsWith("1\n2\n"));
  assert.match(text, new RegExp(`\\n666\\n\\[\\.\\.\\. 3001 lines omitted \\(lines 667-3667, .*Full output, 5001 lines: ${result.details!.fullOutputPath!.replace(/[.]/g, "\\.")}`));
  assert.ok(text.endsWith("\n5000\ny\n\nCommand exited with code 3"));
  assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES + 4 && Buffer.byteLength(text) <= DEFAULT_MAX_BYTES + 400);
  assert.deepEqual(patched.structuredContent, result.structuredContent);
  assert.match((result.structuredContent as { output: string }).output, /x\ry/, "scripts get the raw output");
});

test("bash: a short result only collapses frames; with nothing to change, or the feature off, the handler returns nothing", async () => {
  const structuredContent = { output: "a\rb\n", truncated: false, exit_code: 0, wall_time_seconds: 0 };
  const event = { toolName: "bash", content: [{ type: "text", text: "a\rb\n" }], details: undefined, structuredContent };
  assert.deepEqual(await handler()(event), { content: [{ type: "text", text: "b\n" }], structuredContent });
  assert.equal(await handler()({ ...event, content: [{ type: "text", text: "b\n" }] }), undefined);
  assert.equal(await handler({ bashOutput: false })(event), undefined);
});

test("edit and read: the diff and the path reach the model's text; scripts' read output names the path too; off leaves them", async () => {
  const edit = { toolName: "edit", content: [{ type: "text", text: "Successfully replaced 1 block(s) in a.ts." }], details: { diff: "-1 a\n+1 b", patch: "" } };
  assert.equal((await handler()(edit)).content[0].text, "Successfully replaced 1 block(s) in a.ts.\n\n-1 a\n+1 b");
  assert.equal(await handler()({ ...edit, isError: true }), undefined);
  assert.equal(await handler({ editDiff: false })(edit), undefined);
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const read = { toolName: "read", input: { path: "a.png" }, content: [{ type: "text", text: "Read image file [image/png]" }, image], details: undefined, structuredContent: { type: "image", data: "AAAA", mimeType: "image/png", note: "Read image file [image/png]" } };
  const patched = await handler()(read);
  assert.deepEqual(patched, { content: [{ type: "text", text: "Read image file a.png [image/png]" }, image], structuredContent: { ...read.structuredContent, note: "Read image file a.png [image/png]" } });
  assert.equal(await handler()({ ...read, content: [{ type: "text", text: "text file" }], structuredContent: "text file" }), undefined);
  assert.equal(await handler({ imagePath: false })(read), undefined);
});

test("readConfig: bash-output, edit-diff and image-path are on by default, and a non-boolean throws", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "pi-utils.json");
  const config = readConfig(file);
  assert.deepEqual([config.bashOutput, config.editDiff, config.imagePath], [{ enabled: true }, { enabled: true }, { enabled: true }]);
  writeFileSync(file, JSON.stringify({ bashOutput: { enabled: false }, editDiff: {} }));
  assert.deepEqual([readConfig(file).bashOutput, readConfig(file).editDiff], [{ enabled: false }, { enabled: true }]);
  for (const key of ["bashOutput", "editDiff", "imagePath"]) {
    writeFileSync(file, JSON.stringify({ [key]: { enabled: "yes" } }));
    assert.throws(() => readConfig(file), new RegExp(`${key}\\.enabled`));
    writeFileSync(file, JSON.stringify({ [key]: true }));
    assert.throws(() => readConfig(file), new RegExp(`${key} .* must be an object`));
  }
});

test("readHeadTailView handles short reads and shrinking files without emitting NUL bytes", async (t) => {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const origOpen = fsp.open;
  t.after(() => { fsp.open = origOpen; syncBuiltinESMExports(); });

  const { readHeadTailView } = await import("./tool-output.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-short-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const content = numbered(2000);
  const path = join(dir, "out.log");
  writeFileSync(path, content);

  // Case 1: short reads return at most 100 bytes per call.
  fsp.open = async (...args: any[]) => {
    const handle = await origOpen(...args);
    const origRead = handle.read.bind(handle);
    handle.read = async (buf: Buffer, offset: number, length: number, position: number) =>
      origRead(buf, offset, Math.min(length, 100), position);
    return handle;
  };
  syncBuiltinESMExports();
  const shortOut = await readHeadTailView(path, 2000);
  assert.equal(shortOut.includes("\0"), false);
  assert.ok(shortOut.startsWith("line 1\n"));
  assert.ok(shortOut.endsWith("line 2000\n"));

  // Case 2: file shrinks between stat() and tail read (partial tail EOF).
  const fullBytes = Buffer.byteLength(content);
  fsp.open = async (...args: any[]) => {
    const handle = await origOpen(...args);
    const origStat = handle.stat.bind(handle);
    const origRead = handle.read.bind(handle);
    handle.stat = async () => ({ ...(await origStat()), size: fullBytes + 2000 });
    handle.read = async (buf: Buffer, offset: number, length: number, position: number) =>
      origRead(buf, offset, length, position);
    return handle;
  };
  syncBuiltinESMExports();
  const shrunkOut = await readHeadTailView(path, 2000);
  assert.equal(shrunkOut.includes("\0"), false);
  assert.ok(shrunkOut.startsWith("line 1\n"));
  assert.ok(shrunkOut.endsWith("line 2000\n"));

  // Case 3: file shrinks below headLen before head read.
  const tiny = "alpha\nbeta\n";
  writeFileSync(path, tiny);
  fsp.open = async (...args: any[]) => {
    const handle = await origOpen(...args);
    const origStat = handle.stat.bind(handle);
    handle.stat = async () => ({ ...(await origStat()), size: DEFAULT_MAX_BYTES * 2 });
    return handle;
  };
  syncBuiltinESMExports();
  const tinyOut = await readHeadTailView(path, 2);
  assert.equal(tinyOut.includes("\0"), false);
  assert.equal(tinyOut, tiny);

  // Case 4: file is truncated below head.length (100 bytes) after the head read.
  const staleContent = "STALE_HEAD\n" + "x".repeat(DEFAULT_MAX_BYTES * 2) + "\n";
  const replacement = "new line 1\nnew line 2\n";
  writeFileSync(path, staleContent);
  fsp.open = async (...args: any[]) => {
    const handle = await origOpen(...args);
    const origStat = handle.stat.bind(handle);
    const origRead = handle.read.bind(handle);
    let stats = 0;
    let reads = 0;
    handle.stat = async () => {
      stats++;
      return stats === 1 ? origStat() : { ...(await origStat()), size: Buffer.byteLength(replacement) };
    };
    handle.read = async (buf: Buffer, offset: number, length: number, position: number) => {
      reads++;
      if (reads === 1) {
        const res = await origRead(buf, offset, length, position);
        writeFileSync(path, replacement);
        return res;
      }
      return origRead(buf, offset, length, position);
    };
    return handle;
  };
  syncBuiltinESMExports();
  const replacedOut = await readHeadTailView(path, 2);
  assert.equal(replacedOut, replacement);
  assert.equal(replacedOut.includes("STALE_HEAD"), false);
  assert.equal(replacedOut.includes("\0"), false);

  // Case 5: file is truncated to 0 bytes after the head read.
  writeFileSync(path, staleContent);
  fsp.open = async (...args: any[]) => {
    const handle = await origOpen(...args);
    const origStat = handle.stat.bind(handle);
    const origRead = handle.read.bind(handle);
    let stats = 0;
    let reads = 0;
    handle.stat = async () => {
      stats++;
      return stats === 1 ? origStat() : { ...(await origStat()), size: 0 };
    };
    handle.read = async (buf: Buffer, offset: number, length: number, position: number) => {
      reads++;
      if (reads === 1) {
        const res = await origRead(buf, offset, length, position);
        writeFileSync(path, "");
        return res;
      }
      return origRead(buf, offset, length, position);
    };
    return handle;
  };
  syncBuiltinESMExports();
  const emptyOut = await readHeadTailView(path, 1);
  assert.equal(emptyOut, "");

  // Case 6: file shrinks below retryStart during retry read (tail.length === 0 && retryLen > 0).
  writeFileSync(path, staleContent);
  fsp.open = async (...args: any[]) => {
    const handle = await origOpen(...args);
    const origStat = handle.stat.bind(handle);
    const origRead = handle.read.bind(handle);
    let stats = 0;
    let reads = 0;
    handle.stat = async () => {
      stats++;
      return stats === 1 ? origStat() : { ...(await origStat()), size: DEFAULT_MAX_BYTES + 1000 };
    };
    handle.read = async (buf: Buffer, offset: number, length: number, position: number) => {
      reads++;
      if (reads === 1) return origRead(buf, offset, length, position);
      return { bytesRead: 0, buffer: buf };
    };
    return handle;
  };
  syncBuiltinESMExports();
  const vanishedOut = await readHeadTailView(path, 1);
  assert.equal(vanishedOut, "");
});
