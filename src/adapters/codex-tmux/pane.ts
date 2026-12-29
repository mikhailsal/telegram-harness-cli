export type PaneState =
  | { kind: "empty" }
  | { kind: "composer"; lines: string[] }
  | { kind: "busy" }
  | { kind: "unknown" };

export function parsePane(pane: string): PaneState {
  const lines = pane.split("\n").map((line) => line.replace(/\s+$/u, ""));
  const frame = currentFrame(lines);
  if (!frame) return { kind: "unknown" };
  if (frame.composer[0]?.startsWith("› /")) return { kind: "unknown" };
  if (isBusyStatus(frame.previous)) return { kind: "busy" };
  return composerState(frame.composer);
}

function isBusyStatus(line: string): boolean {
  // Codex changes the heading while reasoning; the timer and key hint identify it.
  return /^[•◦] \S.* \((?:\d+h \d{2}m \d{2}s|\d+m \d{2}s|\d+s) • esc to interrupt\)(?: · .+)?$/u.test(
    line,
  );
}
// The key hint under the footer: "? for shortcuts", which Codex 0.169 prefixes
// with other hints such as "← for agents · ".
function isShortcutHint(line: string): boolean {
  return /^ {2}(?:\S.* · )?\? for shortcuts/u.test(line);
}
// Codex 0.169 counts its notices at the right edge of the same line. With
// text in the composer the hint is gone and the count stands alone.
function isNoticeCount(line: string): boolean {
  return /^ +⚠ \d+ warnings? · f2 to view$/u.test(line);
}
const isBelowFooter = (line: string): boolean =>
  isShortcutHint(line) || isNoticeCount(line);

function isComposerDivider(line: string | undefined): boolean {
  return line !== undefined && /^─{3,}$/u.test(line);
}

function precedingStatus(lines: string[], start: number): string | undefined {
  const before = lines.slice(0, start).filter(Boolean);
  const heading = before.findLast((line) => !line.startsWith(" ")) ?? "";
  // Pending input previews can hide the busy status and own the next input.
  if (
    /^• (?:Queued follow-up inputs$|Messages to be submitted (?:at end of turn$|after next tool call(?: |$)))/u.test(
      heading,
    )
  )
    return undefined;
  const nearest = before.at(-1) ?? "";
  const previous = before.at(-2) ?? "";
  // Codex draws the quota notice above the composer and shortens it to fit.
  const quota =
    /^ {2,}⚠ (?:5h|daily|weekly|monthly|annual|(?:secondary )?usage) (?:limit: (?:only )?)?(?:\d{1,3}|<1)% left(?: · resets at [^·]+)?(?: · \/status)?$/u;
  if (quota.test(nearest)) return previous;
  // Keep the pane ambiguous when feedback overlays a visible busy status.
  if (
    nearest.startsWith("  ") &&
    (nearest.trimStart().startsWith("⚠ ") || isBusyStatus(previous))
  )
    return undefined;
  return nearest;
}

function currentFrame(
  lines: string[],
): { composer: string[]; previous: string } | undefined {
  const footer = lines.findLastIndex(
    (line) =>
      /^ {2}.+ · /u.test(line) &&
      !isBelowFooter(line) &&
      !line.includes("enter select · esc back"),
  );
  if (
    footer < 0 ||
    lines.slice(footer + 1).some((line) => line !== "" && !isBelowFooter(line))
  )
    return undefined;
  const start = lines.findLastIndex(
    (line, index) => index < footer && line.startsWith("› "),
  );
  if (start < 0) return undefined;
  const composer = lines.slice(start, footer);
  const last = composer.findLastIndex(Boolean);
  const top = lines[start - 1];
  const bottom = composer[last];
  // In color mode Codex frames the composer with matching unindented dividers.
  const framed = isComposerDivider(top) || isComposerDivider(bottom);
  if (framed && top !== bottom) return undefined;
  const previous = precedingStatus(lines, framed ? start - 1 : start);
  if (previous === undefined) return undefined;
  return {
    composer: framed ? composer.slice(0, last) : composer,
    previous,
  };
}

function composerState(composer: string[]): PaneState {
  while (composer.at(-1) === "") composer.pop();
  const first = composer[0]?.slice(2);
  if (first === undefined) return { kind: "unknown" };
  if (first === "Ask Codex to do anything" && composer.length === 1)
    return { kind: "empty" };
  if (composer.slice(1).some((line) => line !== "" && !line.startsWith("  ")))
    return { kind: "unknown" };
  return {
    kind: "composer",
    lines: [first, ...composer.slice(1).map((line) => line.slice(2))],
  };
}

export function isExpectedPaste(state: PaneState, text: string): boolean {
  if (state.kind !== "composer") return false;
  let count = 0;
  for (const character of text) if (character) count++;
  if (count > 1000)
    return (
      state.lines.length === 1 &&
      state.lines[0] === `[Pasted Content ${String(count)} chars]`
    );
  // Rendered wrapping and whitespace are ambiguous. Only accept an exact display.
  return state.lines.join("\n") === text;
}

const splitPane = (pane: string): string[] =>
  pane.split("\n").map((line) => line.trimEnd());

/** An idle Codex names the commands that still run above its composer. */
export function hasBackgroundTerminals(pane: string): boolean {
  const status = currentFrame(splitPane(pane))?.previous ?? "";
  return /^ {2}\d+ background terminals? running(?: · |$)/u.test(status);
}

/** Slash commands are never input for the agent, so parsePane rejects them. */
export function isTypedCommand(pane: string, command: string): boolean {
  const composer = currentFrame(splitPane(pane))?.composer ?? [];
  return composer.filter(Boolean).join("\n") === `› ${command}`;
}

export function isCleanBusyPane(pane: string): boolean {
  const frame = currentFrame(splitPane(pane));
  if (frame?.composer[0] !== "› Ask Codex to do anything") return false;
  if (frame.composer.slice(1).some(Boolean)) return false;
  return isBusyStatus(frame.previous);
}
