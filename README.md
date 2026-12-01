# pi-utils

One Pi extension for small utilities, each with its own on/off switch. Run `/utils` to toggle them. The choices are saved in `<agent dir>/pi-utils.json` (usually `~/.pi/agent/pi-utils.json`). Every feature starts off.

## Features

### compact

Replaces Pi's compaction prompt, for `/compact` and automatic compaction. It hooks `session_before_compact` and summarizes the old messages with its own prompt (`COMPACT_PROMPT` in `compact.ts`).

- The text after `/compact` goes into the prompt as `Additional Instructions`.
- The model writes an `<analysis>` block and a `<summary>` block. Only the `<summary>` body is saved to the session. If the reply has no `<summary>` tag, the whole reply is saved.
- Pi's `<read-files>` and `<modified-files>` lists are appended, merged with the previous compaction's lists.
- It uses the session model, or `compact.model` when that is set, with the session's thinking level on a reasoning model, as Pi's own summarizer does.
- If the summary fails (model missing, error, token cap hit, tool call, empty reply), the compaction is cancelled and an error is shown, so a failure is never hidden behind Pi's prompt.
- Overflow recovery is the exception: Pi never retries a cancelled one, so the turn would stop over the context window. There a failure shows a warning and Pi's own compaction runs instead.
- If another extension also handles compaction (for example pi-vcc) and its handler runs after this one, its result replaces this one — the last handler wins. A warning then names the winner; turn one of the two off.

## pi-utils.json

```json
{
  "compact": {
    "enabled": true,
    "model": "provider/id"
  }
}
```

`model` is optional. A malformed file is reported at session start, and `/utils` will not overwrite it until you fix it.

## Load

Add the package directory to `packages` or `extensions` in `~/.pi/agent/settings.json`, or run `pi --extension <path>/pi-utils/index.ts`.

## Develop

```
npm install
npm run typecheck
npm test
```
