export function acpPendingState(
  ready: boolean,
  busy: boolean,
): "none" | "some" | "unknown" {
  if (!ready) return "unknown";
  return busy ? "some" : "none";
}
