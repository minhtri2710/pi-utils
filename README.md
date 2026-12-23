# pi-utils

pi-utils adds small fixes to Pi for long sessions: it switches models when yours fails, shows the model more of a command's output, and can shrink a long conversation before it gets expensive. One screen turns each on or off.

![The /utils screen: six features with on or off beside each, and a row for task levels](docs/images/utils.png)

## What you can do with it

- **Keep going when a model fails.** If your model is rate limited, out of quota or overloaded, Pi moves to the next model on your list and runs the step again.
- **Show the model the start of long output.** Pi normally keeps only the end of a long command's output. pi-utils keeps the start too, where the first error often is.
- **Show the model what it changed.** After an edit, the model sees the changed lines, not just "done".
- **Summarize while you are away.** Pi can shrink a large, idle conversation to a summary while the provider's prompt cache is still warm. The *prompt cache* is the provider's short-term memory of your conversation, which makes repeat requests cheaper.
- **Finish your sentences.** While you type, a small model suggests how your message goes on, in dim text. Press `tab` to take it.
- **Choose models by difficulty.** List the models for easy, medium and hard tasks. Extensions that hand work to other agents then pick from your list.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-utils
```

Restart Pi, then type `/utils`. Use the arrow keys to move and `enter` to change a setting.

## Set up model switching

Model switching does nothing until you list your models. In `/utils`, open **task levels**, choose a level and press `a` to add a model. Add at least two to the same level, including the one you work with.

![The list for the hard level: two models in order, with the keys to add, remove, move and change thinking](docs/images/levels.png)

## What is on at the start

| Feature | At start | What it does |
| --- | --- | --- |
| `model-fallback` | on | Switches model after a temporary failure |
| `bash-output` | on | Keeps the start and end of long output |
| `edit-diff` | on | Shows the model its edits |
| `idle-compact` | on | Summarizes an idle conversation |
| `autocomplete` | off | Suggests the rest of the message you are typing |
| `compact` | off | Summarizes with its own instruction instead of Pi's |
| `codemode-guide` | off | Adds tips for Pi's *code mode*, where the model writes scripts that call tools |

## Good to know

- **Idle summaries are for very long conversations.** By default they start at 200,000 *tokens*, the units a model counts text in.
- **They usually need one more setting.** They wait for a cache that lasts at least 30 minutes, and Pi's default is shorter. Set the environment variable `PI_CACHE_RETENTION=long` on a model that offers it, such as Claude.
- **Autocomplete sends what you type before you press enter.** Each pause in typing goes to a model, with your last few messages. That is why it is off at the start.
- **A model switch stays.** You keep the new model until you change it back. A notice tells you which model replaced which, and why.
- **Scripts cannot save a cut-off file.** When a file is too long to read in one go, a code mode script's read fails instead of passing off the first part as the whole. This is always on.

Settings, exact rules and task levels are in the [reference](docs/reference.md).
