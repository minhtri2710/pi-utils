import { getSelectListTheme, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { ModelPicker } from "@minhtri2710/pi-durable-shared/model-picker";
import { getKeybindings, Input, isFocusable, matchesKey, truncateToWidth, wrapTextWithAnsi, type Component, type Focusable, type KeybindingsManager } from "@earendil-works/pi-tui";
import { MODEL_THINKING_LEVELS, TASK_LEVELS, type LevelEntry, type LevelsConfig, type PresetsConfig, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";

/** One entry as /utils shows it: the model, and its thinking and max when set. */
export const entryText = (entry: LevelEntry) => {
  const notes = [entry.thinking, entry.max !== undefined ? `max ${entry.max}` : undefined].filter(Boolean);
  return notes.length ? `${entry.model} (${notes.join(", ")})` : entry.model;
};

/** A level's row value in /utils: "not set", or its first model and how many follow. */
export const levelValue = (entries: LevelEntry[] | undefined) => !entries?.length ? "not set" : `${entryText(entries[0]!)}${entries.length > 1 ? ` +${entries.length - 1}` : ""}`;

/** "not set", or each level that has models with how many it lists. */
export const levelsValue = (levels: LevelsConfig) => {
  const set = TASK_LEVELS.filter((level) => levels[level]?.length).map((level) => `${level} ${levels[level]!.length}`);
  return set.length ? set.join(", ") : "not set";
};

/** The presets row in /utils: "not set", or the active preset and how many others there are. */
export const presetsValue = ({ presets, active }: PresetsConfig) => !active ? "not set" : `${active}${presets.length > 1 ? ` +${presets.length - 1}` : ""}`;

/** When a cooldown ends, as local "2026-12-28 15:08". */
export const untilText = (until: number) => new Date(until).toLocaleString("sv-SE").slice(0, 16);

/** A key hint, wrapped rather than cut, so every key shows on a narrow terminal. */
const hintLines = (hint: string, width: number) => wrapTextWithAnsi(hint, Math.max(1, width - 2)).map((line) => getSettingsListTheme().hint(`  ${line}`));

/** An edit of one level, applied to the entries the file holds when it is saved. */
export type LevelEdit = (entries: LevelEntry[]) => LevelEntry[];
/** Saves an edit and returns the level as the file then holds it, or undefined when the change was refused and nothing was read. */
export type SaveLevel = (edit: LevelEdit) => LevelEntry[] | undefined;

/** Unset thinking first, then each level parseLevels accepts. */
const THINKING: (LevelEntry["thinking"])[] = [undefined, ...MODEL_THINKING_LEVELS];
const KEYS = { add: "a", remove: ["d", "delete"], up: "shift+up", down: "shift+down", thinking: "t", use: "space", rename: "r", clear: "c" } as const;

/**
 * One level's models in preference order, with a cursor. Each change is saved at once through `save`; the list then shows what the file holds.
 * Saved models the registry no longer offers stay listed. Escape closes it with the row's new value.
 */
export class LevelEditor implements Component, Focusable {
  private focus = false;
  private selected = 0;
  private scroll = 0;
  private maxVisible: number;
  private picker: ModelPicker | undefined;
  private heading: string;
  private entries: LevelEntry[];
  /** The registry's available models as "provider/id". */
  private models: string[];
  private save: SaveLevel;
  private done: (value: string) => void;
  private keybindings: KeybindingsManager;
  constructor(heading: string, entries: LevelEntry[], models: string[], save: SaveLevel, done: (value: string) => void, maxVisible = 10, keybindings: KeybindingsManager = getKeybindings()) {
    this.heading = heading; this.entries = entries; this.models = models; this.save = save; this.done = done;
    this.maxVisible = Math.max(1, maxVisible); this.keybindings = keybindings;
  }
  /** Focus goes to the open picker's search line. */
  get focused() { return this.focus; }
  set focused(value: boolean) {
    this.focus = value;
    if (this.picker) this.picker.focused = value;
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
    const kb = this.keybindings;
    const current = this.entries[this.selected];
    if (matchesKey(data, KEYS.up)) { if (current) this.move(current.model, -1); }
    else if (matchesKey(data, KEYS.down)) { if (current) this.move(current.model, 1); }
    else if (kb.matches(data, "tui.select.cancel")) this.done(levelValue(this.entries));
    else if (kb.matches(data, "tui.select.up")) { if (this.entries.length) this.selected = (this.selected + this.entries.length - 1) % this.entries.length; }
    else if (kb.matches(data, "tui.select.down")) { if (this.entries.length) this.selected = (this.selected + 1) % this.entries.length; }
    else if (matchesKey(data, KEYS.add)) {
      const choices = this.models.filter((model) => !this.entries.some((entry) => entry.model === model));
      this.picker = new ModelPicker(choices, getSelectListTheme(), (model) => {
        this.picker = undefined;
        if (model) this.apply((entries) => entries.some((entry) => entry.model === model) ? entries : [...entries, { model }], model);
      });
      this.picker.focused = this.focus;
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
    const title = `${this.heading}: models in order of preference`;
    if (this.picker) return [truncateToWidth(`${title} · add a model`, width), "", ...this.picker.render(width), "", truncateToWidth(theme.hint("  Type to search · enter to add · escape to go back"), width)];
    let rows: string[];
    if (this.entries.length) {
      const maxScroll = Math.max(0, this.entries.length - this.maxVisible);
      if (this.selected < this.scroll) this.scroll = this.selected;
      if (this.selected >= this.scroll + this.maxVisible) this.scroll = this.selected - this.maxVisible + 1;
      this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
      const end = Math.min(this.entries.length, this.scroll + this.maxVisible);
      rows = this.entries.slice(this.scroll, end).map((entry, offset) => {
        const index = this.scroll + offset;
        return `${index === this.selected ? theme.cursor : "  "}${theme.value(`${index + 1}. ${entryText(entry)}${this.models.includes(entry.model) ? "" : " (not available)"}`, index === this.selected)}`;
      });
      if (this.entries.length > this.maxVisible) rows.push(theme.hint(`  (${this.selected + 1}/${this.entries.length})`));
    } else {
      this.scroll = 0;
      rows = [theme.hint("  No models: this level is not set")];
    }
    const cancel = this.keybindings.getKeys("tui.select.cancel").join("/");
    const hint = `${KEYS.add} add · ${KEYS.remove.join("/")} remove · ${KEYS.up}/${KEYS.down} move · ${KEYS.thinking} thinking · ${cancel} back`;
    return [...[title, "", ...rows, ""].map((line) => truncateToWidth(line, width)), ...hintLines(hint, width)];
  }
  invalidate() { this.picker?.invalidate(); }
}

/**
 * The three levels, each with its current value. Enter opens the editor `open` returns for the level under the cursor, until it calls its
 * `close`; the list then shows the saved values. Escape closes the list with the row's new summary.
 */
export class LevelChooser implements Component, Focusable {
  private focus = false;
  private selected = 0;
  private editor: Component | undefined;
  private title: () => string;
  private levels: () => LevelsConfig;
  private open: (level: TaskLevel, close: () => void) => Component;
  private done: (value: string) => void;
  private keybindings: KeybindingsManager;
  constructor(title: () => string, levels: () => LevelsConfig, open: (level: TaskLevel, close: () => void) => Component, done: (value: string) => void, keybindings: KeybindingsManager = getKeybindings()) {
    this.title = title; this.levels = levels; this.open = open; this.done = done; this.keybindings = keybindings;
  }
  /** Focus goes to the open editor. */
  get focused() { return this.focus; }
  set focused(value: boolean) {
    this.focus = value;
    const editor = this.editor ?? null;
    if (isFocusable(editor)) editor.focused = value;
  }
  handleInput(data: string) {
    if (this.editor) { this.editor.handleInput?.(data); return; }
    const kb = this.keybindings;
    if (kb.matches(data, "tui.select.cancel")) this.done(levelsValue(this.levels()));
    else if (kb.matches(data, "tui.select.up")) this.selected = (this.selected + TASK_LEVELS.length - 1) % TASK_LEVELS.length;
    else if (kb.matches(data, "tui.select.down")) this.selected = (this.selected + 1) % TASK_LEVELS.length;
    else if (kb.matches(data, "tui.select.confirm")) {
      this.editor = this.open(TASK_LEVELS[this.selected]!, () => { this.editor = undefined; });
      this.focused = this.focus;
    }
  }
  render(width: number) {
    if (this.editor) return this.editor.render(width);
    const theme = getSettingsListTheme();
    const levels = this.levels();
    const rows = TASK_LEVELS.map((level, index) => `${index === this.selected ? theme.cursor : "  "}${theme.value(`${level}: ${levelValue(levels[level])}`, index === this.selected)}`);
    const cancel = this.keybindings.getKeys("tui.select.cancel").join("/");
    return [...[this.title(), "", ...rows, ""].map((line) => truncateToWidth(line, width)), ...hintLines(`enter edit · ${cancel} back`, width)];
  }
  invalidate() { this.editor?.invalidate?.(); }
}

/** What the preset list reads and changes; each change returns false when it was refused, and says why itself. */
export type PresetActions = {
  presets: () => PresetsConfig;
  cooldowns: () => Map<string, number>;
  add: (name: string) => boolean;
  rename: (name: string, next: string) => boolean;
  remove: (name: string) => boolean;
  use: (name: string) => boolean;
  move: (name: string, by: -1 | 1) => boolean;
  clearCooldowns: () => void;
  /** The editor of one preset's levels; it calls `close` with anything when done. */
  open: (name: string, close: () => void) => Component;
};

/**
 * The presets in borrowing order, the active one marked, and the models cooling down. Enter opens a preset's levels,
 * space makes it active, and names are typed on a line of its own. Escape closes the list with the row's new value.
 */
export class PresetList implements Component, Focusable {
  private focus = false;
  private selected = 0;
  private editor: Component | undefined;
  /** Set while a name is typed: a new preset's, or the new one of `renaming`. */
  private input: Input | undefined;
  private renaming: string | undefined;
  private actions: PresetActions;
  private done: (value: string) => void;
  private maxVisible: number;
  private keybindings: KeybindingsManager;
  constructor(actions: PresetActions, done: (value: string) => void, maxVisible = 10, keybindings: KeybindingsManager = getKeybindings()) {
    this.actions = actions; this.done = done; this.maxVisible = Math.max(1, maxVisible); this.keybindings = keybindings;
    this.select(actions.presets().active);
  }
  /** Focus goes to the name line or the open editor. */
  get focused() { return this.focus; }
  set focused(value: boolean) {
    this.focus = value;
    if (this.input) this.input.focused = value;
    const editor = this.editor ?? null;
    if (isFocusable(editor)) editor.focused = value;
  }
  private select(name: string | undefined) {
    const { presets } = this.actions.presets(), at = presets.findIndex((preset) => preset.name === name);
    this.selected = at >= 0 ? at : Math.max(0, Math.min(this.selected, presets.length - 1));
  }
  private ask(renaming?: string) {
    const input = this.input = new Input();
    this.renaming = renaming;
    if (renaming) input.setValue(renaming);
    input.focused = this.focus;
    input.onEscape = () => { this.input = undefined; };
    input.onSubmit = (value) => {
      const name = value.trim();
      // A refused name stays on the line to be corrected.
      if (!name || !(renaming ? this.actions.rename(renaming, name) : this.actions.add(name))) return;
      this.input = undefined;
      this.select(name);
    };
  }
  handleInput(data: string) {
    if (this.editor) { this.editor.handleInput?.(data); return; }
    if (this.input) { this.input.handleInput(data); return; }
    const kb = this.keybindings;
    const { presets } = this.actions.presets();
    const name = presets[this.selected]?.name;
    if (matchesKey(data, KEYS.up)) { if (name && this.actions.move(name, -1)) this.select(name); }
    else if (matchesKey(data, KEYS.down)) { if (name && this.actions.move(name, 1)) this.select(name); }
    else if (kb.matches(data, "tui.select.cancel")) this.done(presetsValue(this.actions.presets()));
    else if (kb.matches(data, "tui.select.up")) { if (presets.length) this.selected = (this.selected + presets.length - 1) % presets.length; }
    else if (kb.matches(data, "tui.select.down")) { if (presets.length) this.selected = (this.selected + 1) % presets.length; }
    else if (matchesKey(data, KEYS.add)) this.ask();
    else if (matchesKey(data, KEYS.rename)) { if (name) this.ask(name); }
    else if (KEYS.remove.some((key) => matchesKey(data, key))) { if (name && this.actions.remove(name)) this.select(undefined); }
    else if (matchesKey(data, KEYS.use)) { if (name) this.actions.use(name); }
    else if (matchesKey(data, KEYS.clear)) this.actions.clearCooldowns();
    else if (kb.matches(data, "tui.select.confirm") && name) {
      this.editor = this.actions.open(name, () => { this.editor = undefined; });
      this.focused = this.focus;
    }
  }
  render(width: number) {
    if (this.editor) return this.editor.render(width);
    const theme = getSettingsListTheme();
    const { presets, active } = this.actions.presets();
    const cancel = this.keybindings.getKeys("tui.select.cancel").join("/");
    if (this.input) {
      const title = this.renaming ? `Rename preset ${this.renaming}` : "New preset: a name without spaces";
      return [truncateToWidth(title, width), "", ...this.input.render(width), "", ...hintLines(`enter save · ${cancel} back`, width)];
    }
    const lines = ["Task presets: the active one is used first, then the ones after it", ""].flatMap((line) => wrapTextWithAnsi(line, width));
    if (presets.length) {
      const scroll = Math.max(0, Math.min(this.selected - Math.floor(this.maxVisible / 2), presets.length - this.maxVisible));
      const names = Math.max(...presets.map((preset) => preset.name.length));
      presets.slice(scroll, scroll + this.maxVisible).forEach((preset, offset) => {
        const index = scroll + offset, mark = preset.name === active ? "●" : " ";
        lines.push(`${index === this.selected ? theme.cursor : "  "}${theme.value(`${mark} ${preset.name.padEnd(names)}  ${levelsValue(preset.levels)}`, index === this.selected)}`);
      });
      if (presets.length > this.maxVisible) lines.push(theme.hint(`  (${this.selected + 1}/${presets.length})`));
    } else {
      lines.push(theme.hint(`  No presets yet: press ${KEYS.add} to add one`));
    }
    const cooling = [...this.actions.cooldowns()];
    // Wrapped, so the model's name shows on a narrow terminal.
    if (cooling.length) lines.push("", ...["Cooling down, skipped until:", ...cooling.map(([model, until]) => `  ${untilText(until)} ${model}`)].flatMap((line) => wrapTextWithAnsi(line, width)));
    const hint = [
      ...(presets.length ? ["enter levels", `${KEYS.use} use`] : []),
      `${KEYS.add} add`,
      ...(presets.length ? [`${KEYS.rename} rename`, `${KEYS.remove.join("/")} remove`, `${KEYS.up}/${KEYS.down} move`] : []),
      ...(cooling.length ? [`${KEYS.clear} clear cooldowns`] : []),
      `${cancel} back`,
    ].join(" · ");
    return [...lines, ""].map((line) => truncateToWidth(line, width)).concat(hintLines(hint, width));
  }
  invalidate() { this.input?.invalidate(); this.editor?.invalidate?.(); }
}
