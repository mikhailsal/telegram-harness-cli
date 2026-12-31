# Releasing and versioning

These rules decide when `thc` is released and which version it gets, so that
no release needs a version question. The acceptance steps themselves are in
the [testing guide](testing.md).

## Where the version lives

The version is the `version` field of `package.json`, repeated in
`package-lock.json`. There is no `VERSION` file and no `.gstack/version-path`;
do not add either. Without them, `/ship` finds no version source and leaves
the version alone, which is the intent: only a release pull request changes
it.

A release is an annotated tag `vX.Y.Z` made by `node scripts/release.ts`, with
a GitHub release containing the prepared archive and that version's CHANGELOG
section. A version
is tagged once. A pushed tag and its release are never moved or deleted. The
package is private and is not published to npm.

## Every pull request

- A user-visible change adds an entry under `## [Unreleased]` in
  `CHANGELOG.md`, in `### Added`, `### Changed`, `### Fixed`, `### Removed` or
  `### Security`. Create the heading when it is missing. Write for the
  operator: what they can do now, or what stopped failing. Leave out branch
  history, review rounds and `TODOS.md`.
- A change only to tests, CI, internal structure or contributor documents
  needs no entry.
- A breaking change starts its entry with `**Breaking:**` and names the step
  the operator takes. A change is breaking when an existing configuration,
  `.thc` state, command, option, exit code or JSON output field stops working
  as before after an update.
- A pull request never changes the version or a released CHANGELOG section.
  When `CHANGELOG.md` reaches the page limit, move its oldest sections to
  `docs/changelog-archive.md` and fix only their relative links.

## Choosing the version

The `## [Unreleased]` section decides the level. Nobody is asked.

| `## [Unreleased]` holds                                      | Next version after `0.Y.Z` |
| ------------------------------------------------------------ | -------------------------- |
| a `**Breaking:**` entry in any list, or a `### Removed` list | `0.(Y+1).0`                |
| an `### Added` list                                          | `0.(Y+1).0`                |
| only `### Changed`, `### Fixed`, `### Security`              | `0.Y.(Z+1)`                |

`1.0.0` comes only by the owner's decision, once the configuration and state
formats are meant to stay. From then on a breaking change raises MAJOR, an
addition MINOR, and everything else PATCH.

gstack's default is to choose versions without asking and to prefer PATCH. That
default suits a project that stamps a version on every merge. Here releases
collect several pull requests, so the level tells the operator whether a
release brings new commands or only fixes.

## When to release

- **Fix release, the same day:** a merged fix for a bug in the latest tagged
  release that stops the bridge, loses or misroutes messages, or exposes a
  token or another secret. It still takes every release step below, including
  the owner's word on the checklist.
- **Otherwise on the owner's request.** After each merge, the agent's report
  states how many entries `## [Unreleased]` holds and the version they would
  make.
- An open P0 item in `TODOS.md` blocks every release except a fix release for
  that item.

## Release steps

1. **Release pull request.** Branch `release/X.Y.Z`, title
   `chore: release X.Y.Z`. It changes only the version
   (`npm version X.Y.Z --no-git-tag-version`), renames `## [Unreleased]` to
   `## [X.Y.Z] - YYYY-MM-DD`, and turns `**Completed:** unreleased` into
   `**Completed:** vX.Y.Z` in `docs/todos-completed.md`. It goes through
   `/ship` and the quality gate like any other pull request and merges with a
   squash. From
   this merge until the tag is pushed, only fixes for this release merge, so
   the tag holds exactly what `## [X.Y.Z]` lists.
   The [release workflow](../.github/workflows/release.yml) also builds a
   production archive for pull requests and merge-queue candidates on Linux
   x64. It checks the unpacked CLI and the Claude Agent SDK's external
   executable selection before a release tag exists. Verify
   `preview-portable-runtime` passes on the release pull request before
   merging it.
2. **Live acceptance** on the merged commit of `main`: a clean
   `npm run test:live` on Linux x64 with the Node version in `.nvmrc` and its
   bundled npm. It needs a logged-in `codex`, a running Codex daemon and `tmux`,
   and it spends the account's Codex quota. The agent may run it on the owner's
   machine. The record it writes binds the commit, so it cannot run on the
   release branch.
   The record includes a digest of the installed `node_modules`, including
   platform-specific build dependencies. Clean acceptance and tagging enforce
   Linux x64 to match the `ubuntu-24.04` runner that rebuilds it in `release.yml`.
   Also run the [Antigravity tmux acceptance lane](testing.md#antigravity-tmux-acceptance)
   against the release candidate. It uses the native Antigravity subscription
   and a localhost Bot API, not a Telegram bot, and does not replace the Codex
   tagging record.
3. **Manual Telegram checklist** from the [testing guide](testing.md), with a
   separate test bot. The [release checklist](release-checklist.md) lists the
   Claude Code checks. The owner does the manual checks or asks the agent to do
   them. An agent that was asked uses the owner's signed-in Telegram Web, opens
   only the test bot's chat, and reports which checks it ran and which it did
   not. The agent tags only after the owner says the checks passed, accepts the
   agent's report, or says to release without them this time, and states which
   in its report. Afterwards, [switch the test bot off](release-checklist.md#the-test-bot-stays-off-outside-tests).
4. **Tag.** Within 24 hours of the acceptance record,
   `node scripts/release.ts` creates the annotated tag, then
   `git push origin vX.Y.Z`. The `release.yml` workflow verifies it.
   The workflow also checks the same archive on Linux x64 and arm64.
   Both runners import the Claude Agent SDK from the archive and verify
   that it selects an external executable without making a model request.
5. **GitHub release.** After the tag workflow passes, download its archive and
   checksum and attach both when creating the release. Use the command block
   at the end of the testing guide.

`install.sh` and `thc update` use the archive on the latest GitHub release.
Operators can request a source build with `--source`.

## When acceptance or the checklist fails

Do not tag. Fix the problem in an ordinary pull request. Its CHANGELOG entry
goes into the untagged `## [X.Y.Z]` section, because that version was never
released, and the same pull request updates that section's date. Then repeat
from step 2 on the new `main`.

If another pull request merged before the tag anyway, the fix pull request
moves its entries from `## [Unreleased]` into `## [X.Y.Z]`. When those entries
call for a higher level than X.Y.Z by the table above, do not tag X.Y.Z: open
`release/<higher version>` instead, which renames that section.

When `release.yml` rejects a pushed tag, the tag stays and that version gets
no GitHub release. Fix the cause in an ordinary pull request and release the
next patch version.

A problem found after the tag is pushed is fixed in the next release. There
are no maintenance branches before `1.0.0`.

## Acceptance and CI

`npm run test:live` stays a local step. GitHub-hosted runners have no Codex
login, and running it there would need an OpenAI API key as a repository
secret, paid on every run, and a CI job that pushes the tag in place of the
operator. The self-checks of the acceptance harness in
`tests/core/release-acceptance.test.ts` need no Codex and run in every pull
request's `gate` job.
