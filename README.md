# pi-utils

One Pi extension for small utilities, each with its own on/off switch. Run `/utils` to toggle them. The choices are saved in `<agent dir>/pi-utils.json` (usually `~/.pi/agent/pi-utils.json`). Every feature starts off, except model-fallback, idle-compact, bash-output, edit-diff and image-path.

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

- MCP tools are flat: `tools.mcp__<server>__<tool>`, with each character not valid in a JavaScript identifier replaced by `_` (`mcp__dev-radius__search` is `tools.mcp__dev_radius__search`). Looking up APIs with `api()` is already in Pi 1.10.0's codemode description, so it is not repeated here.
- When unsure a path exists, find it first instead of guessing.
- Keep `store()` for small state (at most 262144 characters per value).
- Isolate independent calls with `Promise.allSettled`.
- Fix a failing script from its error message instead of retrying it unchanged.
- `read` shows at most 2000 lines or 50KB, so never write its result back; change files with `edit`, or with `node` and `fs` through `bash`, and page with `offset` and `limit`.

The rules also reach durable workers (pi-swarm, pi-teamwork, the pi-orchestrator executor) that have code mode on. pi-utils adds a worker extension, `workers.ext.pi-utils-codemode-guide`, to pi-durable-shared's worker extension registry; its prompt section renders the rules only while the worker is offered the `codemode` tool. The same `/utils` switch controls it. A worker already running picks it up when its runtime is next opened. This extension and the read guard's are withdrawn when the session shuts down; on `/reload` they stay registered for 5 seconds, so the reloaded instance's registration replaces them without a gap, and when the reload disabled pi-utils, they are withdrawn once that time passes.

### model-fallback

On by default; turn it off in `/utils` or with `"modelFallback": { "enabled": false }`. It acts only when the session's model is listed in a task difficulty level (see below), so with no levels it does nothing.

Pi retries a failed request on the same model and then stops. When a run in the main session still ends on a model error that is transient (`isTransientModelError` in pi-durable-shared: rate limit, 429, 5xx, 529, overloaded, connection failures, or a cooldown, quota or usage limit; not an abort, 400, 401, 403 or an auth error), pi-utils switches the session to the next model of the levels that list the current one, in their configured order, skipping models without credentials and models already tried (`fallbackModel`), with that entry's thinking level when it has one. A notice names the old and new model and the error. It then runs the failed turn again on the new model: in `agent_before_settle` it omits the failed answer from the model context (a `context_edit` entry; the transcript keeps it) and requests one continuation.

- With no model left, the error stays and a notice lists the models tried.
- The tried models are forgotten on each new user input and after a turn that completes.
- One user input switches models at most 8 times, so a run on which every model keeps failing still ends.
- An aborted run (Escape) never switches.
- The switch is a normal model change: it is recorded in the session and stays after the run. The failed model is passed over for 30 minutes, then picked again in its turn.
- Each switch, and running out of models, leaves a hidden note in the session (custom message `pi-model-fallback`, not shown in the chat), such as `[model fallback] main session: p/a failed (429 …); continuing on p/b. p/a is skipped for 30 minutes.` The continued run reads it in place of the failed answer.

Plans that pi-orchestrator runs in the main session are covered by this. Durable workers (pi-teamwork, pi-workflow, pi-swarm, the pi-orchestrator executor) do their own fallback with the same functions and report each switch for the session that delegated the work; pi-utils adds the same hidden note there, naming the worker, after the current turn and without starting one.

### idle compact

On by default; turn it off in `/utils` or with `"idleCompact": { "enabled": false }`. Like Claude Code, it compacts a session that sits idle with a large context shortly before the provider's prompt cache expires, so the next message sends a summary instead of reprocessing the whole context at full price.

- The cache lifetime is the model's `promptCache` for the retention Pi uses: `long` when `PI_CACHE_RETENTION=long`, else `short`. A model with no lifetime, or one shorter than `minCacheTtlSeconds` (default 1800, so the 5-minute tier is skipped), gets no timer.
- One timer is armed at 90% of that lifetime after the last request settled (`agent_settled`), and re-armed at each cache refresh Pi's cache warming decides to send (`cache_warming_decision` with action `warm`). `agent_start`, `model_select` and session shutdown cancel it. It never keeps the process alive.
- When it fires, it compacts with `ctx.compact()` only if the feature is still on, Pi is idle with nothing queued, and the context holds at least `minTokens` (default 200000). It then notifies `Compacted while idle, before the prompt cache expired`, or shows an error; a failure is not retried.
- Cache warming interaction: while warming keeps the cache alive, each refresh re-arms the timer, so it fires only after warming stops. The event fires before the refresh and a later handler may still override it, so the timer can count from a refresh that did not happen; then it fires early, never late.
- With a 200K-window model, auto-compaction near the limit usually runs first, so idle compaction mainly applies to larger windows.

### bash output

On by default; turn it off in `/utils` or with `"bashOutput": { "enabled": false }`. Pi shows the model only the last 2000 lines or 50KB of a long bash output, so the command's start (the first error, a header) is lost. A `tool_result` handler changes the text the model sees:

