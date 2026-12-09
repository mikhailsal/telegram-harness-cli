import { expect, it } from "vitest";
import {
  isCleanBusyPane,
  isExpectedPaste,
  parsePane,
} from "../../../src/adapters/codex-tmux/pane.ts";

// Codex 0.174.0 draws both dividers when NO_COLOR is unset.
const divider = "─".repeat(160);
const placeholder = "› Ask Codex to do anything";
const footer = "  GPT-6.2-Sol low · /qa/project";

function framedPane(composer: string, previous = ""): string {
  return [
    previous,
    divider,
    composer,
    divider,
    footer,
    "  ← for agents · ? for shortcuts",
    "",
  ].join("\n");
}

it("recognizes the empty field and exact paste in the color-capable composer", () => {
  expect(parsePane(framedPane(placeholder))).toEqual({ kind: "empty" });
  const text = "b".repeat(1001);
  const pane = framedPane("› [Pasted Content 1001 chars]");
  expect(isExpectedPaste(parsePane(pane), text)).toBe(true);
  expect(isExpectedPaste(parsePane(pane), text + "b")).toBe(false);
  expect(
    isExpectedPaste(parsePane(pane.replace("chars]", "chars]foreign")), text),
  ).toBe(false);
});

it("recognizes a busy framed pane only when the composer is clean", () => {
  const status = "• Working (5s • esc to interrupt)";
  const pane = framedPane(placeholder, status + "\n");
  expect(parsePane(pane)).toEqual({ kind: "busy" });
  expect(isCleanBusyPane(pane)).toBe(true);
  expect(isCleanBusyPane(framedPane("› owner input", status))).toBe(false);
  expect(isCleanBusyPane(framedPane("› /model", status))).toBe(false);
});

it("recognizes the active turn above the right-aligned quota notice", () => {
  const status =
    "◦ Working (26s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close";
  const quota =
    "⚠ weekly limit: only 4% left · resets at 3:50 AM on 11 Dec · /status";
  const pane = framedPane(placeholder, `${status}\n${quota.padStart(160)}`);
  expect(parsePane(pane)).toEqual({ kind: "busy" });
  expect(isCleanBusyPane(pane)).toBe(true);
  const unknown = pane.replace(quota, "⚠ Unexpected interaction");
  expect(parsePane(unknown)).toEqual({ kind: "unknown" });
  expect(isCleanBusyPane(unknown)).toBe(false);
  expect(isCleanBusyPane(pane.replace(quota.padStart(160), quota))).toBe(false);
});

it.each([
  "⚠ weekly limit: 10% left · /status",
  "⚠ 5h limit: only <1% left",
  "⚠ secondary usage 15% left",
])("recognizes the active turn above the quota notice %s", (quota) => {
  const status = "• Working (5s • esc to interrupt)";
  const pane = framedPane(placeholder, `${status}\n${quota.padStart(160)}`);
  expect(parsePane(pane)).toEqual({ kind: "busy" });
  expect(isCleanBusyPane(pane)).toBe(true);
});

it("does not treat clipboard feedback above a running turn as idle", () => {
  const feedback = "Copied 12 chars".padStart(159);
  const status = "• Working (5s • esc to interrupt)";
  const pane = framedPane(placeholder, `${status}\n${feedback}`);
  expect(parsePane(pane)).toEqual({ kind: "unknown" });
  expect(isCleanBusyPane(pane)).toBe(false);
  expect(parsePane(framedPane(placeholder, feedback))).toEqual({
    kind: "empty",
  });
});

it("refuses input while Codex displays a queued follow-up preview", () => {
  const pane = framedPane(
    placeholder,
    [
      "• Working (5s • esc to interrupt)",
      "• Queued follow-up inputs",
      "  ↳ first queued message",
      "  ↳ second queued message",
      "    ↑ edit last queued message",
    ].join("\n"),
  );
  expect(parsePane(pane)).toEqual({ kind: "unknown" });
  expect(isCleanBusyPane(pane)).toBe(false);
});

it("preserves owner text and refuses incomplete frames and overlays", () => {
  expect(parsePane(framedPane(`› owner input\n  ${divider}`))).toEqual({
    kind: "composer",
    lines: ["owner input", divider],
  });
  const pane = framedPane(placeholder);
  expect(parsePane(pane.replace(divider + "\n", ""))).toEqual({
    kind: "unknown",
  });
  expect(
    parsePane(pane.replace(divider + "\n", divider.slice(1) + "\n")),
  ).toEqual({ kind: "unknown" });
  expect(
    parsePane(pane.replace(`\n${divider}\n${footer}`, `\n${footer}`)),
  ).toEqual({ kind: "unknown" });
  expect(parsePane(pane + "\n  enter select · esc back\n")).toEqual({
    kind: "unknown",
  });
});
