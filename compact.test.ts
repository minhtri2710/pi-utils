import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPrompt, extractSummary, failure, fileLists, formatFiles, overrideNotice } from "./compact.ts";
import { readConfig, writeConfig } from "./config.ts";

const ops = (read: string[], edited: string[] = [], written: string[] = []) => ({ read: new Set(read), edited: new Set(edited), written: new Set(written) });

test("buildPrompt wraps the conversation, adds previous summary only when given, and puts extra instructions before the reminder", () => {
  const plain = buildPrompt("CONV");
  assert.ok(plain.startsWith("<conversation>\nCONV\n</conversation>\n\n"));
  assert.ok(!plain.includes("<previous-summary>"));
  assert.ok(!plain.includes("CANARY"));
  assert.ok(!plain.includes("\nAdditional Instructions:\n"));

  const full = buildPrompt("CONV", "OLD", "focus on tests");
  assert.ok(full.includes("<previous-summary>\nOLD\n</previous-summary>"));
  const extra = full.indexOf("\nAdditional Instructions:\nfocus on tests\n");
  assert.ok(extra > 0 && extra < full.indexOf("REMINDER: Do NOT call any tools"));
});

test("extractSummary keeps the last <summary> body, else the whole reply", () => {
  assert.equal(extractSummary("<analysis>a</analysis>\n<summary>\nbody\n</summary>"), "body");
  assert.equal(extractSummary("<summary>first</summary> <summary>second</summary>"), "second");
  assert.equal(extractSummary("  no tags  "), "no tags");
});

test("fileLists merges the previous compaction and lists a modified file only as modified", () => {
  const lists = fileLists(ops(["a", "b"], ["c"]), { readFiles: ["d", "c"], modifiedFiles: ["b"] });
  assert.deepEqual(lists, { readFiles: ["a", "d"], modifiedFiles: ["b", "c"] });
  assert.equal(formatFiles({ readFiles: [], modifiedFiles: [] }), "");
  assert.equal(formatFiles({ readFiles: ["a"], modifiedFiles: ["b"] }), "\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nb\n</modified-files>");
});

test("overrideNotice stays quiet when ours was saved and names the winner otherwise", () => {
  const saved = { summary: "ours", details: { compactor: "pi-vcc" } };
  assert.equal(overrideNotice(undefined, saved, true), undefined);
  assert.equal(overrideNotice("ours", saved, true), undefined);
  assert.equal(overrideNotice("other", saved, true), "the pi-vcc extension produced the compaction instead");
  assert.equal(overrideNotice("other", { summary: "x", details: {} }, true), "another extension produced the compaction instead");
  assert.equal(overrideNotice("other", { summary: "x", details: {} }, false), "pi's own compaction ran instead");
});

test("failure cancels manual and threshold compactions but lets Pi compact on overflow", () => {
  assert.deepEqual(failure("manual"), { cancel: true });
  assert.deepEqual(failure("threshold"), { cancel: true });
  assert.equal(failure("overflow"), undefined);
});

test("readConfig: missing file is the defaults, a bad model throws, a valid file round-trips", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-utils-test-"));
  try {
    const file = join(dir, "pi-utils.json");
    assert.deepEqual(readConfig(file), { compact: { enabled: false } });

    writeFileSync(file, JSON.stringify({ compact: { enabled: true, model: "not-a-key" } }));
    assert.throws(() => readConfig(file), /compact\.model/);
    writeFileSync(file, JSON.stringify({ compact: { enabled: "yes" } }));
    assert.throws(() => readConfig(file), /compact\.enabled/);
    writeFileSync(file, "{");
    assert.throws(() => readConfig(file));

    const config = { compact: { enabled: true, model: "openai/gpt-5" } };
    writeConfig(file, config);
    assert.deepEqual(readConfig(file), config);
    assert.equal(readFileSync(file, "utf8").endsWith("}\n"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
