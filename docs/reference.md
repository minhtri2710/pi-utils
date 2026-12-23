# pi-utils reference

For people who already use pi-utils and want the details. New here? Start with the [README](../README.md).

- [Commands](#commands)
- [Settings file](#settings-file)
- [Task levels](#task-levels)
- [Model fallback](#model-fallback)
- [Bash output](#bash-output)
- [Edit diff](#edit-diff)
- [Autocomplete](#autocomplete)
- [Idle compact](#idle-compact)
- [Compact](#compact)
- [Code mode guide](#code-mode-guide)
- [Always on](#always-on)
- [Working on pi-utils](#working-on-pi-utils)

## Commands

| Command | Effect |
| --- | --- |
| `/utils` | Opens the settings screen (interactive Pi only) |
| `/utils levels` | Shows the models of each level |
| `/utils level <easy\|medium\|hard> add <provider/id> [thinking]` | Adds a model Pi knows to the end of a level |
| `/utils level <level> remove <provider/id>` | Removes it |
| `/utils level <level> clear` | Empties the level |

Adding a model that is already in the level changes its thinking level and keeps its place.

## Settings file

`/utils` saves to `pi-utils.json` in Pi's agent folder, usually `~/.pi/agent`. These are the features with their starting values, plus an example level:

```json
{
  "compact": { "enabled": false },
  "codemodeGuide": { "enabled": false },
  "modelFallback": { "enabled": true },
  "idleCompact": { "enabled": true, "minTokens": 200000, "minCacheTtlSeconds": 1800 },
  "bashOutput": { "enabled": true },
  "editDiff": { "enabled": true },
  "autocomplete": { "enabled": false },
  "levels": {
    "hard": [{ "model": "provider/id", "thinking": "high", "max": 2 }, { "model": "provider/other" }]
  }
}
```

`compact.model` and `autocomplete.model` (`"provider/id"`) are optional. If the file is malformed, Pi reports it, pi-utils uses the starting values, and `/utils` does not overwrite the file until you fix it.

## Task levels

A *level* is a list of models for one difficulty: `easy`, `medium` or `hard`. No level has a model at first.

While any level has one, the model is told the lists. pi-orchestrator, pi-teamwork, pi-swarm and pi-workflow accept a level for the work they hand out. A model you name directly wins over a level. They see your levels only while pi-utils is loaded. If no model of the level is usable, they use their own default.

A level picks among models you are signed in to:

1. Models that recently failed come last, for 30 minutes.
2. Models that reached their `max` come after those below it.
3. Among the rest, the least busy one wins.
4. A tie goes to the one listed first.

`max` is how many conversations may run on a model before others are preferred. It never blocks a pick. Set it in the settings file.

On the settings screen, inside a level:

| Key | Effect |
| --- | --- |
| `a` | Add a model; type to search |
| `d` or `delete` | Remove the selected model |
| `shift+up`, `shift+down` | Move it in the list |
| `t` | Change its thinking level |
| `escape` | Go back |

Each change is saved at once. A model that is no longer available is marked `(not available)`.

## Model fallback

It acts when a run in your session ends on a temporary model error after Pi's own retries: a rate limit, quota or usage limit, overload, server error or lost connection. It does not act when you press Escape, or on a sign-in or bad request error.

- The current model must be in a level. The next model comes from the levels that list it.
- The new model uses its thinking level from the list, if it has one.
- The failed answer is taken out of what the model reads. It stays in the transcript.
- A hidden note in the session tells the model what happened.
- One message from you causes at most 8 switches.
- With no model left, the error stays and a notice lists the models tried.

Agents started by the extensions above switch models on their own. pi-utils records their switches as hidden notes in your session.

## Bash output

Pi shows the model at most 2000 lines or 50KB from the end of a command's output. With this on, the same budget is split: about a third from the start, two thirds from the end. Between them the model gets the number of lines left out and the path of the full output.

It also keeps only the last frame of progress bars. Code mode scripts get the output unchanged.

## Edit diff

After a successful edit, the changed lines with line numbers are added to the model's result, up to 3000 characters.

## Autocomplete

When you pause while typing a message, a model suggests how it goes on, in dim text after the cursor. `tab` takes the suggestion. Typing the same words keeps the rest of it; typing anything else hides it. A suggestion is never sent unless you take it.

- **What is sent.** Each pause of 0.4 seconds sends the message you are typing (its last 2,000 characters) and the last 6 things you and the model said (1,200 characters of each) to the model's provider. Tool calls and their results are left out. Leave it off if you type things that must not leave your machine before you press enter.
- **Which model.** `autocomplete.model`, else a usable model of the `easy` level, else your session's model. Choose a small, fast one: a suggestion that takes longer than 10 seconds is dropped.
- **When it stays quiet.** For slash commands and `!` shell lines, for messages under 3 characters, after deleting, with the cursor inside the text, and while Pi's own completion list is open.
- **Cost.** Each pause is one small request. What they cost is added to the session's total when you send a message.
- **Errors.** The first failure is shown once. After a failure nothing is asked for a minute.

It works only in interactive Pi. If another extension replaced the editor with one that lacks Pi's functions, nothing is suggested.

## Idle compact

*Compacting* replaces older messages with a summary. After a turn ends, a timer is set to 90% of the model's cache lifetime. When it fires, Pi compacts if it is still idle, nothing is queued and the conversation holds at least `minTokens` tokens.

There is no timer when the model has no known cache lifetime, or one below `minCacheTtlSeconds`. Claude models from Anthropic, GitHub Copilot and Radius last 5 minutes by default and 1 hour with `PI_CACHE_RETENTION=long`, so with the starting settings they need the latter.

With a 200,000-token model, Pi's own automatic compaction usually happens first.

## Compact

Replaces the instruction Pi uses to summarize, for `/compact` and automatic compaction. Text after `/compact` is added to the instruction. It uses your current model, or `compact.model`.

If the summary fails, compaction is cancelled and an error is shown. The exception is when the conversation is already too long for the model: then Pi's own compaction runs and a warning is shown.

If another extension also replaces compaction, one result wins and a warning asks you to turn one off.

## Code mode guide

Adds short rules to the instructions for the `codemode` tool: how MCP tool names are written, to check that paths exist, and not to write a cut-off read back to a file. It matters only when code mode is on. Code mode is off in Pi by default; add `"defaultTools": ["+codemode"]` to Pi's `settings.json` to turn it on. Agents started by the extensions above get the rules too.

## Always on

- **Read guard.** A `read` shows at most 2000 lines or 50KB. When a code mode script gets a cut-off read, the call fails, so the script cannot save the part as the whole file. Reads the model makes directly are not affected. This covers agents started by the extensions above too.
- **Read description.** Devin's content filter rejects the wording of Pi's `read` tool, so pi-utils rewords its first sentence. It leaves a `read` that another extension replaced.

## Working on pi-utils

```sh
npm install
npm run typecheck
npm test
pi --extension /path/to/pi-utils/index.ts
```