- When the output was truncated, the text is rebuilt from Pi's full-output file: about the first third and the last two thirds of the same 2000-line and 50KB budget, cut on line boundaries. A single line longer than its share is cut inside, at a character boundary. Between them a marker gives the omitted lines and size and the file's path, with an `rg -n` and a `sed -n` command for it. A non-zero exit keeps Pi's `Command exited with code N` line. If the file cannot be read, Pi's own tail stays.
- Progress-bar frames are collapsed: each line keeps only the text after its last carriage return; a `\r\n` only ends the line.

Only the model's text changes. A codemode script gets bash's `structuredContent` (`output`, `truncated`, `full_output_path`, `exit_code`, ...) exactly as Pi made it, so the handler passes it back with the new text instead of letting Pi drop it.

### edit diff

On by default; turn it off in `/utils` or with `"editDiff": { "enabled": false }`. Pi tells the model only `Successfully replaced N block(s) in <path>.`; the diff goes to the screen. This appends Pi's own diff of the edit (changed lines with `+`/`-` and line numbers, and a few lines of context) to that text, cut on a line boundary at 3000 characters with a marker. Failed edits are left alone. Edit has no structured output, so scripts see the same text.

### image path

On by default; turn it off in `/utils` or with `"imagePath": { "enabled": false }`. An image `read` tells the model `Read image file [image/png]`, so several images read in a row cannot be told apart. This names the file: `Read image file shots/a.png [image/png]`, in the model's text and in the `note` that codemode scripts receive.

### read guard

Always on, with no switch in `/utils`. A `read` shows at most 2000 lines or 50KB of a file. A codemode script that took that text for the whole file and wrote it back with `write` would cut the file. So when a script's call to `read` comes back truncated, pi-utils turns it into an error that names the file and the limit, and the script's call rejects instead of resolving with the cut text.

It applies in the Pi session (a `tool_result` handler) and in durable workers (the worker extension `workers.ext.pi-utils-read-guard`, an `afterTool` hook on nested calls). It applies only to `read` calls made from a script: a `read` the model makes itself, and a `read` that is not truncated, are left alone.

To change a file from a script, use `edit`, or `node` with `fs` through `bash`. To view more of a file, page with `offset` and `limit`.

### read description

Always on, with no switch in `/utils`. Devin's content filter rejects a system prompt that holds Pi's `read` description, which the codemode section repeats. pi-utils overrides `read` at each session start with Pi's own definition and changes only the first sentence of its description, to the wording `readDescription` in pi-durable-shared gives. Durable workers get the same wording from pi-durable-shared's worker coding tools.

### task difficulty levels

No switch: nothing is set until you add a model. `levels` gives each difficulty (`easy`, `medium`, `hard`) its models in order of preference. While at least one level has a model, a `model_levels` prompt section lists them (pi-utils alone sets it), and the delegation tools (pi-orchestrator, pi-teamwork, pi-swarm, pi-workflow) accept a `level`: they use its least busy model that is known and has credentials (see `max` below), and fall back to their default when the level is unset or none is available. A model named explicitly always wins over a level. Those extensions read the levels from pi-utils while it is loaded (it registers itself as the process-wide levels provider, and withdraws on shutdown, or 5 seconds after a /reload that drops it); without pi-utils they ignore levels and never read `pi-utils.json`.

- `/utils levels` shows them.
- `/utils level <easy|medium|hard> add <provider/id> [thinking]` appends a model (adding one already there updates its thinking and keeps its place and its `max`).
- `/utils level <level> remove <provider/id>` and `/utils level <level> clear`.

The `/utils` screen lists them under the switches as one row, `task levels`, which shows each level that has models and how many (`easy 2, hard 1`), or `not set`. Enter opens a list of `easy`, `medium` and `hard` with their first model and how many follow; Enter on one opens that level's editor, which saves each change at once:

- `up`/`down` select a model; `shift+up`/`shift+down` move it in the order.
- `a` adds a model: type to search the available models, Enter adds it at the end, Escape goes back.
- `d` or `delete` removes the selected model; removing the last one unsets the level.
- `t` cycles its thinking: the default, then `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
- `escape` returns to the level list, and from there to `/utils`.

A saved model that is no longer available stays listed, marked `(not available)`.

A level picks its least busy available model. An entry's optional `max` (a positive integer, set in `pi-utils.json`) caps it: once that many conversations run on the model, the main session included, picks prefer the level's other models. It never blocks; when every model is full the least busy one is still picked. The `t` key and re-adding keep it, and `/utils levels` shows it as `(max N)`.

## pi-utils.json

```json
{
  "compact": {
    "enabled": true,
    "model": "provider/id"
  },
  "codemodeGuide": {
    "enabled": true
  },
  "modelFallback": {
    "enabled": true
  },
  "idleCompact": {
    "enabled": true,
    "minTokens": 200000,
    "minCacheTtlSeconds": 1800
  },
  "bashOutput": {
    "enabled": true
  },
  "editDiff": {
    "enabled": true
  },
  "imagePath": {
    "enabled": true
  },
  "levels": {
    "hard": [{ "model": "provider/id", "thinking": "high", "max": 2 }, { "model": "provider/other" }]
  }
}
```

`model` is optional. `idleCompact.minTokens` and `minCacheTtlSeconds` are optional positive integers. A malformed file is reported at session start, and `/utils` will not overwrite it until you fix it.

## Load

Add the package directory to `packages` or `extensions` in `~/.pi/agent/settings.json`, or run `pi --extension /path/to/pi-utils/index.ts`.

## Develop

```
npm install
npm run typecheck
npm test
```
