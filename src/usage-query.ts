import { query, type SDKUserMessage, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { remoteCommand, rsh } from "./ssh";
import { BACKGROUND_SSH, downRecently, managed, markDown, markUp } from "./wake";

/**
 * The plan's windows from a usage answer. A login with none (an API key, Bedrock, Vertex) is a failed
 * query, not an empty one: `cc-remote usage` then shows what was saved, and exits 1 for the plugin.
 */
export function planLimits(result: { rate_limits_available: boolean; rate_limits: unknown }): unknown {
  if (!result.rate_limits_available) throw new Error("the remote Claude's login has no plan limits to show (an API key, Bedrock or Vertex)");
  return result.rate_limits;
}

/** Ask the remote Claude for /usage data without sending a prompt or moving its credentials. */
export async function remoteUsage(host: string): Promise<unknown> {
  // A host with a wake hook may be stopped on purpose: a refresh never waits on it or starts it.
  const background = managed(host);
  const stopped = () => new Error(`${host} is not reachable (it may be stopped, and a usage refresh doesn't start it)`);
  if (background && downRecently(host)) throw stopped();
  let unreachable = false;
  // Also bounds a stale shared connection, which the query reuses as hostVersion does.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  async function* idle(): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  const session = query({
    prompt: idle(),
    options: {
      abortController: controller,
      persistSession: false,
      settingSources: [],
      tools: [],
      pathToClaudeCodeExecutable: "claude",
      spawnClaudeCodeProcess: (options): SpawnedProcess => {
        // No password prompt for a refresh started by the Orca plugin, which has no terminal.
        const [ssh, ...flags] = rsh(true, background ? BACKGROUND_SSH : ["-o", "BatchMode=yes"]);
        // No folder: the query reads no project. Redaction applies as for any session.
        const child = spawn(ssh!, [...flags, "-T", host, remoteCommand(options.args, {}, undefined)], { stdio: ["pipe", "pipe", "pipe"], signal: options.signal, windowsHide: true });
        child.once("exit", (code) => { if (code === 255) unreachable = true; });
        return child as SpawnedProcess;
      },
    },
  });
  try {
    try {
      await session.initializationResult();
    } catch (e) {
      if (!background || !unreachable) throw e;
      markDown(host);
      throw stopped();
    }
    if (background) markUp(host);
    // Experimental in the SDK: package.json pins its version; check this call when upgrading it.
    const result = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    return planLimits(result);
  } finally {
    clearTimeout(timer);
    session.close();
    controller.abort();
  }
}
