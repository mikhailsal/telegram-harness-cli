# Testing and release acceptance

## Ship with the CI result

Before opening a PR, stage the change and run `./quality check`. Native checks
run in GitHub Actions; do not start a native suite to satisfy Ship. Open a draft
PR against `main` to trigger the existing `quality` workflow and wait for its
`required` job at the candidate tree. The `ship-receipt` job records that tree
after `required` passes. A missing artifact blocks Ship, not
the repository quality verdict. If the branch does not contain the current
base, update it before reusing the CI result.

For gstack Ship, use `quality-local=./quality check` as the local lane and
`quality-ci=./quality gate --stage commit --base origin/main --head HEAD` as
the carried lane. Keep the exact command spelling. `ci/require-ship-ci.sh`
checks the same CI result for gstack's automatic test selection; it never
executes a test file. Missing, failed, or stale CI results block shipping. Do
not use `--run-uncarried-here` in this repository. The mapping is read from
`origin/main`, so it cannot attest to the PR introducing the mapping itself.
That bootstrap PR uses the normal `quality` workflow and code-owner review.

## Automated checks in CI

GitHub Actions runs the native profile checks, builds, automated suites, and
coverage for every active component. Use the `required` job of the
[quality workflow](../.github/workflows/quality.yml) for the verdict.
Run `./quality check` on staged changes to run the common checks and validate
scenario manifests locally.

The bridge tests use synthetic users and a local fake Bot API. The
process-boundary tests use a real SQLite database and kill owned child
processes at the inbox, submit and outbox boundaries. The fake harness runs
outside the child and keeps its submission record across restarts.
For an explicitly requested local reproduction of this path, run
`npx vitest run tests/crash/runtime.test.ts`.

## Live provider acceptance

For local development, `npm run test:live -- --allow-dirty` permits staged,
unstaged and untracked work. Its record is marked dirty and cannot authorize a
release. It records a SHA-256 fingerprint of the source worktree and fails if
the content or HEAD changes during the run. Before a release, run
`npm run test:live` from a clean checkout on Linux x64 with the exact Node
version in `.nvmrc` and its bundled npm 11.19.1. A mismatch stops the run
before the live scenarios and reports both toolchains. When `.nvmrc` moves to
a Node release that bundles another npm, update `RELEASE_NPM` in
`scripts/release-toolchain.ts` with it. The run also requires access to the
locked npm packages, an authenticated `codex` command, a running Codex daemon
and `tmux`. It copies the Git-enumerated build inputs into a temporary
directory, installs the locked dependencies with
`npm ci`, and builds there. It creates a separate temporary workspace and a new session
for each adapter, and sends a small synthetic prompt through a localhost fake
Bot API to each real adapter. It uses the normal Codex login and never sends a
request to Telegram. The run pins its reasoning effort to `low`, so that a slow
personal default (for example `xhigh`) cannot time out its steps, which wait 120
seconds each. It keeps the configured Codex model. `--effort <level>` and
`--model <id>` choose others: the tmux adapter starts Codex with them as `-c`
overrides, and the protocol adapter sends them with every turn. The command fails if prerequisites
or either acceptance run fail. It writes `.quality/test-live.json` with the
result, timestamp, commit, tree, worktree fingerprint, package version, Codex
version, the pinned model (`default` for the configured one) and effort, and
adapter results. Schema 3 also records the Node and npm versions, OS and CPU
architecture, and a digest of the built package files and installed
dependencies. The source and artifact digests are checked again after the
runs. Failed or partial records cannot authorize a release. The temporary
workspace is removed after each run; the new Codex sessions follow the normal
Codex retention policy.

Run `npm run test:live -- --harness agy` to exercise the real Antigravity ACP
process through the bridge. Sign in first with `agy acp --login`. The runner
uses the `agy` executable on PATH, or the executable in `THC_AGY_LIVE_EXECUTABLE`.
It creates a temporary workspace and a separate strict-mode profile under
`~/.gemini/thc-live-*`, sets the reasoning level to low, and sends Telegram
updates through a local fake Bot API. It checks restart during a turn and
delivery of the queued answer in the same conversation. It also checks that an
out-of-workspace write is denied in `workspace-write` and that no file is
created by a write attempt in `read-only`. On failure, it prints the paths to
the retained scratch folders.

Use `npm run test:live -- --harness agy --offline` to exercise the bridge and
adapter against recorded ACP fixtures. The default Codex acceptance command
`npm run test:live` writes the record required for release tagging.

### Antigravity tmux acceptance

Use `agy` 1.5.27 and `tmux` on Linux. From the repository, set up a disposable
profile and trust only its empty workspace. Finish any sign-in or first-run
prompts in the terminal and exit `agy` without sending a task:

```sh
scratch=$(mktemp -d)
mkdir "$scratch/home" "$scratch/workspace"
agy_bin=$(command -v agy)
(
  cd "$scratch/workspace" &&
  HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/home/.config" \
    XDG_DATA_HOME="$scratch/home/.local/share" \
    XDG_CACHE_HOME="$scratch/home/.cache" "$agy_bin"
)
HOME="$scratch/home" THC_AGY_TMUX_LIVE_DIR="$scratch" \
  THC_AGY_LIVE_EXECUTABLE="$agy_bin" npm run test:live -- --harness agy-tmux
```

