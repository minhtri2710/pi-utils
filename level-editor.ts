import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { ModelPicker } from "@minhtri2710/pi-durable-shared/model-picker";
import { getKeybindings, matchesKey, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import type { LevelEntry, TaskLevel } from "@minhtri2710/pi-durable-shared/levels";

/** One entry as /utils shows it: the model, and its thinking and max when set. */
export const entryText = (entry: LevelEntry) => {
  const notes = [entry.thinking, entry.max !== undefined ? `max ${entry.max}` : undefined].filter(Boolean);
  return notes.length ? `${entry.model} (${notes.join(", ")})` : entry.model;
};

/** A level's row value in /utils: "not set", or its first model and how many follow. */
export const levelValue = (entries: LevelEntry[] | undefined) => !entries?.length ? "not set" : `${entryText(entries[0]!)}${entries.length > 1 ? ` +${entries.length - 1}` : ""}`;

/** An edit of one level, applied to the entries the file holds when it is saved. */
export type LevelEdit = (entries: LevelEntry[]) => LevelEntry[];
/** Saves an edit and returns the level as the file then holds it, or undefined when the change was refused and nothing was read. */
export type SaveLevel = (edit: LevelEdit) => LevelEntry[] | undefined;

/** Unset thinking first, then each level parseLevels accepts. */
const THINKING: (LevelEntry["thinking"])[] = [undefined, ...MODEL_THINKING_LEVELS];
const KEYS = { add: "a", remove: ["d", "delete"], up: "shift+up", down: "shift+down", thinking: "t" } as const;

/**
 * One level's models in preference order, with a cursor. Each change is saved at once through `save`; the list then shows what the file holds.
 * Saved models the registry no longer offers stay listed. Escape closes it with the row's new value.
 */
export class LevelEditor implements Component {
  private selected = 0;
  private picker: ModelPicker | undefined;
  private level: TaskLevel;
  private entries: LevelEntry[];
  /** The registry's available models as "provider/id". */
  private models: string[];
  private save: SaveLevel;
  private done: (value: string) => void;
  constructor(level: TaskLevel, entries: LevelEntry[], models: string[], save: SaveLevel, done: (value: string) => void) {
    this.level = level; this.entries = entries; this.models = models; this.save = save; this.done = done;
  }
  /** Saves `edit` and keeps the cursor on `model` when it is still listed. */
  private apply(edit: LevelEdit, model?: string) {
    const saved = this.save(edit);
    if (!saved) return;
    this.entries = saved;
    const at = model === undefined ? -1 : saved.findIndex((entry) => entry.model === model);
    this.selected = at >= 0 ? at : Math.max(0, Math.min(this.selected, saved.length - 1));
  }
  private move(model: string, by: -1 | 1) {
    this.apply((entries) => {
      const from = entries.findIndex((entry) => entry.model === model), to = from + by;
      if (from < 0 || to < 0 || to >= entries.length) return entries;
      const next = [...entries];
      [next[from], next[to]] = [next[to]!, next[from]!];
      return next;
    }, model);
  }
  handleInput(data: string) {
    if (this.picker) { this.picker.handleInput(data); return; }
    const kb = getKeybindings();
    const current = this.entries[this.selected];
    if (matchesKey(data, KEYS.up)) { if (current) this.move(current.model, -1); }
    else if (matchesKey(data, KEYS.down)) { if (current) this.move(current.model, 1); }
    else if (kb.matches(data, "tui.select.cancel")) this.done(levelValue(this.entries));
    else if (kb.matches(data, "tui.select.up")) { if (this.entries.length) this.selected = (this.selected + this.entries.length - 1) % this.entries.length; }
    else if (kb.matches(data, "tui.select.down")) { if (this.entries.length) this.selected = (this.selected + 1) % this.entries.length; }
    else if (matchesKey(data, KEYS.add)) {
      const choices = this.models.filter((model) => !this.entries.some((entry) => entry.model === model));
      this.picker = new ModelPicker(choices, (model) => {
        this.picker = undefined;
        if (model) this.apply((entries) => entries.some((entry) => entry.model === model) ? entries : [...entries, { model }], model);
      });
    }
    else if (KEYS.remove.some((key) => matchesKey(data, key))) { if (current) this.apply((entries) => entries.filter((entry) => entry.model !== current.model)); }
    else if (matchesKey(data, KEYS.thinking)) {
      if (!current) return;
      const thinking = THINKING[(THINKING.indexOf(current.thinking) + 1) % THINKING.length];
      this.apply((entries) => entries.map((entry) => entry.model === current.model ? { model: entry.model, ...(thinking ? { thinking } : {}), ...(entry.max !== undefined ? { max: entry.max } : {}) } : entry), current.model);
    }
  }
  render(width: number) {
    const theme = getSettingsListTheme();
    const title = `Level ${this.level}: models in order of preference`;
    if (this.picker) return [truncateToWidth(`${title} · add a model`, width), "", ...this.picker.render(width), "", truncateToWidth(theme.hint("  Type to search · enter to add · escape to go back"), width)];
    const rows = this.entries.length
      ? this.entries.map((entry, index) => `${index === this.selected ? theme.cursor : "  "}${theme.value(`${index + 1}. ${entryText(entry)}${this.models.includes(entry.model) ? "" : " (not available)"}`, index === this.selected)}`)
      : [theme.hint("  No models: this level is not set")];
    const cancel = getKeybindings().getKeys("tui.select.cancel").join("/");
    const hint = `${KEYS.add} add · ${KEYS.remove.join("/")} remove · ${KEYS.up}/${KEYS.down} move · ${KEYS.thinking} thinking · ${cancel} back`;
    return [title, "", ...rows, "", theme.hint(`  ${hint}`)].map((line) => truncateToWidth(line, width));
  }
  invalidate() { this.picker?.invalidate(); }
}
