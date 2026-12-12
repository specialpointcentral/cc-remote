import { PassThrough, type Readable } from "node:stream";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";

/**
 * The SDK's pluginDelivery and mcpServersDelivery: 'initialize'. claude starts with
 * --await-initialize, and the plugins and MCP servers come in the first initialize request on
 * stdin instead of as --plugin-dir and --mcp-config flags. Both name things on this machine. So
 * `cc-remote claude` reads that first line before the start: the request's plugins get copied up,
 * and it goes on naming their paths on the host, where claude loads them as it would have here and
 * answers whether it did; its MCP servers come out of it, to be bridged here as the servers of
 * --mcp-config are, and the answer says they were taken.
 */
export type Initialize = {
  /** The stdin to pass on: the first line, the request with the host's paths if it was one, then the rest. */
  input: Readable;
  /** The request's id, when it listed plugins or MCP servers. */
  id?: string;
  /** The MCP servers the request named, which it goes on without. */
  mcpServers?: Record<string, McpServerConfig>;
};

/**
 * The SDK's stdin, read up to the end of its first line, which `plugins` gives the request's list
 * to rewrite when it is an initialize request. Only that line: claude waits for it as well, and
 * whatever else comes first starts the session as it is.
 */
export function readInitialize(input: Readable, plugins: (list: unknown) => unknown[]): Promise<Initialize> {
  return new Promise((done) => {
    let read: Buffer[] = [];
    const finish = (request?: { id?: string; mcpServers?: Record<string, McpServerConfig> }, ended = false) => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onEnd);
      input.pause();
      const out = new PassThrough();
      for (const b of read) out.write(b);
      if (ended) out.end();
      else input.pipe(out);
      done({ input: out, id: request?.id, ...(request?.mcpServers ? { mcpServers: request.mcpServers } : {}) });
    };
    const onData = (chunk: Buffer) => {
      const nl = chunk.indexOf(10);
      if (nl < 0) return void read.push(chunk);
      const line = Buffer.concat([...read, chunk.subarray(0, nl + 1)]);
      const request = initializeRequest(line, plugins);
      read = [request?.line ?? line, chunk.subarray(nl + 1)];
      finish(request);
    };
    const onEnd = () => finish(undefined, true);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onEnd);
  });
}

/**
 * An initialize request with its plugins rewritten and its MCP servers taken out, as it goes on,
 * when the line is one that lists either.
 */
function initializeRequest(
  line: Buffer,
  plugins: (list: unknown) => unknown[],
): { line: Buffer; id?: string; mcpServers?: Record<string, McpServerConfig> } | undefined {
  const text = line.toString("utf8");
  if (!text.includes('"initialize"') || !(text.includes('"plugins"') || text.includes('"mcpServers"'))) return undefined;
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (m?.type !== "control_request" || m.request?.subtype !== "initialize") return undefined;
  const listsPlugins = Object.hasOwn(m.request, "plugins");
  const listsServers = Object.hasOwn(m.request, "mcpServers");
  if (!listsPlugins && !listsServers) return undefined;
  if (listsPlugins) m.request.plugins = plugins(m.request.plugins);
  let mcpServers: Record<string, McpServerConfig> | undefined;
  if (listsServers) {
    const servers = m.request.mcpServers;
    mcpServers = servers && typeof servers === "object" && !Array.isArray(servers) ? servers : {};
    delete m.request.mcpServers;
  }
  return { line: Buffer.from(`${JSON.stringify(m)}\n`), id: typeof m.request_id === "string" ? m.request_id : undefined, mcpServers };
}

/**
 * claude's answer to the initialize request `id`, with `fields` set in it: what cc-remote knows of
 * that request and claude never saw to say, such as a plugin that couldn't be copied up
 * (`plugins_applied: false`) or MCP servers taken out to bridge here (`mcp_servers_applied: true`).
 * Only the first answer to that request; every other line goes on as it is.
 */
export function initializeApplied(id: string, fields: Record<string, boolean>): (line: string) => string {
  let waiting = true;
  return (line) => {
    if (!waiting || !line.includes('"control_response"') || !line.includes(JSON.stringify(id))) return line;
    const m = JSON.parse(line);
    if (m.type !== "control_response" || m.response?.request_id !== id) return line;
    waiting = false;
    if (m.response.subtype === "success") m.response.response = { ...m.response.response, ...fields };
    return JSON.stringify(m);
  };
}
