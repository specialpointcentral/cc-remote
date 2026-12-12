#!/usr/bin/env bun
import { setQueryOptionsTransform } from "@agentclientprotocol/claude-agent-acp";
import acpPkg from "@agentclientprotocol/claude-agent-acp/package.json";
import { acpProtocolsFromEnv, serveAcp } from "@agentclientprotocol/claude-agent-acp/dist/serve.js";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { runClaude } from "./auth-cache";
import { claudeCompat } from "./claude";
// Static imports: a dynamic import() makes the compiled bundle initialize zod out of order.
import { main as setup } from "./setup/index";
import { bundledPluginVersion } from "./setup/orca-plugin-bundle";
import { configuredHost, main as update } from "./update/index";
import { VERSION_ID } from "./update/local";
import { refreshUpdateStatus, updateNotice } from "./update/notice";
import { remote } from "./options";
import { RedactionError, redaction } from "./redact";
import { settingsProblems } from "./rules";
import { stopRelays } from "./host-process";
import { WINDOWS } from "./platform";
import { hostVersion, quote, rsh } from "./ssh";
import { killAll } from "./tools";
import { home } from "./tools/util";
import { checkHostClaude, updateAvailable } from "./host-claude";
import { savedVersion, tooOld } from "./version";
import { downRecently, wakeArgv, wakeConfig } from "./wake";
import { type FetchedUsage, lastSessionUsage, rememberFetchedUsage, renderUsage, savedUsage } from "./usage";
import { remoteUsage } from "./usage-query";

const USAGE = `Usage: cc-remote [--host <host>]
       cc-remote [--host <host>] --cli <claude arguments...>
       cc-remote [--host <host>] claude <claude arguments...>
       cc-remote [--host <host>] doctor
       cc-remote [--host <host>] usage
       cc-remote [--host <host>] setup [options]     (see cc-remote setup --help)
       cc-remote [--host <host>] update [options]    (see cc-remote update --help)

Claude Code as an ACP agent, with the model on a remote host and the tools on this machine.
Point an ACP client (Zed, paseo, ...) at \`cc-remote --host <host>\`.

  --host <host>    ssh host where claude is installed and logged in
                   (else $CC_REMOTE_HOST, else ~/.config/cc-remote/host)
  --cli <args...>  run claude on the host with these arguments, e.g. --cli auth login
  claude <args...> stand in for the claude executable of an app that embeds the Claude
                   Agent SDK, such as Orca: its tools run here, in the current directory.
                   Also what cc-remote does when it is run under the name \`claude\`
  doctor           check the connection and the remote claude version
  usage            show remote subscription limits and locally observed session tokens
  setup            set up this machine, the host and Orca step by step; --check only verifies
  update           build the source checkout beside the current version and switch to it
  -v, --version    print the version
  -h, --help       print this help

  CC_REMOTE_SSH="ssh -p 2222"   ssh command to use, like rsync's RSYNC_RSH`;

/** A binary from `bun build --compile`, as opposed to `bun src/main.ts`. */
const COMPILED = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/");

const fail = (message: string): never => {
  console.error(`cc-remote: ${message}`);
  process.exit(1);
};

function parse(argv: string[]) {
  const args = { host: undefined as string | undefined, cli: undefined as string[] | undefined, claude: undefined as string[] | undefined, doctor: false, usage: false, version: false, help: false, sub: undefined as { name: "setup" | "update"; argv: string[] } | undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--cli") { args.cli = argv.slice(i + 1); break; }
    if (a === "claude") { args.claude = argv.slice(i + 1); break; }
    if (a === "setup" || a === "update") { args.sub = { name: a, argv: argv.slice(i + 1) }; break; }
    if (a === "--host") args.host = argv[++i] ?? fail("--host needs a value");
    else if (a.startsWith("--host=")) args.host = a.slice(7);
    else if (a === "doctor") args.doctor = true;
    else if (a === "usage") args.usage = true;
    else if (a === "-v" || a === "--version") args.version = true;
    else if (a === "-h" || a === "--help") args.help = true;
    else fail(`unknown argument ${a}. See cc-remote --help`);
  }
  return args;
}

