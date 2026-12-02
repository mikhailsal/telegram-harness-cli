import { expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
vi.mock("../../scripts/live-agy.ts", () => ({ runAgyLive: run }));
const { runLive } = await import("../../scripts/test-live.ts");

it("routes real agy selection without creating a Codex receipt", async () => {
  run.mockResolvedValue(undefined);
  await expect(runLive(["node", "script", "--harness", "agy"])).resolves.toBe(
    true,
  );
  expect(run).toHaveBeenCalledOnce();
});

it("reports a real agy runner failure without falling through to Codex", async () => {
  run.mockRejectedValue(new Error("synthetic agy failure"));
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await expect(runLive(["node", "script", "--harness=agy"])).resolves.toBe(
    false,
  );
  expect(error).toHaveBeenCalledWith(
    expect.stringContaining("synthetic agy failure"),
  );
});
