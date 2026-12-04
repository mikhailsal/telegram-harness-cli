import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  PATH_SETUP_OPT_OUT,
  persistLocalBinPath,
} from "../../src/cli/shell-path.js";

it("adds idempotent Bash interactive and login setup without changing profile text", async () => {
  const home = await mkdtemp(join(tmpdir(), "thc-shell-path-"));
  const profile = join(home, ".bashrc");
  try {
    await writeFile(profile, "export EDITOR=vim");
    expect(
      await persistLocalBinPath({
        home,
        shell: "/bin/bash",
        interactive: true,
      }),
    ).toEqual({
      status: "added",
      profiles: [profile, join(home, ".bash_profile")],
    });
    const added = await readFile(profile, "utf8");
    expect(added).toMatch(
      /^export EDITOR=vim\n# >>> telegram-harness-cli PATH >>>/,
    );
    expect(added).toContain("if ! shopt -q login_shell; then");
    expect(await readFile(join(home, ".bash_profile"), "utf8")).toContain(
      'export PATH="${PATH:+$PATH:}$HOME/.local/bin"',
    );
    const loginPath = execFileSync(
      "/bin/bash",
      ["--login", "-c", "printf '%s' \"$PATH\""],
      { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } },
    );
    const localBin = join(home, ".local", "bin");
    expect(loginPath.split(":").filter((entry) => entry === localBin)).toEqual([
      localBin,
    ]);
    expect(
      await persistLocalBinPath({ home, shell: "bash", interactive: true }),
    ).toEqual({
      status: "present",
      profiles: [profile, join(home, ".bash_profile")],
    });
    expect(await readFile(profile, "utf8")).toBe(added);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("uses zsh and sh profiles, respects an existing setup, and can opt out", async () => {
  const home = await mkdtemp(join(tmpdir(), "thc-shell-path-"));
  try {
    const zsh = join(home, ".zshrc");
    expect(
      await persistLocalBinPath({
        home,
        env: { SHELL: "/usr/bin/zsh" },
        interactive: true,
      }),
    ).toEqual({ status: "added", profiles: [zsh] });
    await writeFile(
      join(home, ".profile"),
      'export PATH="$PATH:$HOME/.local/bin"\n',
    );
    expect(
      await persistLocalBinPath({ home, shell: "sh", interactive: true }),
    ).toEqual({
      status: "present",
      profiles: [join(home, ".profile")],
    });
    expect(
      await persistLocalBinPath({
        home,
        shell: "bash",
        env: { [PATH_SETUP_OPT_OUT]: "1" },
        interactive: true,
      }),
    ).toEqual({ status: "disabled" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("does not treat a similarly named PATH entry as the local bin directory", async () => {
  const home = await mkdtemp(join(tmpdir(), "thc-shell-path-"));
  const profile = join(home, ".profile");
  try {
    await writeFile(
      profile,
      'export PATH="$PATH:$HOME/.local/bin-old:${HOME}/.local/binary:$HOME/.local/bin backup"\n',
    );
    expect(
      await persistLocalBinPath({ home, shell: "sh", interactive: true }),
    ).toEqual({ status: "added", profiles: [profile] });
    expect(await readFile(profile, "utf8")).toContain(
      "# >>> telegram-harness-cli PATH >>>",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("recognizes exact local bin PATH entries in supported forms", async () => {
  const home = await mkdtemp(join(tmpdir(), "thc-shell-path-"));
  const profile = join(home, ".profile");
  try {
    for (const setup of [
      'export PATH="$PATH:$HOME/.local/bin"\n',
      'PATH="${HOME}/.local/bin:$PATH"\n',
      "PATH=~/.local/bin:$PATH\n",
      `PATH=${join(home, ".local", "bin")}:$PATH\n`,
    ]) {
      await writeFile(profile, setup);
      expect(
        await persistLocalBinPath({ home, shell: "sh", interactive: true }),
      ).toEqual({ status: "present", profiles: [profile] });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("uses the first existing Bash login profile", async () => {
  const home = await mkdtemp(join(tmpdir(), "thc-shell-path-"));
  try {
    await writeFile(join(home, ".bash_login"), "# login settings\n");
    await writeFile(join(home, ".profile"), "# should remain untouched\n");
    expect(
      await persistLocalBinPath({ home, shell: "bash", interactive: true }),
    ).toEqual({
      status: "added",
      profiles: [join(home, ".bashrc"), join(home, ".bash_login")],
    });
    expect(await readFile(join(home, ".profile"), "utf8")).toBe(
      "# should remain untouched\n",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("leaves unsupported, headless, and active environments alone", async () => {
  const home = await mkdtemp(join(tmpdir(), "thc-shell-path-"));
  try {
    expect(
      await persistLocalBinPath({ home, shell: "fish", interactive: true }),
    ).toEqual({
      status: "unsupported",
    });
    expect(
      await persistLocalBinPath({ home, shell: "bash", interactive: false }),
    ).toEqual({ status: "headless" });
    expect(
      await persistLocalBinPath({
        home,
        shell: "bash",
        env: { PATH: `${join(home, ".local", "bin")}:/usr/bin` },
        interactive: true,
      }),
    ).toEqual({ status: "active" });
    const zhome = join(home, "zhome");
    await mkdir(zhome);
    expect(
      await persistLocalBinPath({
        home,
        shell: "zsh",
        env: { ZDOTDIR: zhome },
        interactive: true,
      }),
    ).toEqual({ status: "added", profiles: [join(zhome, ".zshrc")] });
    await mkdir(join(home, ".profile"));
    expect(
      await persistLocalBinPath({ home, shell: "sh", interactive: true }),
    ).toEqual({
      status: "unwritable",
      profiles: [join(home, ".profile")],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
