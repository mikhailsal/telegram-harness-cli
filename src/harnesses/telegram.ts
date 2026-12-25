import type { AdapterEvent } from "../adapters/contract.js";
import type { catalog } from "../channels/index.js";
import type { Config } from "../core/config.js";

export type Strings = (typeof catalog)[keyof typeof catalog];
export type Text = (strings: Strings) => string;

export const menuCommands = [
  "stop",
  "status",
  "usage",
  "new",
  "mode",
  "compact",
  "format",
  "model",
  "effort",
  "fast",
  "help",
] as const;
export type MenuCommand = (typeof menuCommands)[number];

/** How one harness presents itself in the Telegram chat. */
export interface HarnessTelegram {
  /** The commands in the bot menu; absent means all of them. */
  menu?: readonly MenuCommand[];
  /** The harness name in /status. */
  statusLabel(config: Config): string;
  /** An extra /status line. */
  statusNote?: Text;
  welcome: Text;
  /** Set when follow-ups always wait in the queue: the reply to /mode. */
  queueOnly?: Text;
  /** Set when Telegram cannot interrupt a turn: the reply to /stop. */
  stopUnsupported?: Text;
  /** Replies to commands this harness does not have. */
  unsupported?: Partial<Record<MenuCommand, Text>>;
  /** Replaces the common texts for an interrupted turn. */
  interrupted?: Text;
  /** Why a turn failed when the agent gave no text of its own. */
  failure?(strings: Strings, event: AdapterEvent, config: Config): string;
}

export const codexTelegram: HarnessTelegram = {
  statusLabel: (config) => config.codex.adapter,
  welcome: (strings) => strings.welcome,
};

export const agyTelegram: HarnessTelegram = {
  statusLabel: () => "Antigravity ACP",
  statusNote: (strings) => strings.agyNetwork,
  welcome: (strings) => strings.agyWelcome,
  unsupported: {
    compact: (strings) => strings.agyCompactUnsupported,
    fast: (strings) => strings.agyFastUnsupported,
  },
  interrupted: (strings) => strings.agyInterrupted,
};

const tmuxLabel = (text: string) =>
  text.replace("Antigravity ACP", "Antigravity tmux");
export const agyTmuxTelegram: HarnessTelegram = {
  ...agyTelegram,
  statusLabel: () => "Antigravity tmux",
  welcome: (strings) => strings.agyTmuxWelcome,
  queueOnly: (strings) => strings.agyTmuxQueueOnly,
  stopUnsupported: (strings) => strings.agyTmuxStopUnsupported,
  unsupported: {
    compact: (strings) => tmuxLabel(strings.agyCompactUnsupported),
    fast: (strings) => tmuxLabel(strings.agyFastUnsupported),
  },
};
