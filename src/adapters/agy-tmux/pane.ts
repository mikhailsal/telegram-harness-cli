const border = /^─{20,}$/u;
const footer =
  /^(?<hint>.*?) {2,}(?:auto|default|accept.edits|plan) · [^\n]+$/u;

const hints = new Set(["? for shortcuts", "esc to cancel"]);

export interface Composer {
  hint: string;
  draft: string;
}

function composerHint(lines: string[]): string | undefined {
  const last = lines.at(-1)?.trimEnd() ?? "";
  // Without mode/model metadata, a pasted draft can have no footer at all.
  if (border.test(last)) return "";
  const match = footer.exec(last);
  if (!match && !hints.has(last)) return;
  lines.pop();
  return match ? (match.groups?.hint?.trim() ?? "") : last;
}

/** Only the last complete composer frame is eligible for input. */
export function composer(screen: string): Composer | undefined {
  const lines = screen.trimEnd().split("\n");
  const hint = composerHint(lines);
  if (hint === undefined || !border.test(lines.pop()?.trimEnd() ?? "")) return;
  const top = lines.findLastIndex((line) => border.test(line.trimEnd()));
  if (top < 0) return;
  const [first, ...rest] = lines.slice(top + 1);
  if (
    first === undefined ||
    !/^>(?: |$)/u.test(first) ||
    rest.some((line) => line && !/^ {2}/u.test(line))
  )
    return;
  return {
    hint,
    draft: [first.slice(2), ...rest.map((line) => line.slice(2))]
      .join("\n")
      .trimEnd(),
  };
}
export function idle(screen: string): boolean {
  const view = composer(screen);
  return (
    view?.hint === "? for shortcuts" &&
    (view.draft === "" ||
      view.draft ===
        "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)")
  );
}
export function pasted(screen: string, envelope: string): boolean {
  const view = composer(screen);
  // The TUI wraps text and tmux omits blank rows in a compact frame. The
  // durable acknowledgement still requires the exact unwrapped input.
  const flatten = (text: string) => text.replace(/\s+/gu, " ").trim();
  return (
    view !== undefined &&
    !view.hint &&
    flatten(view.draft) === flatten(envelope)
  );
}
