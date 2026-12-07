import type { Config } from "../core/config.js";
import { codexHarness } from "./codex.js";
import { agyHarness } from "./agy.js";
import { claudeCodeHarness } from "./claudecode.js";
import type { HarnessDefinition } from "./contract.js";
import type { HarnessId } from "./ids.js";

const definitions: Record<HarnessId, HarnessDefinition> = {
  codex: codexHarness,
  agy: agyHarness,
  claudecode: claudeCodeHarness,
};

export function harnessDefinition(config: Config): HarnessDefinition {
  return definitions[config.harness];
}