The smoke test spends Antigravity model quota. It runs the native TUI and the
actual bridge against a localhost Bot API with a synthetic token. It verifies
one answer when the bridge stops before the answer is complete, a follow-up
when the bridge restarts after delivery, and recovery after the owned pane
closes during a tool call. It does not contact Telegram, verify Telegram's
client, or write the Codex record required for tagging. If a permission or
first-run screen blocks input, inspect the scratch profile rather than running
against your normal Antigravity home. After the run, delete only the directory
created by `mktemp`; use a fresh workspace for the next run.

### Manual Telegram checklist

Before tagging, the owner goes through this manual checklist with a separate
test bot in a Telegram client, or decides to release without it this time (see
[Releasing and versioning](releasing.md)). Use the
[release checklist](release-checklist.md) for the Claude Code checks.

- Verify rich text, long answers, code blocks and a large code attachment.
- Verify the draft appears, its stop button works, and it restarts after a card.
  Check its native thinking animation while the task runs.
  It must disappear immediately with the final answer, without a lingering timer
  or stop button. Observe the reply for another 35 seconds: its message must not
  disappear and reappear.
- Run a delayed task and send `/stop`: the preview must disappear without an AI
  answer or a lasting acknowledgement. Repeat with the native stop button.
  Check `/stop` in the command menu, including a client language other than
  English or Russian.
- Queue two messages: each answer must replace its preview without a redundant
  reply quote when it appears immediately below its question. Preserve the
  original message times; keep quotes when an answer needs a source reference.
- Send a question and, while Codex answers it, send another message. The first
  answer must quote its question, also when it replaces its live preview.
- Send a question and delete it while Codex answers. The answer must still
  arrive, without a quote.
- Tap both approval choices, check the collapsed details and stale-button toast.
- Check a question, a reaction, a reply and a forwarded message.
- Ask Codex to send a question with options through `request_user_input_async`
  during a task. Each question arrives as its own message with option buttons.
  In Queue mode a tap answers inside the running task, the buttons then show
  the answer, and a second tap shows the stale toast. A tap after the task
  ended starts the next task.
- Send a photo, album, voice note and document; verify captions and local paths.
- Check queue status, silent continuations and removal of temporary messages.
- Check that command inputs remain in the chat and visible history after another
  message and after ten minutes. `/new` confirms after the new session starts;
  standalone compaction confirms after completion. These service confirmations
  disappear on the next request or after ten minutes.
- Check `/mode queue` and `/format regular`, then their button choosers. Both
  paths retain the selected value in a temporary confirmation without buttons.
- Use `/format` to switch between Rich and Regular for the next turn. Rich
  supports formatted blocks and tables, but Telegram does not forward partial
  text quotes. Regular uses basic formatting, carries partial quotes, renders
  tables as text, and splits long replies at 4096 characters. The `format` field
  in `.thc/config.json` defaults to `"rich"` and also accepts `"regular"`.
  The animated service status remains the same in both formats. Check a
  multiline quote containing bold and italic spans: compatible spans belong to
  one quote, with no empty quote bars between lines.
- Restart the bridge during a turn and check the resulting answer and history.

The order of the release steps, who runs each one and how the version is
chosen are in [Releasing and versioning](releasing.md).

Run `node scripts/release.ts` only after acceptance and the manual check. It
requires a clean tree and a passing clean-run record for the exact commit, tree,
worktree fingerprint and version from the preceding 24 hours. It repeats the
isolated locked build and compares the resulting artifact and toolchain with
the record. The tag command and verifier require Linux x64, the pinned Node
and npm versions, and access to the locked packages. The tag command creates
an annotated local version tag containing the record. Push the tag separately.
The tag workflow checks that the annotation matches the tagged commit and was
fresh at tag creation. The record
is an operator attestation, not a cryptographic proof that a model or client
check was performed. The package is currently private; this workflow does not
publish it to npm.

The workflow prepares an installation archive with the locked production
dependencies. After CI passes, create the GitHub release with that run's
archive and checksum, and the version's CHANGELOG section as its notes.
`gh release create` uploads the archive and checksum before publishing the
release.
Confirm that the tag on GitHub still points at the commit the workflow checked.
Run this Bash block with the release tag:

```bash
tag=vX.Y.Z
(
  release_dir=$(mktemp -d) || exit 1
  trap 'rm -r -- "$release_dir"' EXIT
  commit=$(git rev-parse "$tag^{commit}") &&
    test "$(git ls-remote origin "refs/tags/$tag^{}" | cut -f1)" = "$commit" &&
    run=$(gh run list --workflow release.yml --commit "$commit" --branch "$tag" \
      --json databaseId,conclusion --jq '.[0] | select(.conclusion == "success") | .databaseId') &&
    test -n "$run" &&
    gh run download "$run" --name "release-assets-$tag" --dir "$release_dir" &&
    (cd "$release_dir" && sha256sum -c telegram-harness-cli.tar.gz.sha256) &&
    node scripts/release.ts --notes "$tag" > "$release_dir/notes.md" &&
    gh release create "$tag" --verify-tag --title "$tag" --notes-file "$release_dir/notes.md" \
      "$release_dir/telegram-harness-cli.tar.gz" "$release_dir/telegram-harness-cli.tar.gz.sha256"
)
```
