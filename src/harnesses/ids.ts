// Leaf module: the config schema reads these lists, so they must not import
// the harness definitions.
export const harnessIds = ["codex", "agy", "claudecode", "freehand"] as const;
export type HarnessId = (typeof harnessIds)[number];
export const codexModes = ["protocol", "tmux"] as const;
export type CodexMode = (typeof codexModes)[number];
export const agyModes = ["acp", "tmux"] as const;
export type AgyMode = (typeof agyModes)[number];
