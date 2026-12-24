# pi-utils reference

For people who already use pi-utils and want the details. New here? Start with the [README](../README.md).

- [Commands](#commands)
- [Settings file](#settings-file)
- [Task levels and presets](#task-levels-and-presets)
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
| `/utils presets` | Lists the presets, their levels and the models cooling down |
| `/utils preset add <name>` | Adds an empty preset to the end; the first one becomes active |
| `/utils preset use <name>` | Makes a preset the active one |
| `/utils preset remove <name>` | Removes a preset. If it was the active one, the next in the list becomes active, the first after the last |
| `/utils level <easy\|medium\|hard> add <provider/id> [thinking]` | Adds a model Pi knows to the end of a level of the active preset |
| `/utils level <level> remove <provider/id>` | Removes it |
| `/utils level <level> clear` | Empties the level |
| `/utils level <preset> <level> ...` | The same three on a preset you name |
| `/utils cooldowns clear [provider/id]` | Ends one model's cooldown, or all of them |

Adding a model that is already in the level changes its thinking level and keeps its place. Everything but `/utils` alone also works without the interactive screen.

## Settings file

`/utils` saves to `pi-utils.json` in Pi's agent folder, usually `~/.pi/agent`. These are the features with their starting values, plus two example presets:

```json
{
  "compact": { "enabled": false },
  "codemodeGuide": { "enabled": false },
  "modelFallback": { "enabled": true },
  "idleCompact": { "enabled": true, "minTokens": 200000, "minCacheTtlSeconds": 1800 },
  "bashOutput": { "enabled": true },
  "editDiff": { "enabled": true },
  "autocomplete": { "enabled": false },
  "presets": [
    {
      "name": "gpt",
      "levels": {
        "easy": [{ "model": "openai-codex/small" }],
        "hard": [{ "model": "openai-codex/large", "thinking": "high", "max": 2 }]
      }
    },
    {
      "name": "claude",
      "levels": {
        "easy": [{ "model": "anthropic/small" }],
        "hard": [{ "model": "anthropic/large" }]
      }
    }
  ],
  "activePreset": "gpt"
}
```

`compact.model` and `autocomplete.model` (`"provider/id"`) are optional. If the file is malformed, Pi reports it, pi-utils uses the starting values, and `/utils` does not overwrite the file until you fix it.

## Task levels and presets

A *level* is a list of models for one difficulty: `easy`, `medium` or `hard`. A *preset* is a named set of the three levels, for example one for the models of each provider you pay. The presets are kept in an order, and one of them is the *active* one. There is no preset at first.

Borrow and return, in plain words:

- Work goes to the active preset's models.
- When every model of a level there is out of quota (or you are not signed in to it), the same level of the next preset is used, then the one after it, wrapping round to the top of the list.
- When the quota is back, new work returns to the active preset.
- A busy model, or one at its `max`, never causes borrowing.
- When every model of the level is out of quota, the one that is back soonest is tried, so work is never refused for this.

A model that failed with a temporary error is *cooling down*: it is skipped until the reset time the error states, or for 30 minutes when the error states none. All your Pi sessions share this, also after a restart. If you bought more quota, clear it with `/utils cooldowns clear` or `c` on the preset screen.

While any level has a model, the model is told each level's models in the active preset. pi-orchestrator, pi-teamwork, pi-swarm and pi-workflow accept a level for the work they hand out. A model you name directly wins over a level. They see your levels only while pi-utils is loaded. If no model of the level is usable, they use their own default.

A level picks among models you are signed in to:

1. Models that are not cooling down, before those that are.
2. The active preset, then the following presets.
3. Models below their `max`, before those that reached it.
4. Among the rest, the least busy one wins.
5. A tie goes to the one listed first.

`max` is how many conversations may run on a model before others of the same preset are preferred. It never blocks a pick. Set it in the settings file.

A change of preset or level takes effect at the next pick in every open Pi session, without a reload.

On the settings screen, open **task presets**. In the list of presets:

| Key | Effect |
| --- | --- |
| `enter` | Edit the preset's levels |
| `space` | Make it the active preset |
| `a` | Add a preset; type its name (no spaces) |
| `r` | Rename it |
| `d` or `delete` | Remove it |
| `shift+up`, `shift+down` | Move it in the borrowing order |
| `c` | Clear all cooldowns |
| `escape` | Go back |

Inside a level:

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

- The current model must be in a level of some preset. The next model comes from the same level, the active preset first.
- The session stays on the model it moved to until you change it. Only new delegated work returns to the active preset when its quota is back.
- The failed model is cooled down, so other sessions and delegated work skip it too.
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
- **Which model.** `autocomplete.model`, else a usable model of the `easy` level, else your session's model. An `easy` model that fails with a temporary error is cooled down, so the next suggestion uses another. Choose a small, fast one: a suggestion that takes longer than 10 seconds is dropped.
- **When it stays quiet.** For slash commands and `!` shell lines, for messages under 3 characters, after deleting, with the cursor inside the text, and while Pi's own completion list is open.
- **Cost.** Each pause is one small request. What they cost is added to the session's total when you send a message.
- **Errors.** The first failure is shown once. After a failure nothing is asked for a minute.

It works only in interactive Pi. If another extension replaced the editor with one that lacks Pi's functions, nothing is suggested.

## Idle compact

*Compacting* replaces older messages with a summary. After a turn ends, a timer is set to 90% of the model's cache lifetime, counted from the last request. If Pi refreshed the cache in the meantime, the timer counts from that refresh instead. If a refresh is about to be sent when the timer is due, the timer waits for it, at most until half of the remaining cache lifetime is gone. A refresh that is skipped or fails costs only that wait. When it fires, Pi compacts if it is still idle, nothing is queued and the conversation holds at least `minTokens` tokens.

There is no timer when the model has no known cache lifetime, or one below `minCacheTtlSeconds`. Claude models from Anthropic, GitHub Copilot and Radius last 5 minutes by default and 1 hour with `PI_CACHE_RETENTION=long`, so with the starting settings they need the latter.

The summary request repeats your last request and adds the summary instruction, so the provider reads the conversation from its cache at the lower price. This also happens when `compact` is off, and it uses the instruction described under [Compact](#compact). If the cache cannot be used, for example because it expired while the computer slept, idle compaction is skipped and a message gives the reason. With `compact` on and a `compact.model` other than your current model, that model has no cache of the conversation, so the summary is made at that model's full input price. A message says so only when pi-utils has seen a request of this session on a model with a known cache lifetime; otherwise there is no message.

With a 200,000-token model, Pi's own automatic compaction usually happens first.

## Compact

Replaces the instruction Pi uses to summarize, for `/compact` and automatic compaction. Text after `/compact` is added to the instruction. It uses your current model, or `compact.model`.

While the prompt cache of your last request is still valid, the summary request continues that request and reads the conversation from the cache. Otherwise the conversation is sent as a new, uncached request with long tool results cut. That is also done when the summary runs on another model, when the conversation is too long for the model, when another extension added or removed messages in your last request, or when the model calls a tool instead of summarizing. A message gives the reason when a known cache was not used. There is none when no cache was known, for example right after you resume a session or on a model without a known cache lifetime, or when the conversation was too long.

The summary covers only the older messages. Pi keeps the newest ones word for word after it, and the request tells the model where they start.

pi-utils cannot see changes that an extension loaded after it makes to the request sent to the provider: the summary request then misses the cache, no message says so, and you pay the full input price or the higher cache-write price for the conversation.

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
