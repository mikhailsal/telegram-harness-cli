// Leaf module: the config schema reads these lists, so they must not import
// the harness definitions.
export const harnessIds = ["codex"] as const;
export type HarnessId = (typeof harnessIds)[number];
export const codexModes = ["protocol", "tmux"] as const;
export type CodexMode = (typeof codexModes)[number];
