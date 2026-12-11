import { join } from "node:path";
import { DynamicBorder, getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { registerCodemodeGuide, registerWorkerCodemodeGuide } from "./codemode-guide.ts";
import { registerCompact } from "./compact.ts";
import { registerReadDescription } from "./read-description.ts";
import { registerReadGuard, registerWorkerReadGuard } from "./read-guard.ts";
import { CONFIG_FILE, FEATURES, defaults, readConfig, writeEnabled, type Config } from "./config.ts";

const configFile = () => join(getAgentDir(), CONFIG_FILE);
/** How long after a reload this instance's worker extensions stay registered: a next instance replaces them sooner; none does when the reload disabled pi-utils. */
export const RELOAD_GRACE_MS = 5_000;

export default function (pi: ExtensionAPI) {
  let config: Config = defaults();
  /** Set when pi-utils.json did not load: /utils then refuses to overwrite the user's file. */
  let loadError: string | undefined;

  /** Rereads pi-utils.json, so an edit made since session_start is used and a fixed file is no longer an error. */
  function reload(notify?: ExtensionContext["ui"]["notify"]) {
    try { config = readConfig(configFile()); loadError = undefined; } catch (error: unknown) { config = defaults(); loadError = error instanceof Error ? error.message : String(error); notify?.(`pi-utils: ${loadError}`, "error"); }
    return loadError === undefined;
  }

  // Registered at load, and again by each session start: a shutdown that is no reload withdraws the guide. A reload withdraws
  // it after RELOAD_GRACE_MS, which leaves a next instance's registration in place and removes it when the reload disabled pi-utils.
  let unregisterGuide: (() => void) | undefined;
  let unregisterReadGuard: (() => void) | undefined;
  let withdrawTimer: ReturnType<typeof setTimeout> | undefined;
  const withdrawGuide = () => { clearTimeout(withdrawTimer); withdrawTimer = undefined; unregisterGuide?.(); unregisterGuide = undefined; unregisterReadGuard?.(); unregisterReadGuard = undefined; };
  const offerGuide = () => {
    clearTimeout(withdrawTimer);
    withdrawTimer = undefined;
    unregisterGuide ??= registerWorkerCodemodeGuide(() => { reload(); return config.codemodeGuide.enabled; });
    unregisterReadGuard ??= registerWorkerReadGuard();
  };

  pi.on("session_start", async (_event, ctx) => { offerGuide(); registerReadDescription(pi, ctx); reload((message, level) => ctx.ui.notify(message, level)); });
  pi.on("session_shutdown", async (event) => {
    if (event.reason !== "reload") withdrawGuide();
    else { clearTimeout(withdrawTimer); withdrawTimer = setTimeout(withdrawGuide, RELOAD_GRACE_MS); withdrawTimer.unref?.(); }
  });

  registerCompact(pi, (ctx) => { reload((message, level) => ctx.ui.notify(message, level)); return config; });
  registerCodemodeGuide(pi, (ctx) => { reload(ctx && ((message, level) => ctx.ui.notify(message, level))); return config; });
  registerReadGuard(pi);
  offerGuide();

  pi.registerCommand("utils", {
    description: "Turn pi-utils features on or off",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/utils needs interactive Pi", "warning"); return; }
      if (!reload()) { ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); return; }
      const hint = `Saved to ${configFile()}. Set compact.model there ("provider/id") to summarize with another model.`;
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        const border = new DynamicBorder((text) => theme.fg("border", text));
        const items = FEATURES.map((feature) => ({ id: feature.id, label: feature.label, description: feature.description, currentValue: config[feature.id].enabled ? "on" : "off", values: ["off", "on"] }));
        const list = new SettingsList(items, Math.max(3, items.length), getSettingsListTheme(), (id, value) => {
          // The file may have changed since the list opened: the toggle is applied to what it holds now.
          if (!reload()) { list.updateValue(id, value === "on" ? "off" : "on"); ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); tui.requestRender(); return; }
          const before = config;
          config = { ...config, [id]: { ...config[id as keyof Config], enabled: value === "on" } };
          try { writeEnabled(configFile(), id as keyof Config, value === "on"); } catch (error) { config = before; list.updateValue(id, before[id as keyof Config].enabled ? "on" : "off"); ctx.ui.notify(`pi-utils: ${error instanceof Error ? error.message : String(error)}`, "error"); }
          tui.requestRender();
        }, () => done());
        return {
          handleInput: (data: string) => list.handleInput(data),
          render: (width: number) => {
            const [line] = border.render(width);
            return [line, truncateToWidth("Pi utils", width), ...wrapTextWithAnsi(hint, width), "", ...list.render(width), line];
          },
          invalidate: () => list.invalidate(),
        };
      });
    },
  });
}
