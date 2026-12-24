import { contentText, type Usage } from "@earendil-works/pi-ai";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderFakeCursor, sliceByColumn, visibleWidth, type EditorComponent } from "@earendil-works/pi-tui";
import { addUsage } from "@minhtri2710/pi-durable-shared/isolated-session";
import { demoteModel } from "@minhtri2710/pi-durable-shared/cooldowns";
import { isTransientModelError, resolveLevel, type LevelsConfig } from "@minhtri2710/pi-durable-shared/levels";
import { resolveModel } from "@minhtri2710/pi-durable-shared/model";
import { continuation, recentTalk, requestCompletion } from "./autocomplete-request.ts";

/** The pause in typing before a request, how long one may take, and how long none is sent after a failed one. */
export const PAUSE_MS = 400, TIMEOUT_MS = 10_000, RETRY_AFTER_MS = 60_000;
const MIN_DRAFT = 3;

type Settings = { enabled: boolean; model?: string; levels: LevelsConfig };
/** What Pi's editor offers beyond the EditorComponent contract. */
type TextEditor = EditorComponent & { getCursor(): { line: number; col: number }; getLines(): string[]; isShowingAutocomplete(): boolean; insertTextAtCursor(text: string): void; getPaddingX(): number };
const isTextEditor = (editor: EditorComponent): editor is TextEditor =>
  ["getCursor", "getLines", "isShowingAutocomplete", "insertTextAtCursor", "getPaddingX"].every((
    method) => typeof (editor as unknown as Record<string, unknown>)[method] === "function");

function atEnd(editor: TextEditor) {
  const lines = editor.getLines(), { line, col } = editor.getCursor();
  return line === lines.length - 1 && col === (lines[line] ?? "").length;
}

/** The user's messages of the session, oldest first. */
const sentMessages = (ctx: ExtensionContext) =>
  ctx.sessionManager
    .buildContextEntries()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user"
        ? [typeof entry.message.content === "string" ? entry.message.content : contentText(entry.message.content)]
        : []);

/** Draws `suggestion` after the cursor of the editor's rendered `lines`: its first character under the cursor, what does not fit on rows below. */
export function withSuggestion(lines: readonly string[], suggestion: string, width: number, paddingX: number, dim: (text: string) => string): readonly string[] {
  const cursor = renderFakeCursor(" ");
  const row = lines.findIndex((line) => line.includes(cursor));
  if (row < 0) return lines;
  const before = lines[row]!.slice(0, lines[row]!.indexOf(cursor));
  const [first = ""] = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(suggestion)].map((item) => item.segment);
  const content = Math.max(1, width - paddingX * 2);
  const room = width - paddingX - visibleWidth(before) - visibleWidth(first);
  // No room for even the first character: the cursor stays as it is, and the whole suggestion goes below.
  const inline = room >= 0;
  let rest = inline ? suggestion.slice(first.length) : suggestion;
  const take = (columns: number) => {
    const part = columns > 0 ? sliceByColumn(rest, 0, columns, true) : "";
    rest = rest.slice(part.length);
    return part;
  };
  const head = inline ? take(room) : "";
  const rows = [inline ? `${before}${renderFakeCursor(first)}${head ? dim(head) : ""}${" ".repeat(Math.max(0, width - visibleWidth(before) - visibleWidth(first) - visibleWidth(head)))}` : lines[row]!];
  while (rest) {
    const part = take(content);
    if (!part) break;
    rows.push(`${" ".repeat(paddingX)}${dim(part)}${" ".repeat(Math.max(0, width - paddingX - visibleWidth(part)))}`);
  }
  return [...lines.slice(0, row), ...rows, ...lines.slice(row + 1)];
}

/**
 * Suggests, in dim text after the cursor, how the message being typed goes on; tab takes it. A suggestion belongs to the
 * exact draft it was made for, so any other change of the text hides it. `install` puts the editor in place once the
 * feature is on; turned off again, that editor does nothing extra.
 */
