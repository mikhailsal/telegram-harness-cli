import type { Config } from "../core/config.js";
import { codexHarness } from "./codex.js";
import { agyTmuxHarness } from "./agy-tmux.js";
import { agyHarness } from "./agy.js";
import { claudeCodeHarness } from "./claudecode.js";
import { freehandHarness } from "./freehand.js";
import type { HarnessDefinition } from "./contract.js";
import type { HarnessId } from "./ids.js";

const definitions: Record<HarnessId, HarnessDefinition> = {
  codex: codexHarness,
  agy: agyHarness,
  claudecode: claudeCodeHarness,
  freehand: freehandHarness,
};

export function harnessDefinition(config: Config): HarnessDefinition {
  if (config.harness === "agy" && config.agy.adapter === "tmux")
    return agyTmuxHarness;
  return definitions[config.harness];
}
