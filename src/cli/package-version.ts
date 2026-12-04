import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "./errors.js";

export async function packageVersion(root: string): Promise<string> {
  const data: unknown = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  if (
    typeof data !== "object" ||
    data === null ||
    !("version" in data) ||
    typeof data.version !== "string"
  )
    throw new CliError(
      "E_DEPENDENCY",
      "Package version is unavailable",
      "Reinstall telegram-harness-cli",
      4,
    );
  return data.version;
}
