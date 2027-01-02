# Freehand setup

[Freehand](https://github.com/microsoft/FreeHand) is a coding agent whose model
clears its own context while it works. The bridge runs it from Telegram through
its command line. Install Freehand 0.1.6 or later as the Linux user who runs
the bridge, then sign in.

```sh
freehand --version
freehand login
freehand status
```

The bridge needs a working systemd user manager with cgroup v2: every task runs
in its own scope, so that a stop or a crash of the bridge also ends the running
task and everything it started.

## Trust the project folder

Freehand reads `AGENTS.md` and the project's skills only in a folder you trust.
Until then it skips them without a word in the chat, and the agent knows nothing
about Telegram or the history search.

`thc init` asks about this and saves your answer in Freehand's settings, for the
whole Git repository. Without a terminal, or to change an earlier "no", use the
flag. It also works while the bridge runs:

```sh
thc init --trust-folder
```

Freehand decides this when a conversation starts. If you trust the folder later,
send `/new` in Telegram.

## First install

Run the installer from the project folder:

```bash
thc_install=$(curl -fsSL https://raw.githubusercontent.com/mikhailsal/telegram-harness-cli/main/install.sh) &&
  bash -c "$thc_install" thc-install --harness freehand --sandbox danger-full-access
```

Add `--source` to build the main branch when the packaged release does not
include Freehand yet.

Freehand has no sandbox of its own, so `danger-full-access` is the only mode the
bridge accepts. The agent runs commands with the rights of the bridge user and
never asks for approval.

## Switch an existing bot

While the bridge is idle, run this in the project folder:

```sh
thc init --harness freehand --sandbox danger-full-access
```

The bot, the queue, and the Telegram history stay. Freehand starts a separate
conversation. Switch back with `--harness codex`, `agy`, or `claudecode`, and
set `--sandbox` again if you used a stricter mode before.

The executable defaults to `freehand`. To use another one, stop the bridge, set
`freehand.executable` in `.thc/config.json`, and run `thc doctor`. Switching to
another agent clears this setting. If you use `FREEHAND_HOME`, the bridge
service needs it in its environment too.

## Daily use

- Messages wait in the queue while a task runs. Steering is not available.
- `/stop` interrupts the task the way Ctrl+C does in the terminal. The
  conversation keeps what was done so far. Commands that the task started in the
  background end too, as they do after a task that failed. After a task that
  finished normally they keep running, for example a development server. Neither
  `/stop` nor `thc stop` ends those: ask the agent, or stop them yourself.
- `/new` starts a new conversation on the next message.
- `/model` and `/effort` apply from the next task. `/model` offers the models of
  the service you signed in to. The levels depend on the model. Vertex AI has no
  list of its models: choose one in Freehand.
- `/compact` makes Freehand summarize the older part of the conversation. This
  is separate from the cleaning the model does on its own.
- `/usage`, `/fast`, `/mode`, approval cards, and `thc attach` are not
  available.

Freehand always keeps about the last 20,000 tokens as they are. When the
conversation is shorter, `/compact` says that there is nothing to compact and
does not call the model.

Freehand has no command for a compaction outside its terminal. The bridge lowers
the threshold in the session's `config.json` for one short run. It puts the
previous value back as soon as Freehand has read the file, also after a crash,
and checks before each later task that no terminal wrote the lowered value back.

If the same conversation is open in a Freehand terminal, avoid two things in the
second or two after `/compact`: changing settings there, because the change can
be lost, and opening the conversation, because that terminal would keep the
lowered threshold until you close it.

## Move between Telegram and the terminal

Both sides can work on the same conversation, one after the other. To continue
in Telegram what you began in a terminal, find the ID and run `thc resume` in
the project folder:

```sh
freehand sessions
thc resume 20270102-101500-a1b2c3
```

The start of an ID is enough when it means one conversation. The command
restarts a running bridge, and the next message in Telegram continues the
conversation. It refuses while the bridge or the terminal works on a task, and
it accepts only conversations of this folder. The chat does not show what was
said in the terminal, but the agent remembers it. The previous Telegram
conversation stays in Freehand: return to it with the same command.

For the other direction, open the conversation by its ID. `freehand -c` and the
list of `freehand --resume` leave out conversations that began in Telegram.

```sh
freehand --resume 20270102-111500-d4e5f6
```

What to expect:

- A terminal that is open but idle does not get in the way. While a task runs on
  one side, the other side cannot start one. Messages from Telegram do not wait
  for the terminal: the bridge reports that the conversation is busy, and you
  send the message again.
- An open terminal takes in the work done from Telegram when you send the next
  message there, but it does not show that work.
- Tasks from the terminal do not appear in Telegram or in `thc search`.
- A model or effort chosen with `/model` or `/effort` in Telegram also applies
  to the continued conversation, but only to tasks from Telegram.
- Whether Freehand loads `AGENTS.md` was decided when the conversation began. If
  you trusted the folder later, the agent does not know about the bridge.

## Problems

| Message or check                          | What to do                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| Freehand has no sign-in for this model    | Run `freehand login` as the bridge user and send the message again.                         |
| Running in another Freehand process       | A terminal works on a task in this conversation. When it ends, send the message once again. |
| Freehand could not find the conversation  | Its session folder was deleted. Send `/new`.                                                |
| The bridge does not support this version  | Run `thc doctor`, then update Freehand or `thc`.                                            |
| `freehandTrust` is not `trusted`          | See [Trust the project folder](#trust-the-project-folder).                                  |
| The previous worker could not be verified | Check the remaining processes, then run `thc stop` and `thc start`.                         |

After a restart the bridge continues the saved conversation. An interrupted task
is reported and not repeated; check the files before you send it again.

For a failed task, look for `freehand.turn-failed` in `thc tail --lines 200`. It
records the stage and the exit code. It leaves out the agent's own error text,
which goes only to the chat.