/**
 * Reads the redaction settings before anything goes to the host: when they're on but can't be
 * used, nothing starts, rather than send this machine's values unfiltered.
 */
function checkRedaction() {
  try {
    return redaction();
  } catch (e) {
    if (e instanceof RedactionError) return fail(`${e.message}. Fix it, or run cc-remote setup again`);
    throw e;
  }
}

const host = (flag?: string): string =>
  configuredHost(process.env, home, flag) ?? fail("no host. Pass --host, set CC_REMOTE_HOST, or write the host to ~/.config/cc-remote/host");

/** A yes/no question at a terminal; no is the default. */
async function ask(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function doctor(target: string) {
  console.log(`cc-remote ${VERSION_ID} (claude-agent-acp ${acpPkg.version})`);
  console.log(`host: ${target} via ${rsh().join(" ")}`);
  // Asked alongside the host, so the source check (local git, silent on failure) adds no wait.
  const latest = refreshUpdateStatus(process.env, { force: true });
  const wake = wakeConfig(target);
  if (wake.problem) console.log(`wake hook: not used: ${wake.problem}`);
  else if (wake.hook) console.log(`wake hook: ${wakeArgv(wake.hook, target).join(" ")} (waits up to ${wake.hook.wait}s; run for a message when ${target} can't be reached)`);
  // Always asked live; what it finds is what session starts go by for the next while.
  let out = await hostVersion(target, true);
  // A host with a wake hook may be stopped on purpose, and doctor doesn't start it: what it said last stands.
  const saved = !out && wake.hook && downRecently(target) ? savedVersion(target, true) : undefined;
  if (saved) {
    console.log(`remote claude: ${saved} (as last seen: ${target} is not reachable, probably stopped; doctor doesn't start it)`);
    out = saved;
  }
  if (!out) fail(`could not run claude on ${target}`);
  if (!saved) console.log(`remote claude: ${out}`);
  const problem = tooOld(target, out!);
  if (problem) fail(problem);
  // Off under update's own check (CC_REMOTE_NO_UPDATE_CHECK), which only needs the version above.
  const newer = await checkHostClaude(target, { force: !saved });
  if (updateAvailable(newer)) console.log(`remote claude update: ${newer.latest} is out on ${newer.channel} (cc-remote update --host-claude)`);
  const r = checkRedaction();
  if (r.on) {
    const kinds = [...new Set(r.values.map((v) => v.kind))].join(", ");
    console.log(`redaction: on, ${r.values.length} values (${kinds})${r.skipped.length ? `; too short to replace: ${r.skipped.map((v) => v.text).join(", ")}` : ""}`);
  } else console.log(r.active ? "redaction: off (earlier placeholders are still restored)" : "redaction: off");
  // Local, and per project: the rules the local shell tool goes by, read from here.
  for (const p of settingsProblems(process.cwd())) {
    console.log(`warning: ${p}. Until it's fixed, every local shell command here asks for approval first (dontAsk mode refuses them).`);
  }
  console.log("ok");
  await latest;
  const notice = updateNotice();
  if (notice) console.log(notice);
  // Asked only of someone at a terminal: under Orca or an ACP client, doctor runs with no one to answer.
  // The update checks the server this doctor just did.
  if (notice && process.stdin.isTTY && process.stdout.isTTY && (await ask("Update now? [y/N] "))) process.exitCode = await update(["--host", target]);
}

/**
 * claude-agent-acp runs `claude auth status`, `claude auth logout` and the like itself. This points
 * it at a script that runs them on the host, through `cc-remote --cli`.
 */
function claudeShim(target: string) {
  const self = COMPILED ? [process.execPath] : [process.execPath, Bun.main];
  const name = `claude-${Bun.hash(target).toString(36)}`;
  const command = [...self, "--host", target, "--cli"];
  if (WINDOWS) {
    // The temp folder is already per user there.
    const file = join(tmpdir(), "cc-remote", `${name}.cmd`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `@echo off\r\n${command.map((a) => `"${a}"`).join(" ")} %*\r\n`);
    return file;
  }
  const dir = `/tmp/cc-remote-${userInfo().uid}`;
  const file = `${dir}/${name}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `#!/bin/sh\nexec ${command.map(quote).join(" ")} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** As claude-agent-acp's own entry point: ACP on stdio, everything else on stderr. */
function serve(target: string) {
  process.env.CLAUDE_CODE_EXECUTABLE = claudeShim(target);
  setQueryOptionsTransform(remote(target));
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
  console.debug = console.error;
  process.on("unhandledRejection", (reason) => console.error("cc-remote: unhandled rejection:", reason));
  const acp = serveAcp(undefined, { protocols: acpProtocolsFromEnv(Bun.env.CLAUDE_AGENT_ACP_PROTOCOL) });
  void refreshUpdateStatus();
  const shutdown = async () => {
    await acp.dispose().catch((e: unknown) => console.error("cc-remote: cleanup failed:", e));
    // Sessions under the relay would keep claude running on the host for the grace period.
    await stopRelays();
    process.exit(0);
  };
  acp.closed.then(shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", shutdown);
  process.stdin.resume();
}

// We approve our read-only tools with bare allowedTools entries on purpose, which the SDK warns about.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: [{ code?: string }?]) => {
  if (rest[0]?.code !== "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") emitWarning(warning, ...(rest as []));
}) as typeof process.emitWarning;

/**
 * A compiled cc-remote run as `claude` (a link or copy by that name) takes every argument as
 * claude's. Under bun the script's name is already resolved through links, so there it's only
 * `cc-remote claude`.
 */
const asClaude = COMPILED && basename(process.argv0).replace(/\.exe$/i, "") === "claude";

const args = asClaude ? { ...parse([]), claude: process.argv.slice(2) } : parse(process.argv.slice(2));
if (args.version) {
  // The first word is what install.sh and `cc-remote update` file the binary under.
  console.log(`${VERSION_ID} (cc-remote, claude-agent-acp ${acpPkg.version}, usage plugin ${bundledPluginVersion})`);
} else if (args.sub) {
  // Before host(): setup is how a host gets configured, and update needs none. The global flags
  // before it still go to it: --host, and --help for its own.
  const main = args.sub.name === "setup" ? setup : update;
  process.exit(await main([...(args.host ? ["--host", args.host] : []), ...(args.help ? ["--help"] : []), ...args.sub.argv]));
} else if (args.claude) {
  const target = host(args.host);
  checkRedaction();
  process.on("exit", killAll);
  await claudeCompat(target, args.claude);
} else if (args.help) {
  console.log(USAGE);
} else {
  const target = host(args.host);
  if (!args.doctor) checkRedaction();
  process.on("exit", killAll);
  if (args.cli) process.exit(await runClaude(target, args.cli, process.cwd()));
  else if (args.doctor) await doctor(target);
  else if (args.usage) {
    // The Orca plugin runs this every so often: the update check rides along, for its popover.
    const checked = refreshUpdateStatus();
    let usage: FetchedUsage | undefined;
    let saved = false;
    try {
      usage = rememberFetchedUsage(target, await remoteUsage(target));
    } catch (e) {
      // Still exit 1, which tells the Orca plugin its refresh failed.
      console.error(`cc-remote: could not query remote usage: ${(e as Error).message}`);
      process.exitCode = 1;
      usage = savedUsage(target);
      saved = true;
    }
    console.log(renderUsage(target, usage, lastSessionUsage(target), saved));
    // After the usage query, which found whether the host is up: a stopped one isn't asked again.
    await Promise.all([checked, checkHostClaude(target)]);
  }
  else serve(target);
}
