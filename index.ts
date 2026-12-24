import { statSync } from "node:fs";
import { join } from "node:path";
import { DynamicBorder, getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { registerAutocomplete } from "./autocomplete.ts";
import { registerCodemodeGuide, registerWorkerCodemodeGuide } from "./codemode-guide.ts";
import { registerCompact, type IdleRun } from "./compact.ts";
import { registerIdleCompact } from "./idle-compact.ts";
import { registerModelFallback } from "./model-fallback.ts";
import { trackPromptCache } from "./prompt-cache.ts";
import { registerReadDescription } from "./read-description.ts";
import { registerReadGuard, registerWorkerReadGuard } from "./read-guard.ts";
import { registerToolOutput } from "./tool-output.ts";
import { clearModelCooldowns, modelCooldowns } from "@minhtri2710/pi-durable-shared/cooldowns";
import { clearModelBusy, formatLevelsPrompt, markModelBusy, parseLevels, parsePresets, presetLevels, registerLevelsProvider, TASK_LEVELS, type LevelsConfig, type PresetsConfig, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";
import { reloadGrace } from "@minhtri2710/pi-durable-shared/reload-grace";
import { addPreset, CONFIG_FILE, FEATURES, defaults, editPresets, movePreset, readConfig, removePreset, renamePreset, setLevel, usePreset, writeEnabled, type Config, type FeatureId, type PresetsDraft } from "./config.ts";
import { entryText, LevelChooser, LevelEditor, PresetList, presetsValue, untilText, type LevelEdit, type PresetActions } from "./level-editor.ts";

const configFile = () => join(getAgentDir(), CONFIG_FILE);
const PRESETS_ROW = "presets";
const USAGE = "/utils presets | preset use|add|remove <name> | level [preset] easy|medium|hard add <provider/id> [thinking]|remove <provider/id>|clear | cooldowns clear [provider/id]";

const levelLine = (levels: LevelsConfig, level: TaskLevel) => `${level}: ${levels[level]?.length ? levels[level]!.map(entryText).join(", ") : "not set"}`;

/** The presets as lines for /utils: each with its levels' models in order, the active one marked, then the models cooling down. */
export function presetsSummary({ presets, active }: PresetsConfig, cooling: Map<string, number>): string[] {
  return [
    ...(presets.length ? presets.flatMap((preset) => [`${preset.name === active ? "* " : "  "}${preset.name}${preset.name === active ? " (active)" : ""}`, ...TASK_LEVELS.map((level) => `    ${levelLine(preset.levels, level)}`)]) : ["No presets yet: /utils preset add <name>"]),
    ...(cooling.size ? ["Cooling down, skipped until:", ...[...cooling].map(([model, until]) => `  ${untilText(until)} ${model}`)] : []),
  ];
}

/**
 * Applies `/utils level [preset] <level> add|remove|clear ...` to `levels` and returns the level and its new list; the model must be one the registry
 * knows (its auth is checked only when a level is used), and the entry is checked as pi-utils.json is.
 */
export function editLevel(levels: LevelsConfig, args: string[], known: (provider: string, id: string) => boolean, file: string) {
  const [level, action, model, thinking, ...rest] = args;
  if (!(TASK_LEVELS as readonly string[]).includes(level ?? "") || rest.length) throw new Error(`Use ${USAGE}`);
  const current = levels[level as TaskLevel] ?? [];
  if (action === "clear" && model === undefined) return { level: level as TaskLevel, entries: [] };
  if (action === "remove" && model !== undefined && thinking === undefined) {
    if (!current.some((entry) => entry.model === model)) throw new Error(`${model} is not in level ${level}`);
    return { level: level as TaskLevel, entries: current.filter((entry) => entry.model !== model) };
  }
  if (action !== "add" || model === undefined) throw new Error(`Use ${USAGE}`);
  const [entry] = parseLevels({ [level!]: [{ model, ...(thinking !== undefined ? { thinking } : {}) }] }, "the command")[level as TaskLevel]!;
  const parsed = parseModel(model);
  if (!parsed || !known(parsed.provider, parsed.modelId)) throw new Error(`Unknown model ${model}; it is not written to ${file}`);
  // Adding a model already in the level updates its thinking and keeps its place in the order and its max.
  const at = current.findIndex((item) => item.model === model);
  return { level: level as TaskLevel, entries: at < 0 ? [...current, entry!] : current.map((item, index) => index === at ? { ...entry!, ...(item.max !== undefined ? { max: item.max } : {}) } : item) };
}

export default function (pi: ExtensionAPI) {
  let config: Config = defaults();
  /** Set when pi-utils.json did not load: /utils then refuses to overwrite the user's file. */
  let loadError: string | undefined;
  let cachedFile: string | undefined;
  let cachedStamp: string | undefined;

  /** Rereads pi-utils.json when its path, mtime, size, inode or existence changed, so hot hooks avoid reparsing unchanged JSON. */
  function reload(notify?: ExtensionContext["ui"]["notify"], force = false) {
    const file = configFile();
    let stamp: string;
    try {
      const stat = statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") stamp = "missing";
      else {
        config = defaults();
        loadError = error instanceof Error ? error.message : String(error);
        cachedFile = undefined;
        cachedStamp = undefined;
        notify?.(`pi-utils: ${loadError}`, "error");
        return false;
      }
    }
    if (!force && file === cachedFile && stamp === cachedStamp) {
      if (loadError !== undefined) notify?.(`pi-utils: ${loadError}`, "error");
      return loadError === undefined;
    }
    cachedFile = file;
    cachedStamp = stamp;
    try { config = readConfig(file); loadError = undefined; } catch (error: unknown) { config = defaults(); loadError = error instanceof Error ? error.message : String(error); notify?.(`pi-utils: ${loadError}`, "error"); }
    return loadError === undefined;
  }

  const promptCache = trackPromptCache(pi), idleRun: IdleRun = { active: false };
  registerIdleCompact(pi, () => { reload(); return config.idleCompact; }, promptCache, idleRun);
  const autocomplete = registerAutocomplete(pi, () => { reload(); return { ...config.autocomplete, levels: presetLevels(config.presets) }; });

  // Registered at load, and again by each session start: a shutdown that is no reload withdraws the worker guides and the
  // levels provider. A reload withdraws them after RELOAD_GRACE_MS, which leaves a next instance's registration in place and
  // removes them when the reload disabled pi-utils, so other extensions see levels only while pi-utils is loaded.
  const offered = reloadGrace(() => {
    const unregister = [
      registerWorkerCodemodeGuide(() => { reload(); return config.codemodeGuide.enabled; }),
      registerWorkerReadGuard(),
      registerLevelsProvider(() => { reload(); return presetLevels(config.presets); }),
    ];
    return () => { for (const item of unregister) item(); };
  });

  // The session's own run counts as load on its model, so a level picks another model for workers while it runs.
  // Each turn renews it, a model change moves it, and the run's end or a shutdown clears it.
  let running = false;
  let lastMainKey: string | undefined;
  const mainKey = (ctx: ExtensionContext) => "main:" + ctx.sessionManager.getSessionId();
  const markMain = (ctx: ExtensionContext) => {
    if (!running || !ctx.model) return;
    const key = mainKey(ctx);
    if (lastMainKey && lastMainKey !== key) clearModelBusy(lastMainKey);
    lastMainKey = key;
    markModelBusy(key, `${ctx.model.provider}/${ctx.model.id}`);
  };
  const clearMain = (ctx?: ExtensionContext) => {
    running = false;
    if (lastMainKey) { clearModelBusy(lastMainKey); lastMainKey = undefined; }
    if (ctx?.sessionManager) clearModelBusy(mainKey(ctx));
  };

  let ownReadPath: string | undefined;
  pi.on("session_start", async (_event, ctx) => {
    clearMain();
    fallback.listen(() => ctx.sessionManager.getSessionId());
    offered.offer();
    ownReadPath = registerReadDescription(pi, ctx, ownReadPath) ?? ownReadPath;
    reload((message, level) => ctx.ui.notify(message, level));
  });
  pi.on("session_shutdown", async (event, ctx?: ExtensionContext) => {
    clearMain(ctx);
    fallback.stop();
    offered.shutdown(event.reason);
  });

  registerCompact(pi, (ctx) => { reload((message, level) => ctx.ui.notify(message, level)); return config; }, promptCache, idleRun);
  registerCodemodeGuide(pi, (ctx) => { reload(ctx && ((message, level) => ctx.ui.notify(message, level))); return config; });
  registerReadGuard(pi);
  registerToolOutput(pi, () => { reload(); return { bashOutput: config.bashOutput.enabled, editDiff: config.editDiff.enabled }; });
  const fallback = registerModelFallback(pi, () => { reload(); return { enabled: config.modelFallback.enabled, levels: presetLevels(config.presets) }; });
  offered.offer();

  pi.on("agent_start", async (_event, ctx) => { running = true; markMain(ctx); });
  pi.on("turn_start", async (_event, ctx) => markMain(ctx));
  pi.on("model_select", async (_event, ctx) => markMain(ctx));
  pi.on("agent_settled", async (_event, ctx) => clearMain(ctx));

  // Only while a level has a model: an unset config adds no section and no tokens.
  pi.on("before_agent_start", async (event) => {
    reload();
    const section = formatLevelsPrompt(presetLevels(config.presets));
    if (section) event.systemPromptOptions.sections.model_levels = section;
  });

  /** Writes a change of the presets and rereads them; false, with the reason shown, when it is refused or the file does not load. */
  function changePresets(ctx: ExtensionContext, change: (draft: PresetsDraft) => void): boolean {
    const notify = (message: string) => ctx.ui.notify(message, "error");
    if (!reload()) { notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`); return false; }
    let written = false;
    try { editPresets(configFile(), change); written = true; } catch (error) { notify(`pi-utils: ${error instanceof Error ? error.message : String(error)}`); }
    // A failed write shows the file's state.
    if (!reload(undefined, true)) { notify(`pi-utils: ${loadError}`); return false; }
    return written;
  }

  /** The command forms of the presets; undefined words are not one of them. */
  function presetCommand([command, ...args]: string[], ctx: ExtensionContext): boolean {
    const report = (message: string) => ctx.ui.notify(`pi-utils: ${message}`, "info");
    if (command === "presets" && !args.length) {
      if (!reload()) ctx.ui.notify(`pi-utils: ${loadError}`, "error");
      else ctx.ui.notify([`Task presets (${configFile()}), borrowed from in this order:`, ...presetsSummary(config.presets, modelCooldowns()), `Set with ${USAGE}`].join("\n"), "info");
    } else if (command === "preset" && args.length === 2 && ["use", "add", "remove"].includes(args[0]!)) {
      const [action, name] = args as [string, string];
      if (!changePresets(ctx, (draft) => (action === "use" ? usePreset : action === "add" ? addPreset : removePreset)(draft, name))) return true;
      const active = config.presets.active;
      if (action === "use") report(`${name} is the active preset`);
      else report(`${action === "add" ? "added" : "removed"} preset ${name}; ${active ? `${active} is active` : "no preset is left"}`);
    } else if (command === "level") {
      // "level hard add ..." edits the active preset, "level <preset> hard add ..." the named one.
      const named = (TASK_LEVELS as readonly string[]).includes(args[1] ?? "") ? args[0] : undefined;
      let name: string | undefined, level: TaskLevel | undefined;
      const changed = changePresets(ctx, (draft) => {
        name = named ?? draft.active;
        if (!name) throw new Error("No preset yet: /utils preset add <name>");
        const preset = parsePresets(draft.presets, draft.active, configFile()).presets.find((item) => item.name === name);
        if (!preset) throw new Error(`No preset named ${name}`);
        const edit = editLevel(preset.levels, named ? args.slice(1) : args, (provider, id) => ctx.modelRegistry.find(provider, id) !== undefined, configFile());
        setLevel(draft, name, level = edit.level, edit.entries);
      });
      if (changed) report(`${name} ${levelLine(config.presets.presets.find((preset) => preset.name === name)!.levels, level!)}`);
    } else if (command === "cooldowns" && args[0] === "clear" && args.length <= 2) {
      const model = args[1];
      if (model && !modelCooldowns().has(model)) ctx.ui.notify(`pi-utils: ${model} is not cooling down`, "warning");
      else if (clearModelCooldowns(model)) report(model ? `cooldown of ${model} cleared` : "all cooldowns cleared");
      else ctx.ui.notify("pi-utils: the cooldown file cannot be written, so cooldowns stay", "error");
    } else return false;
    return true;
  }

  pi.registerCommand("utils", {
    description: "Turn pi-utils features on or off, and set the model presets for task difficulty levels",
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      if (words.length) { if (!presetCommand(words, ctx)) ctx.ui.notify(`Use /utils, or ${USAGE}`, "warning"); return; }
      if (ctx.mode !== "tui") { ctx.ui.notify("/utils needs interactive Pi", "warning"); return; }
      if (!reload()) { ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); return; }
      const hint = `Saved to ${configFile()}. Set compact.model or autocomplete.model there ("provider/id") to use another model for it.`;
      const commandsHint = `Presets can also be set with ${USAGE}`;
      // Reread on each use, so the screen shows what another session wrote.
      const presets = () => { reload(); return config.presets; };
      const levelsOf = (name: string) => presets().presets.find((preset) => preset.name === name)?.levels ?? {};
      // An edit applies to the level as the file holds it now.
      const saveLevel = (name: string, level: TaskLevel, edit: LevelEdit) => {
        let entries: ReturnType<LevelEdit> | undefined;
        changePresets(ctx, (draft) => {
          const current = parsePresets(draft.presets, draft.active, configFile()).presets.find((preset) => preset.name === name);
          if (current) setLevel(draft, name, level, entries = edit(current.levels[level] ?? []));
          else throw new Error(`No preset named ${name}`);
        });
        return loadError === undefined ? levelsOf(name)[level] ?? [] : undefined;
      };
      await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
        const border = new DynamicBorder((text) => theme.fg("border", text));
        // pi-tui 1.11.0's SettingsList does not forward focus to its submenu, so the open chooser is tracked here to pass focus
        // on to its name line and ModelPicker. Forward through the list instead once SettingsList forwards focus to its submenu.
        let presetList: PresetList | undefined, focused = false;
        const rows = () => Math.max(1, Math.min(10, (tui.terminal?.rows ?? 24) - 9));
        const openLevels = (name: string, back: () => void) => new LevelChooser(() => `Preset ${name}: models by difficulty`, () => levelsOf(name), (level, up) => new LevelEditor(`${name} · ${level}`, levelsOf(name)[level] ?? [],
          ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`), (edit) => saveLevel(name, level, edit), () => up(), rows(), keybindings), () => back(), keybindings);
        const actions: PresetActions = {
          presets,
          cooldowns: () => modelCooldowns(),
          add: (name) => changePresets(ctx, (draft) => addPreset(draft, name)),
          rename: (name, next) => changePresets(ctx, (draft) => renamePreset(draft, name, next)),
          remove: (name) => changePresets(ctx, (draft) => removePreset(draft, name)),
          use: (name) => changePresets(ctx, (draft) => usePreset(draft, name)),
          move: (name, by) => changePresets(ctx, (draft) => movePreset(draft, name, by)),
          clearCooldowns: () => { if (!clearModelCooldowns()) ctx.ui.notify("pi-utils: the cooldown file cannot be written, so cooldowns stay", "error"); },
          open: openLevels,
        };
        const items = [
          ...FEATURES.map((feature) => ({ id: feature.id, label: feature.label, description: feature.description, currentValue: config[feature.id].enabled ? "on" : "off", values: ["off", "on"] })),
          {
            id: PRESETS_ROW, label: "task presets", currentValue: presetsValue(config.presets),
            description: "Models for easy, medium and hard tasks, grouped in presets. Delegation uses the active preset and borrows from the next one while its models are out of quota. Enter to manage them.",
            submenu: (_current: string, close: (value?: string) => void) => {
              const opened = new PresetList(actions, (value) => {
                if (presetList === opened) presetList = undefined;
                close(value);
              }, rows(), keybindings);
              opened.focused = focused;
              return presetList = opened;
            },
          },
        ];
        const list = new SettingsList(items, items.length, getSettingsListTheme(), (id, value) => {
          // The presets row's value only reports its submenu's saves.
          if (id === PRESETS_ROW) { tui.requestRender(); return; }
          // The file may have changed since the list opened: the toggle is applied to what it holds now.
          if (!reload()) { list.updateValue(id, value === "on" ? "off" : "on"); ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); tui.requestRender(); return; }
          const before = config;
          config = { ...config, [id]: { ...config[id as FeatureId], enabled: value === "on" } };
          try {
            writeEnabled(configFile(), id as FeatureId, value === "on");
            cachedStamp = undefined;
          } catch (error) {
            config = before;
            list.updateValue(id, before[id as FeatureId].enabled ? "on" : "off");
            ctx.ui.notify(`pi-utils: ${error instanceof Error ? error.message : String(error)}`, "error");
          }
          tui.requestRender();
        }, () => done());
        return {
          get focused() { return focused; },
          set focused(value: boolean) {
            focused = value;
            if (presetList) presetList.focused = value;
          },
          handleInput: (data: string) => list.handleInput(data),
          render: (width: number) => {
            const [line] = border.render(width);
            return [line, truncateToWidth("Pi utils", width), ...wrapTextWithAnsi(hint, width), "", ...list.render(width), "", ...wrapTextWithAnsi(commandsHint, width), line];
          },
          invalidate: () => list.invalidate(),
        };
      }, { blocked: { kind: "question", message: "Configure pi-utils" } });
      autocomplete.install(ctx);
    },
  });
}
