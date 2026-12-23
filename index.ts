import { statSync } from "node:fs";
import { join } from "node:path";
import { DynamicBorder, getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { registerAutocomplete } from "./autocomplete.ts";
import { registerCodemodeGuide, registerWorkerCodemodeGuide } from "./codemode-guide.ts";
import { registerCompact } from "./compact.ts";
import { registerIdleCompact } from "./idle-compact.ts";
import { registerModelFallback } from "./model-fallback.ts";
import { registerReadDescription } from "./read-description.ts";
import { registerReadGuard, registerWorkerReadGuard } from "./read-guard.ts";
import { registerToolOutput } from "./tool-output.ts";
import { clearModelBusy, formatLevelsPrompt, markModelBusy, parseLevels, registerLevelsProvider, TASK_LEVELS, type LevelsConfig, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";
import { reloadGrace } from "@minhtri2710/pi-durable-shared/reload-grace";
import { CONFIG_FILE, FEATURES, defaults, readConfig, writeEnabled, writeLevel, type Config, type FeatureId } from "./config.ts";
import { entryText, LevelChooser, LevelEditor, levelsValue, type LevelEdit } from "./level-editor.ts";

const configFile = () => join(getAgentDir(), CONFIG_FILE);
const LEVELS_ROW = "levels";
const LEVELS_USAGE = "/utils levels | /utils level <easy|medium|hard> add <provider/id> [thinking] | remove <provider/id> | clear";

/** The levels as lines for /utils: each level with its models in order, or that none is set. */
export function levelsSummary(levels: LevelsConfig): string[] {
  return TASK_LEVELS.map((level) => `${level}: ${levels[level]?.length ? levels[level]!.map(entryText).join(", ") : "not set"}`);
}

/**
 * Applies `/utils level <level> add|remove|clear ...` to `levels` and returns the level and its new list; the model must be one the registry
 * knows (its auth is checked only when a level is used), and the entry is checked as pi-utils.json is.
 */
export function editLevel(levels: LevelsConfig, args: string[], known: (provider: string, id: string) => boolean, file: string) {
  const [level, action, model, thinking, ...rest] = args;
  if (!(TASK_LEVELS as readonly string[]).includes(level ?? "") || rest.length) throw new Error(`Use ${LEVELS_USAGE}`);
  const current = levels[level as TaskLevel] ?? [];
  if (action === "clear" && model === undefined) return { level: level as TaskLevel, entries: [] };
  if (action === "remove" && model !== undefined && thinking === undefined) {
    if (!current.some((entry) => entry.model === model)) throw new Error(`${model} is not in level ${level}`);
    return { level: level as TaskLevel, entries: current.filter((entry) => entry.model !== model) };
  }
  if (action !== "add" || model === undefined) throw new Error(`Use ${LEVELS_USAGE}`);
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

  registerIdleCompact(pi, () => { reload(); return config.idleCompact; });
  const autocomplete = registerAutocomplete(pi, () => { reload(); return { ...config.autocomplete, levels: config.levels }; });

  // Registered at load, and again by each session start: a shutdown that is no reload withdraws the worker guides and the
  // levels provider. A reload withdraws them after RELOAD_GRACE_MS, which leaves a next instance's registration in place and
  // removes them when the reload disabled pi-utils, so other extensions see levels only while pi-utils is loaded.
  const offered = reloadGrace(() => {
    const unregister = [
      registerWorkerCodemodeGuide(() => { reload(); return config.codemodeGuide.enabled; }),
      registerWorkerReadGuard(),
      registerLevelsProvider(() => { reload(); return config.levels; }),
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

  registerCompact(pi, (ctx) => { reload((message, level) => ctx.ui.notify(message, level)); return config; });
  registerCodemodeGuide(pi, (ctx) => { reload(ctx && ((message, level) => ctx.ui.notify(message, level))); return config; });
  registerReadGuard(pi);
  registerToolOutput(pi, () => { reload(); return { bashOutput: config.bashOutput.enabled, editDiff: config.editDiff.enabled }; });
  const fallback = registerModelFallback(pi, () => { reload(); return { enabled: config.modelFallback.enabled, levels: config.levels }; });
  offered.offer();

  pi.on("agent_start", async (_event, ctx) => { running = true; markMain(ctx); });
  pi.on("turn_start", async (_event, ctx) => markMain(ctx));
  pi.on("model_select", async (_event, ctx) => markMain(ctx));
  pi.on("agent_settled", async (_event, ctx) => clearMain(ctx));

  // Only while a level has a model: an unset config adds no section and no tokens.
  pi.on("before_agent_start", async (event) => {
    reload();
    const section = formatLevelsPrompt(config.levels);
    if (section) event.systemPromptOptions.sections.model_levels = section;
  });

  pi.registerCommand("utils", {
    description: "Turn pi-utils features on or off, and set the task difficulty levels' models",
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      if (words[0] === "levels" && words.length === 1) {
        if (!reload()) { ctx.ui.notify(`pi-utils: ${loadError}`, "error"); return; }
        ctx.ui.notify([`Task difficulty levels (${configFile()}):`, ...levelsSummary(config.levels), `Set with ${LEVELS_USAGE}`].join("\n"), "info");
        return;
      }
      if (words[0] === "level") {
        if (!reload()) { ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); return; }
        try {
          const { level, entries } = editLevel(config.levels, words.slice(1), (provider, id) => ctx.modelRegistry.find(provider, id) !== undefined, configFile());
          writeLevel(configFile(), level, entries);
          reload(undefined, true);
          ctx.ui.notify(`pi-utils: ${levelsSummary(config.levels)[TASK_LEVELS.indexOf(level)]}`, "info");
        } catch (error) { ctx.ui.notify(`pi-utils: ${error instanceof Error ? error.message : String(error)}`, "error"); }
        return;
      }
      if (words.length) { ctx.ui.notify(`Use /utils, or ${LEVELS_USAGE}`, "warning"); return; }
      if (ctx.mode !== "tui") { ctx.ui.notify("/utils needs interactive Pi", "warning"); return; }
      if (!reload()) { ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); return; }
      const hint = `Saved to ${configFile()}. Set compact.model or autocomplete.model there ("provider/id") to use another model for it.`;
      const levelsHint = `Levels can also be set with ${LEVELS_USAGE}`;
      // An edit applies to the level as the file holds it now; a file that no longer loads is never overwritten, and a failed write shows the file's state.
      const saveLevel = (level: TaskLevel, edit: LevelEdit) => {
        if (!reload()) { ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); return undefined; }
        try { writeLevel(configFile(), level, edit(config.levels[level] ?? [])); } catch (error) { ctx.ui.notify(`pi-utils: ${error instanceof Error ? error.message : String(error)}`, "error"); }
        if (!reload(undefined, true)) { ctx.ui.notify(`pi-utils: ${loadError}`, "error"); return undefined; }
        return config.levels[level] ?? [];
      };
      await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
        const border = new DynamicBorder((text) => theme.fg("border", text));
        // pi-tui 1.11.0's SettingsList does not forward focus to its submenu, so the open chooser is tracked here to pass focus
        // on to its ModelPicker. Forward through the list instead once SettingsList forwards focus to its submenu.
        let chooser: LevelChooser | undefined, focused = false;
        const items = [
          ...FEATURES.map((feature) => ({ id: feature.id, label: feature.label, description: feature.description, currentValue: config[feature.id].enabled ? "on" : "off", values: ["off", "on"] })),
          {
            id: LEVELS_ROW, label: "task levels", currentValue: levelsValue(config.levels),
            description: "Models for easy, medium and hard tasks, in order of preference: delegation uses the first one available. Enter to choose a level.",
            submenu: (_current: string, close: (value?: string) => void) => {
              const opened = new LevelChooser(() => config.levels, (level, back) => new LevelEditor(level, config.levels[level] ?? [],
                ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`), (edit) => saveLevel(level, edit), () => back(), Math.max(1, Math.min(10, (tui.terminal?.rows ?? 24) - 9)), keybindings), (value) => {
                if (chooser === opened) chooser = undefined;
                close(value);
              }, keybindings);
              opened.focused = focused;
              return chooser = opened;
            },
          },
        ];
        const list = new SettingsList(items, items.length, getSettingsListTheme(), (id, value) => {
          // The levels row's value only reports its submenu's saves.
          if (id === LEVELS_ROW) { tui.requestRender(); return; }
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
            if (chooser) chooser.focused = value;
          },
          handleInput: (data: string) => list.handleInput(data),
          render: (width: number) => {
            const [line] = border.render(width);
            return [line, truncateToWidth("Pi utils", width), ...wrapTextWithAnsi(hint, width), "", ...list.render(width), "", ...wrapTextWithAnsi(levelsHint, width), line];
          },
          invalidate: () => list.invalidate(),
        };
      }, { blocked: { kind: "question", message: "Configure pi-utils" } });
      autocomplete.install(ctx);
    },
  });
}
