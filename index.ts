import { join } from "node:path";
import { DynamicBorder, getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { registerCompact } from "./compact.ts";
import { CONFIG_FILE, FEATURES, defaults, readConfig, writeConfig, type Config } from "./config.ts";

const configFile = () => join(getAgentDir(), CONFIG_FILE);

export default function (pi: ExtensionAPI) {
  let config: Config = defaults();
  /** Set when pi-utils.json did not load: /utils then refuses to overwrite the user's file. */
  let loadError: string | undefined;

  /** Rereads pi-utils.json, so an edit made since session_start is used and a fixed file is no longer an error. */
  function reload(ctx: Pick<ExtensionContext, "ui">) {
    try { config = readConfig(configFile()); loadError = undefined; } catch (error) { config = defaults(); loadError = (error as Error).message; ctx.ui.notify(`pi-utils: ${loadError}`, "error"); }
    return loadError === undefined;
  }

  pi.on("session_start", async (_event, ctx) => { reload(ctx); });

  registerCompact(pi, (ctx) => { reload(ctx); return config; });

  pi.registerCommand("utils", {
    description: "Turn pi-utils features on or off",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/utils needs interactive Pi", "warning"); return; }
      if (!reload({ ui: { notify: () => {} } as never })) { ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); return; }
      const hint = `Saved to ${configFile()}. Set compact.model there ("provider/id") to summarize with another model.`;
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        const border = new DynamicBorder((text) => theme.fg("border", text));
        const items = FEATURES.map((feature) => ({ id: feature.id, label: feature.label, description: feature.description, currentValue: config[feature.id].enabled ? "on" : "off", values: ["off", "on"] }));
        const list = new SettingsList(items, Math.max(3, items.length), getSettingsListTheme(), (id, value) => {
          // The file may have changed since the list opened: the toggle is applied to what it holds now.
          if (!reload({ ui: { notify: () => {} } as never })) { list.updateValue(id, value === "on" ? "off" : "on"); ctx.ui.notify(`pi-utils: fix ${configFile()} first, so changes do not overwrite it: ${loadError}`, "error"); tui.requestRender(); return; }
          const before = config;
          config = { ...config, [id]: { ...config[id as keyof Config], enabled: value === "on" } };
          try { writeConfig(configFile(), config); } catch (error) { config = before; list.updateValue(id, before[id as keyof Config].enabled ? "on" : "off"); ctx.ui.notify(`pi-utils: ${(error as Error).message}`, "error"); }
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