export function registerAutocomplete(pi: ExtensionAPI, getSettings: () => Settings) {
  let installed = false, closed = false, warned = false, pausedUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined, request: AbortController | undefined;
  let suggestion: { draft: string; text: string } | undefined;
  /** What the requests since the last sent message used, by model: recorded once per message, not once per pause in typing. */
  const spent = new Map<string, { provider: string; model: string; usage: Usage }>();

  const cancel = () => { clearTimeout(timer); timer = undefined; request?.abort(); request = undefined; };
  const stop = () => { cancel(); suggestion = undefined; };
  const record = (provider: string, model: string, usage: Usage) => {
    if (!usage.totalTokens) return;
    const key = `${provider}/${model}`, sum = spent.get(key);
    spent.set(key, { provider, model, usage: sum ? addUsage(sum.usage, usage) : usage });
  };
  const flush = () => {
    for (const { provider, model, usage } of spent.values()) pi.appendUsage({ kind: "autocomplete", provider, model, usage });
    spent.clear();
  };

  const pickModel = (ctx: ExtensionContext, settings: Settings) => {
    const spec = settings.model ? resolveModel(ctx.modelRegistry, settings.model) : resolveLevel(ctx.modelRegistry, "easy", settings.levels, { reserve: false });
    return spec ? ctx.modelRegistry.find(spec.provider, spec.modelId) : ctx.model;
  };

  async function suggest(ctx: ExtensionContext, draft: string, usable: () => boolean, show: () => void) {
    const own = request = new AbortController();
    const fail = (message: string) => {
      pausedUntil = Date.now() + RETRY_AFTER_MS;
      if (!warned) ctx.ui.notify(`pi-utils autocomplete: ${message}`, "warning");
      warned = true;
    };
    try {
      const model = pickModel(ctx, getSettings());
      if (!model) return fail("no model is selected");
      const talk = recentTalk(ctx.sessionManager.buildContextEntries().flatMap((entry) => entry.type === "message" ? [entry.message] : []));
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const reply = await requestCompletion(ctx.modelRegistry, model, draft, talk, AbortSignal.any([own.signal, timeout]));
      record(reply.provider, reply.model, reply.usage);
      if (own.signal.aborted || timeout.aborted) return;
      if (reply.stopReason === "error") {
        // A model picked from the easy level is skipped from here on, so the next request goes to another one.
        const settings = getSettings(), spec = `${model.provider}/${model.id}`;
        if (!settings.model && settings.levels.easy?.some((entry) => entry.model === spec) && isTransientModelError("model_error", reply.errorMessage)) demoteModel(spec, reply.errorMessage);
        return fail(reply.errorMessage ?? "the model returned an error");
      }
      const text = continuation(draft, contentText(reply.content));
      if (!text || !usable()) return;
      suggestion = { draft, text };
      show();
    } catch (error) {
      if (!own.signal.aborted) fail(error instanceof Error ? error.message : String(error));
    } finally { if (request === own) request = undefined; }
  }

  function install(ctx: ExtensionContext) {
    if (installed || ctx.mode !== "tui" || !getSettings().enabled) return;
    installed = true;
    const existing = ctx.ui.getEditorComponent();
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor: EditorComponent = existing ? existing(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      // An editor from another extension may lack what this needs: it stays as it is.
      if (!isTextEditor(editor)) return editor;
      // Pi fills the recall of the editor it has when it draws the session; this one is newer after a reload, a resume or /utils.
      for (const text of sentMessages(ctx)) editor.addToHistory?.(text);
      const shown = () => suggestion && !editor.isShowingAutocomplete() && suggestion.draft === editor.getText() && atEnd(editor) ? suggestion.text : undefined;
      const handleInput = editor.handleInput.bind(editor), render = editor.render.bind(editor);
      editor.handleInput = (data) => {
        const text = shown();
        if (text && keybindings.matches(data, "tui.input.tab")) { stop(); editor.insertTextAtCursor(text); return; }
        const before = editor.getText();
        handleInput(data);
        // The editor outlives this instance while other extensions still shut down.
        if (closed) return;
        const draft = editor.getText();
        if (draft === before) return;
        const added = draft.startsWith(before) ? draft.slice(before.length) : "";
        // Typing what is suggested keeps the rest of it, without a new request.
        if (text && added && text.length > added.length && text.startsWith(added)) { suggestion = { draft, text: text.slice(added.length) }; return; }
        stop();
        // Only typing on asks for more: not a recalled message, a deletion, or a command.
        if (!before || !added || draft.trim().length < MIN_DRAFT || /^\s*[/!]/.test(draft) || !atEnd(editor)) return;
        if (Date.now() < pausedUntil || !getSettings().enabled) return;
        const usable = () => editor.getText() === draft && atEnd(editor) && !editor.isShowingAutocomplete();
        timer = setTimeout(() => { if (usable()) void suggest(ctx, draft, usable, () => tui.requestRender()); }, PAUSE_MS);
        timer.unref?.();
      };
      editor.render = (width) => {
        const lines = render(width), text = shown();
        return text ? withSuggestion(lines, text, width, Math.min(editor.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2))), (part) => ctx.ui.theme.fg("dim", part)) : lines;
      };
      return editor;
    });
  }

  pi.on("session_start", async (_event, ctx) => install(ctx));
  pi.on("input", async () => { stop(); flush(); });
  pi.on("session_shutdown", async () => { closed = true; stop(); flush(); });
  return { install };
}
