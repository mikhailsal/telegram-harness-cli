import {
  constants,
  accessSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import type { ClaudePolicy } from "../adapters/claudecode/sdk.js";
import {
  claudeExecutable,
  ConfigurationError,
  withoutBotToken,
  type Config,
} from "../core/config.js";

const defaultSearchPath = "/usr/bin:/bin";

export function claudeEnvironment(
  config: Config,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const child = Object.fromEntries(
    Object.entries(withoutBotToken(config.token, env)).filter(
      ([name]) =>
        name === "CLAUDE_CONFIG_DIR" ||
        !/^(?:ANTHROPIC_|CLAUDE_|CCR_|CLAUDECODE$)/u.test(name),
    ),
  );
  if (config.sandbox === "workspace-write")
    child.PATH = trustedSearchPath(cwd, child.PATH);
  // Keep the CLI's subscription login, but isolate API profiles even if a
  // default Anthropic profile would otherwise take over on login expiry.
  const profiles = resolve(cwd, ".thc", "claude-api-profiles-disabled");
  if (lstatSync(profiles, { throwIfNoEntry: false }))
    throw new ConfigurationError([
      {
        path: profiles,
        message: "This path is reserved to keep Claude API profiles disabled",
      },
    ]);
  child.ANTHROPIC_CONFIG_DIR = profiles;
  child.DISABLE_AUTOUPDATER = "1";
  return child;
}

function resolveCommand(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (command.includes(sep)) return resolve(cwd, command);
  for (const directory of (env.PATH ?? defaultSearchPath).split(delimiter)) {
    const candidate = resolve(cwd, directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue the executable search in PATH order.
    }
  }
  throw Object.assign(new Error("Claude Code executable was not found"), {
    code: "ENOENT",
  });
}

function inside(directory: string, path: string): boolean {
  const fromRoot = relative(directory, path);
  return (
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(fromRoot)
  );
}

function trustedSearchPath(cwd: string, path: string | undefined): string {
  const workspace = resolve(cwd);
  const canonicalWorkspace = realpathSync(workspace);
  const trustedDirectories = (value: string) =>
    value.split(delimiter).flatMap((entry) => {
      const directory = resolve(canonicalWorkspace, entry);
      if (inside(workspace, directory) || inside(canonicalWorkspace, directory))
        return [];
      try {
        const canonical = realpathSync(directory);
        return !canonical.includes(delimiter) &&
          !inside(canonicalWorkspace, canonical) &&
          statSync(canonical).isDirectory()
          ? [canonical]
          : [];
      } catch {
        return [];
      }
    });
  const requested = trustedDirectories(path ?? defaultSearchPath);
  const directories = requested.length
    ? requested
    : trustedDirectories(defaultSearchPath);
  if (!directories.length)
    throw new ConfigurationError([
      {
        path: "PATH",
        message: "Workspace-write requires a PATH outside the editable project",
      },
    ]);
  return [...new Set(directories)].join(delimiter);
}

export function trustedClaudeExecutable(
  config: Config,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  const command = claudeExecutable(config);
  if (config.sandbox !== "workspace-write") return command;
  return outsideWorkspace(resolveCommand(command, cwd, env), cwd);
}

export function hasTrustedClaudeOnPath(
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  try {
    outsideWorkspace(resolveCommand("claude", cwd, env), cwd);
    return true;
  } catch {
    return false;
  }
}

function outsideWorkspace(path: string, cwd: string): string {
  const actual = realpathSync(path);
  if (
    inside(resolve(cwd), path) ||
    inside(realpathSync(cwd), actual) ||
    statSync(actual).nlink !== 1
  )
    throw new ConfigurationError([
      {
        path: "claudecode.executable",
        message:
          "Use a Claude Code executable outside the editable project without hard links",
      },
    ]);
  return actual;
}

function tokenRules(config: Config, cwd: string): string[] {
  if (!("file" in config.token)) return [];
  const path = resolve(cwd, config.token.file);
  const actual = realpathSync(path);
  if (statSync(actual).nlink !== 1)
    throw new ConfigurationError([
      {
        path: "token.file",
        message: "Use a bot token file without hard links",
      },
    ]);
  const targets = [...new Set([path, actual])];
  for (const target of targets) {
    if (
      /[?*\\[\]()]/u.test(target) ||
      /\s$/u.test(target) ||
      /[\r\n]/u.test(target)
    )
      throw new ConfigurationError([
        {
          path: "token.file",
          message:
            "Move the bot token to a path without Claude permission pattern characters",
        },
      ]);
  }
  return targets.flatMap((target) => [`Read(/${target})`, `Edit(/${target})`]);
}

export function claudePolicy(config: Config, cwd: string): ClaudePolicy {
  const common = {
    extraArgs: { "disable-slash-commands": null },
    settingSources: [],
  } satisfies ClaudePolicy;
  if (config.sandbox === "danger-full-access")
    return {
      ...common,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    };

  const tools = ["Read", "Glob", "Grep"];
  if (config.sandbox === "workspace-write")
    tools.push("Edit", "Write", "AskUserQuestion");
  return {
    ...common,
    extraArgs: { ...common.extraArgs, restricted: null },
    strictMcpConfig: true,
    disallowedTools: ["mcp__*"],
    tools,
    permissionMode: config.sandbox === "read-only" ? "dontAsk" : "acceptEdits",
    settings: {
      permissions: { deny: ["Edit(./.thc/**)", ...tokenRules(config, cwd)] },
    },
  };
}
