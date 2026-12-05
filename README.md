# pi-utils

One Pi extension for small utilities, each with its own on/off switch. Run `/utils` to toggle them. The choices are saved in `<agent dir>/pi-utils.json` (usually `~/.pi/agent/pi-utils.json`). Every feature starts off.

## Features

### compact

Replaces Pi's compaction prompt, for `/compact` and automatic compaction. It hooks `session_before_compact` and summarizes the old messages with the `buildPrompt()` helper in `compact.ts`.

- The text after `/compact` goes into the prompt as `Additional Instructions`.
- The model writes an `<analysis>` block and a `<summary>` block. Only the `<summary>` body is saved to the session. If the reply has no `<summary>` tag, the whole reply is saved.
- Pi's `<read-files>` and `<modified-files>` lists are appended, merged with the previous compaction's lists.
- It uses the session model, or `compact.model` when that is set, with the session's thinking level on a reasoning model, as Pi's own summarizer does.
- If the summary fails (model missing, error, token cap hit, tool call, empty reply), the compaction is cancelled and an error is shown, so a failure is never hidden behind Pi's prompt.
- Overflow recovery is the exception: Pi never retries a cancelled one, so the turn would stop over the context window. There a failure shows a warning and Pi's own compaction runs instead.
- If another extension also handles compaction (for example pi-vcc) and its handler runs after this one, its result replaces this one — the last handler wins. A warning then names the winner; turn one of the two off.

### codemode-guide

Adds rules to the `codemode` tool's prompt guidelines, so any model uses it more reliably. It hooks `before_agent_start` and appends the rules from `CODEMODE_GUIDELINES` in `codemode-guide.ts` to `systemPromptOptions.toolGuidelines.codemode`. Pi renders them only while the codemode tool is selected.

- Look up a tool before calling it: `searchTools`, `describeNamespace` or `ALL_TOOLS`. MCP tools are flat: `tools.mcp__<server>__<tool>`.
- When unsure a path exists, find it first instead of guessing.
- Keep `store()` for small state (at most 262144 characters per value).
- Isolate independent calls with `Promise.allSettled`.
- Fix a failing script from its error message instead of retrying it unchanged.
- `read` shows at most 2000 lines or 50KB, so never write its result back; change files with `edit`, or with `node` and `fs` through `bash`, and page with `offset` and `limit`.

The rules also reach durable workers (pi-swarm, pi-teamwork, the pi-orchestrator executor) that have code mode on. pi-utils adds a worker extension, `workers.ext.pi-utils-codemode-guide`, to pi-durable-shared's worker extension registry; its prompt section renders the rules only while the worker is offered the `codemode` tool. The same `/utils` switch controls it. A worker already running picks it up when its runtime is next opened.

## pi-utils.json

```json
{
  "compact": {
    "enabled": true,
    "model": "provider/id"
  },
  "codemodeGuide": {
    "enabled": true
  }
}
```

`model` is optional. A malformed file is reported at session start, and `/utils` will not overwrite it until you fix it.

## Load

Add the package directory to `packages` or `extensions` in `~/.pi/agent/settings.json`, or run `pi --extension /path/to/pi-utils/index.ts`.

## Develop

```
npm install
npm run typecheck
npm test
```
