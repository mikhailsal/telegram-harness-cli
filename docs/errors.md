# Error reference

Errors have a stable first line `thc: CODE: what` and final line `fix: command`.
`--json` writes an error object with the same code, fix, recovery, side effects,
and context. Exit codes are 2 for usage, 3 for configuration or environment,
4 for a dependency, 5 for an unexpected internal failure, and 6 when
`--require-first-answer` times out after installation succeeded.

## E_USAGE

An argument or option is invalid. Run `thc --help`.

## E_NEEDS_INPUT

A required init value is missing in non-interactive mode. Supply the flag named
in the error; see `thc init --help`.

## E_NO_STATE_DIR

No `.thc` directory was found. Change to the agent folder or run `thc init`.

## E_CONFIG

The configuration or token is invalid. Run `thc doctor` and fix the reported
configuration before restarting. `thc init` also reports it when `--user-id`,
`--token-file`, or `--sandbox` when keeping the same harness and adapter,
contradicts the saved configuration. Edit `.thc/config.json`, then run `thc stop` and `thc init` so
the running bridge restarts with the edit.

`allowlist` accepts a single Telegram user ID. If yours lists several, keep one:
the users would share one conversation, queue, and `/stop`.

## E_TIME_FORMAT

The time could not be parsed. Use a date or timestamp printed by `thc`.

## E_STORE_BUSY

The database was busy past its timeout. Retry and run `thc doctor` if it persists.

## E_STORE_SCHEMA_NEWER

The database schema is incompatible with this version. Use a compatible newer
version; never restore an older database automatically.

## E_DEPENDENCY

A required program, service, or store operation failed. Run `thc doctor`.

## E_ALREADY_RUNNING

Another process owns the folder lock. Use `thc status` or `thc attach`.
`thc stop` reports it when the bridge still runs 15 seconds after the stop
request.

## E_SYSTEMD_USER

The current login session cannot manage systemd user services. No setup state
or interactive token is written before this check. Sign in through a session
with a working user manager, or run `thc init --no-start` to prepare the
project without starting its bridge. During the first install, rerun the
quickstart with `--no-start` after `thc-install`.

## E_FIRST_ANSWER_TIMEOUT

The bridge was installed and started, but it did not deliver an answer within
120 seconds. This error is returned only with `--require-first-answer`; without
that option installation succeeds with exit code 0. With `--json`, `init`
writes one result object whose `result.first_answer` is `ready`, `timeout`,
`not_applicable`, or `already_running`; human progress is written to stderr.
The timeout message includes the same doctor details for a quick recovery
check. Errors returned after installation report
`side_effects: "installation_completed"`.
`--require-first-answer` needs a bridge that setup can start and a selected
version that shares the CLI's database schema. Run
`thc stop && thc init --require-first-answer` to measure a fresh start, or
`thc init --update --require-first-answer` to select the CLI's version.

## E_INTERNAL

An unexpected failure occurred. Send the redacted trace path reported by the
command to the operator.
