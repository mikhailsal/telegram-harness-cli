import type { AcpApprovalRequest } from "./requests.ts";
import type { AcpProcessOptions } from "./transport.ts";

export interface AcpAdapterOptions extends Omit<AcpProcessOptions, "args"> {
  sessionId?: string;
  args?: readonly string[];
  botTokenEnv?: string;
  allowTool?: (tool: AcpApprovalRequest["tool"]) => Promise<boolean>;
  mode?: "auto" | "default";
}

export function acpProcessOptions(
  options: AcpAdapterOptions,
): AcpProcessOptions {
  const env = Object.fromEntries(
    Object.entries(options.env).filter(([key]) => key !== options.botTokenEnv),
  );
  return {
    executable: options.executable,
    args: ["acp", "--disable-telemetry", ...(options.args ?? [])],
    cwd: options.cwd,
    env,
    stderrPath: options.stderrPath,
    ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
  };
}
