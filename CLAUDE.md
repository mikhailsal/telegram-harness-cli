# telegram-harness-cli

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool. Route only to skills in the session's available-skills list; answer directly for quick questions or small scoped edits.

Key routing rules:

- Product ideas/brainstorming → invoke /office-hours
- Strategy/scope → invoke /plan-ceo-review
- Architecture → invoke /plan-eng-review
- Design system/plan review → invoke /design-consultation or /plan-design-review
- Full review pipeline → invoke /autoplan
- Bugs/errors → invoke /investigate, or fix a narrow issue confirmed by a read-only check and verify it in CI
- QA/testing site behavior → invoke /qa or /qa-only
- Code review/diff check → invoke /review
- Visual polish → invoke /design-review
- Ship/deploy/PR → invoke /ship or /land-and-deploy
- Save progress → invoke /context-save
- Resume context → invoke /context-restore
- Author a backlog-ready spec/issue → invoke /spec

## Quality

Follow the [agent instructions](AGENTS.md) for local checks and CI. Run
`./quality check` for a staged candidate. GitHub Actions runs native format,
lint, type, build, test, and coverage checks, plus the dependency audit. Use
its `required` job for the pull request verdict. Apply this split in skills
and keep the managed pre-commit and pre-push hooks running normally. A focused
local reproduction requires an explicit user request.

TypeScript uses strict compiler checks, type-aware ESLint, Prettier, and Vitest
with V8 coverage. Shell scripts are checked with ShellCheck. The policy in
`quality.toml` limits source files to 400 lines and functions to 50 code lines;
it also defines the other complexity and coverage thresholds. Register new
components and their tests in that policy before implementing them.

The CI gate checks tracked `.sh` files in the tested revision with ShellCheck.

## Releases

Versions and releases follow [docs/releasing.md](docs/releasing.md). A feature
or fix pull request never changes the version; it adds a CHANGELOG entry under
`## [Unreleased]` when users notice the change. The next version follows from
that section (before 1.0.0, an Added, Removed or Breaking entry raises MINOR,
anything else PATCH), so never ask which version to use. Only a
`release/X.Y.Z` pull request changes the version, and a tag needs a clean
`npm run test:live` on the merged commit and the owner's word on the manual
Telegram checklist.
