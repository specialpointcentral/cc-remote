import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createPopover } from './popover.mjs';

const MAX_AGE = 30 * 60_000;
/** Refresh in the background once the oldest shown value is this old, and no more often. */
const AUTO_AGE = 20 * 60_000;
/** After a failed refresh, wait this long before trying again on its own. */
const FAILED_GAP = 30 * 60_000;
const HOUR = 3600_000;
/** The windows' lengths; model-specific limits are weekly. */
const FIVE_HOURS = 5 * HOUR, WEEK = 7 * 24 * HOUR;
let timer;
let popover;
let watcher;
let soon;
const run = promisify(execFile);

const validWindow = (w) => w && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 && Number.isFinite(Date.parse(w.observedAt));

/** Match the remote status line's compact reset countdown. */
function remainingTime(reset, now = Date.now()) {
  if (typeof reset !== 'number' || !Number.isFinite(reset) || reset <= now) return null;
  const seconds = Math.floor((reset - now) / 1000);
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return '<1m';
}

/**
 * The remote status line's colours (`pace_c` in its statusline-command.sh): "ok" at or under the
 * even pace for the time gone in the window, "warn" over it, "high" over it by 60% of the headroom
 * left (pace 50%: over 50% warns, over 80% is high). Without a reset ahead, its fixed 50%/80% scale.
 */
export function paceLevel(used, resetsAt, windowMs, now = Date.now()) {
  if (typeof resetsAt === 'number' && resetsAt > now) {
    const pace = ((windowMs - Math.min(resetsAt - now, windowMs)) / windowMs) * 100;
    return used > pace + (100 - pace) * 0.6 ? 'high' : used > pace ? 'warn' : 'ok';
  }
  return used >= 80 ? 'high' : used >= 50 ? 'warn' : 'ok';
}

/** The popover's rows from an older cc-remote's cache: 5 hours, 7 days, Fable, then any other model limit, of those it has a value for. */
export function formatPanel(account, modelLimits, now = Date.now()) {
  const models = Array.isArray(modelLimits?.models) ? modelLimits.models.filter((m) => typeof m?.name === 'string') : [];
  const isFable = (m) => m.name.toLowerCase() === 'fable';
  return [
    ['5 小时', account?.fiveHour, FIVE_HOURS], ['7 天', account?.sevenDay, WEEK], ['Fable', models.find(isFable), WEEK],
    ...models.filter((m) => !isFable(m)).map((m) => [m.name, m, WEEK]),
  // A window with no value (the account lacks it, or it hasn't been seen yet) isn't listed at all.
  ].filter(([, w]) => validWindow(w)).map(([label, w, windowMs]) => {
    const stale = now - Date.parse(w.observedAt) > MAX_AGE || (typeof w.resetsAt === 'number' && w.resetsAt <= now);
    return { label, used: w.usedPercent, remaining: remainingTime(w.resetsAt, now), stale, level: paceLevel(w.usedPercent, w.resetsAt, windowMs, now) };
  });
}

const TONE = { ok: 'neutral', warn: 'warning', high: 'danger' };

/** The server's grading of a row, for a row whose pace can't be worked out. */
const SEVERITY_LEVEL = { normal: 'ok', warning: 'warn', critical: 'high', error: 'high' };
/** A group's window length, for the pace colours. */
const GROUP_WINDOW = { session: FIVE_HOURS, weekly: WEEK };

/**
 * A row's colour: by pace, as the remote status line colours its 5h and 7d bars, when the row's
 * window length is known and its reset is ahead. Otherwise the server's grading, else the fixed
 * 50%/80% scale. The server grades by how much is used alone, so it says normal to a week half
 * used on its first day.
 */
export function rowLevel(row, now = Date.now()) {
  const windowMs = GROUP_WINDOW[row.group];
  if (windowMs && typeof row.resetsAt === 'number' && row.resetsAt > now) return paceLevel(row.usedPercent, row.resetsAt, windowMs, now);
  return SEVERITY_LEVEL[row.severity] ?? paceLevel(row.usedPercent, null, WEEK, now);
}
const GROUP_LABEL = { session: '会话', weekly: '每周' };

const validRow = (r) => validWindow(r) && typeof r.kind === 'string' && r.kind && typeof r.group === 'string' && r.group;

/**
 * The plan's rows cc-remote saved (src/usage.ts LimitRow), when it saved any: the server's, or ones
 * it made from the older fixed windows. Undefined for a cache an older cc-remote wrote: then the
 * fixed windows show, as before.
 */
export function limitRows(limits) {
  if (!limits || !Array.isArray(limits.rows) || (limits.source !== 'server' && limits.source !== 'windows')) return undefined;
  const rows = limits.rows.filter(validRow);
  // Made from fixed windows and none there: nothing better than the older files.
  return limits.source === 'server' || rows.length ? rows : undefined;
}

/** A row's name in the popover: its kind for the two every plan names, else its group and scope, or the kind as it is. */
export function rowLabel(row) {
  if (!row.scope && row.kind === 'session') return '5 小时会话';
  if (!row.scope && row.kind === 'weekly_all') return '每周 · 全部模型';
  return `${GROUP_LABEL[row.group] ?? row.group} · ${row.scope ?? row.kind}`;
}

/** Its short name on the status bar, which names no row for the five-hour session. */
const shortLabel = (row) => (!row.scope && row.kind === 'session' ? '' : row.scope ?? (row.kind === 'weekly_all' ? '每周' : rowLabel(row)));

/** The popover's rows: the plan's own, in the server's order, each coloured by rowLevel. */
export function formatLimits(rows, now = Date.now()) {
  return rows.map((row) => {
    const stale = now - Date.parse(row.observedAt) > MAX_AGE || (typeof row.resetsAt === 'number' && row.resetsAt <= now);
    return { label: rowLabel(row), short: shortLabel(row), used: row.usedPercent, remaining: remainingTime(row.resetsAt, now), stale, level: rowLevel(row, now), active: row.active === true };
  });
}

const RANK = { high: 3, warn: 2, ok: 1 };

/**
 * The item's icon and tooltip: a download arrow while cc-remote's checkout has a newer build or the
 * remote claude has a newer release, which the popover has buttons for; a gauge otherwise.
 */
function cueFor(update, hostClaude) {
  const what = [update && 'cc-remote', hostClaude?.available && '远端 Claude'].filter(Boolean);
  return what.length ? { icon: 'download', tooltip: `点击查看远程 Claude 用量 · ${what.join(' 和 ')} 可更新` } : { icon: 'gauge', tooltip: '点击查看远程 Claude 用量' };
}

/**
 * The status-bar item for the plan's rows: the server's headline row; without one, the row most in
 * trouble, then the most used. Its tone and staleness are that row's alone.
 */
export function formatLimitStatus(rows, update = null, hostClaude = null) {
  const cue = cueFor(update, hostClaude);
  // No limits to show: no number and no placeholder, the item stays only to open the popover.
  if (!rows.length) return { id: 'remote-usage', text: '远程 Claude', ...cue, tone: 'neutral' };
  const shown = rows.find((r) => r.active) ?? [...rows].sort((a, b) => (RANK[b.level] ?? 0) - (RANK[a.level] ?? 0) || b.used - a.used)[0];
  const text = `远程 Claude ${shown.short ? `${shown.short} ` : ''}${shown.used}%${shown.stale ? '（过期）' : ''}`;
  return { id: 'remote-usage', text, ...cue, tone: TONE[shown.level] };
}

/**
 * The status-bar item, labelled remote, apart from Orca's local Claude account: the five-hour row
 * (else the seven-day one), stale and coloured by that row alone, not by limits it doesn't show.
 */
export function formatStatus(rows, update = null, hostClaude = null) {
  const seven = rows.find((r) => r.label === '7 天');
  const shown = rows.find((r) => r.label === '5 小时') ?? seven;
  // A newer cc-remote or remote claude is a quiet cue on the item: its icon and tooltip, the popover has the button.
  const cue = cueFor(update, hostClaude);
  if (!shown) return { id: 'remote-usage', text: '远程 Claude：等待数据', ...cue, tone: 'neutral' };
  const text = `远程 Claude ${shown === seven ? '7 天 ' : ''}${shown.used}%${shown.stale ? '（过期）' : ''}`;
  return { id: 'remote-usage', text, ...cue, tone: TONE[shown.level] };
}

/**
 * A newer build of cc-remote in its source checkout, as cc-remote's update check saved it, unless
 * the install has switched since (install.json names another current version).
 */
export function readUpdate(dir, home = homedir()) {
  try {
    const s = JSON.parse(readSmall(join(dir, 'update-status.json')) ?? '');
    if (typeof s?.current !== 'string' || typeof s.latest !== 'string' || s.current === s.latest) return null;
    const install = readSmall(join(home, '.local', 'share', 'cc-remote', 'install.json'));
    const installed = install ? JSON.parse(install)?.current : undefined;
    return typeof installed === 'string' && installed !== s.current ? null : { current: s.current, latest: s.latest };
  } catch { return null; }
}

/** Whether version `a` comes before `b`, comparing major.minor.patch, as cc-remote's version.ts does. */
export function olderVersion(a, b) {
  const [x, y] = [a, b].map((v) => String(v).split(/[.-]/).map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

/**
 * The remote claude against its update channel, as cc-remote's host-claude.ts saved it (the check
 * rides along with `cc-remote usage`): named by the host's sha256, as the usage files are.
 */
export function readHostClaude(dir, host) {
  try {
    const key = createHash('sha256').update(host).digest('hex').slice(0, 24);
    const d = JSON.parse(readSmall(join(dir, `host-claude-v1-${key}.json`)) ?? '');
    if (d?.host !== host || typeof d.current !== 'string' || typeof d.channel !== 'string' || typeof d.checkedAt !== 'number') return null;
    return d.latest === undefined || typeof d.latest === 'string' ? d : null;
  } catch { return null; }
}

/**
 * The popover's remote claude section: while there is a newer release, or an update the button ran
 * is running or has said how it went (done, failed, or "stopped": the server is off, and cc-remote
 * doesn't start it for this). None otherwise.
 */
export function hostClaudeInfo(status, updating = { state: 'idle', message: null }) {
  const available = Boolean(status?.latest) && olderVersion(status.current, status.latest);
  if (!available && updating.state === 'idle') return null;
  return { current: status?.current ?? '', latest: status?.latest ?? null, channel: status?.channel ?? 'latest', available, state: updating.state, message: updating.message };
}

/** How long the popover keeps saying how an update its button ran went, before it shows what is true now. */
export const RESULT_SHOWN = 5 * 60_000;

/**
 * An update button's state: back to idle once its result (done, failed, stopped, partial) has been
 * shown for RESULT_SHOWN, so the banner doesn't stay after the update is over. A run in progress stays.
 */
export function settled(updating, now = Date.now()) {
  if (updating.state === 'idle' || updating.state === 'running') return updating;
  return now - (updating.at ?? 0) > RESULT_SHOWN ? { state: 'idle', message: null } : updating;
}

/** What a command said last, for a one-line message. */
const lastLine = (text) => String(text ?? '').trim().split('\n').map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 120);

/** Whether to refresh on its own: no data yet, data getting old, or a window past its reset. */
export function refreshDue(account, modelLimits, rows, now = Date.now()) {
  const observed = [account?.fiveHour, account?.sevenDay, ...(Array.isArray(modelLimits?.models) ? modelLimits.models : [])]
    .filter(validWindow).map((w) => Date.parse(w.observedAt));
  return !observed.length || now - Math.min(...observed) > AUTO_AGE || rows.some((row) => row.stale);
}

/** The same for the plan's rows; an account the server lists no limits for goes by when that was saved. */
export function limitsDue(limits, saved, shown, now = Date.now()) {
  const observed = saved.length ? saved.map((r) => Date.parse(r.observedAt)) : [Date.parse(limits?.observedAt)].filter(Number.isFinite);
  return !observed.length || now - Math.min(...observed) > AUTO_AGE || shown.some((row) => row.stale);
}

/** cc-remote's cache folder, found as cc-remote finds it (src/version.ts): test/plugin-contract.test.ts checks they agree. */
export function cacheRoot() {
  if (process.env.CC_REMOTE_USAGE_CACHE_DIR) return process.env.CC_REMOTE_USAGE_CACHE_DIR;
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'cc-remote');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'cc-remote');
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'cc-remote');
}

function readSmall(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 65_536 || (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return undefined;
    return readFileSync(path, 'utf8');
  } catch { return undefined; }
}

/** This host's cache files, named as cc-remote's usage.ts names them: by the host's sha256 alone. */
export function readCache(dir, host) {
  const key = createHash('sha256').update(host).digest('hex').slice(0, 24);
  const read = (kind) => {
    try {
      const data = JSON.parse(readSmall(join(dir, `${kind}-usage-v1-${key}.json`)) ?? '');
      return data?.host === host ? data : undefined;
    } catch { return undefined; /* None yet, or not ours. */ }
  };
  return { account: read('account'), model: read('model'), session: read('session'), limits: read('limits') };
}

/** How long the popover's compile may take: once per plugin version, but a minute wasn't enough on a busy machine. */
const COMPILE_TIMEOUT = 5 * 60_000;

/**
 * swiftc, in a process group of its own: a timeout or deactivate() stops the compiler processes it
 * starts too, or one would write its output after the failed compile's clean-up.
 */
function compile(args, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('The operation was aborted')); return; }
    const child = spawn('/usr/bin/swiftc', args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true, windowsHide: true });
    let said = '';
    child.stderr.on('data', (data) => { if (said.length < 8192) said += data; });
    let why;
    const stop = (reason) => {
      why ??= reason;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Gone already. */ }
    };
    const timer = setTimeout(() => stop(`swiftc took over ${COMPILE_TIMEOUT / 60_000} minutes`), COMPILE_TIMEOUT);
    const aborted = () => stop('The operation was aborted');
    signal?.addEventListener('abort', aborted, { once: true });
    const done = (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve();
    };
    child.on('error', done);
    child.on('close', (code) => done(code === 0 && !why ? undefined : new Error(why ?? `swiftc failed: ${lastLine(said) ?? `exit ${code}`}`)));
  });
}

/** Compile the macOS view from this approved plugin's source into a private cache. */
async function popoverExecutable(signal) {
  const source = fileURLToPath(new URL('./usage-popover.swift', import.meta.url));
  const digest = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16);
  const root = cacheRoot();
  const directory = join(root, 'popover');
  for (const path of [root, directory]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('popover cache is not private');
  }
  const executable = join(directory, `usage-${process.arch}-${digest}`);
  if (existsSync(executable)) {
    const info = lstatSync(executable);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || !(info.mode & 0o100)) throw new Error('popover executable is not private');
    return executable;
  }
  // What a compile that never finished left, such as one Orca quit during: not one running now.
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    try { if (name.endsWith('.tmp') && Date.now() - lstatSync(path).mtimeMs > 10 * 60_000) rmSync(path, { force: true }); } catch {}
  }
  const temp = `${executable}.${process.pid}.tmp`;
  try {
    await compile(['-O', source, '-o', temp], signal);
    chmodSync(temp, 0o700);
    renameSync(temp, executable);
    return executable;
  } finally { rmSync(temp, { force: true }); }
}

/** Runs `task` now, or once more right after the run in progress: a call while it runs is never lost. */
export function coalesce(task) {
  let running = false;
  let again = false;
  const run = async () => {
    if (running) { again = true; return; }
    running = true;
    try { await task(); } finally {
      running = false;
      if (again) { again = false; void run(); }
    }
  };
  return run;
}

let compiling;
let stopCompiling;
/** The popover's binary, compiled at most once at a time; deactivate() stops a compile in progress. */
function popoverBinary() {
  if (!compiling) {
    stopCompiling = new AbortController();
    compiling = popoverExecutable(stopCompiling.signal).catch((e) => { compiling = undefined; throw e; });
  }
  return compiling;
}

export default function activate(orca) {
  const dir = cacheRoot();
  let lastStatus = '';
  let lastPopover = '';
  let lastQuery = 0;
  let querying = false;
  let queryFailed = false;
  let popoverState = { rows: [], tokens: null, querying: false, queryFailed: false, host: '', update: null, hostClaude: null };
  // The update the popover's button runs: idle, running, done or failed, and what it said.
  let updating = { state: 'idle', message: null };
  // The same for the remote claude's button, which may also find the server stopped.
  let updatingClaude = { state: 'idle', message: null };
  const localBinary = () => {
    const path = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'cc-remote.exe' : 'cc-remote');
    return existsSync(path) ? path : 'cc-remote';
  };
  const hostName = () => process.env.CC_REMOTE_HOST?.trim() || readSmall(join(homedir(), '.config', 'cc-remote', 'host'))?.trim() || '';
  // A refresh asked for while one runs (a query starting or ending) runs right after it.
  const refresh = coalesce(async () => {
    try {
      const host = hostName();
      updating = settled(updating);
      updatingClaude = settled(updatingClaude);
      const { account, model, session, limits } = readCache(dir, host);
      // The plan's own rows when cc-remote saved them, else the fixed windows an older one saved.
      const planRows = limitRows(limits);
      const rows = planRows ? formatLimits(planRows) : formatPanel(account, model);
      const available = readUpdate(dir);
      const hostClaude = host ? hostClaudeInfo(readHostClaude(dir, host), updatingClaude) : null;
      const status = planRows ? formatLimitStatus(rows, available, hostClaude) : formatStatus(rows, available, hostClaude);
      const update = available || updating.state !== 'idle' ? { current: available?.current ?? '', latest: available?.latest ?? '', state: updating.state, message: updating.message } : null;
      popoverState = { rows, tokens: session?.totals ?? null, querying, queryFailed, host, update, hostClaude };
      // Apart: the popover's countdowns change every minute, the status bar's text rarely.
      const statusText = JSON.stringify(status);
      if (statusText !== lastStatus) {
        await orca.host.call('statusBar.update', status);
        lastStatus = statusText;
      }
      const popoverText = JSON.stringify(popoverState);
      if (popoverText !== lastPopover) {
        popover?.update(popoverState);
        lastPopover = popoverText;
      }
      // Sessions update the main windows only while they run, and model limits not at all.
      const due = planRows ? limitsDue(limits, planRows, rows) : refreshDue(account, model, rows);
      if (host && due) fetchRemote(queryFailed ? FAILED_GAP : AUTO_AGE);
    } catch (e) { console.error('Remote Claude usage status:', e.message); }
  });
  /** Runs `cc-remote usage`, which saves what it gets, unless one ran less than `minGap` ago. */
  const fetchRemote = (minGap) => {
    if (querying || Date.now() - lastQuery < minGap) return;
    lastQuery = Date.now();
    querying = true;
    queryFailed = false;
    void refresh();
    void run(localBinary(), ['usage'], { timeout: 30_000, windowsHide: true })
      .catch(() => { queryFailed = true; })
      .finally(() => { querying = false; void refresh(); });
  };
  /** The popover's update button: `cc-remote update`, which builds the source and switches to it. */
  const runUpdate = () => {
    if (updating.state === 'running') return;
    updating = { state: 'running', message: null };
    void refresh();
    void run(localBinary(), ['update', '--lang', 'zh'], { timeout: 20 * 60_000, windowsHide: true }).then(
      () => { updating = { state: 'done', message: '已更新，新开的聊天将使用新版本', at: Date.now() }; },
      (e) => {
        const said = `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 120);
        // 3: cc-remote switched and the plugin didn't follow; the retry's update then only does the plugin.
        updating = e.code === 3
          ? { state: 'partial', message: said || '用量插件未更新', at: Date.now() }
          : { state: 'failed', message: said || '运行 cc-remote update 查看原因', at: Date.now() };
      },
    ).finally(() => void refresh());
  };
  /**
   * The popover's remote claude button: `cc-remote update --host-claude`, which runs claude update
   * on the server; 75 when the server can't be reached, which it doesn't start for this.
   */
  const runHostClaudeUpdate = () => {
    if (updatingClaude.state === 'running') return;
    updatingClaude = { state: 'running', message: null };
    void refresh();
    void run(localBinary(), ['update', '--host-claude', '--lang', 'zh'], { timeout: 15 * 60_000, windowsHide: true }).then(
      ({ stdout }) => { updatingClaude = { state: 'done', message: lastLine(stdout) ?? '已更新，新开的聊天将使用新版本', at: Date.now() }; },
      (e) => {
        const said = lastLine(`${e.stdout ?? ''}\n${e.stderr ?? ''}`);
        updatingClaude = e.code === 75
          ? { state: 'stopped', message: said ?? '服务器未开机：发一条聊天消息让它开机后再更新', at: Date.now() }
          : { state: 'failed', message: said ?? '运行 cc-remote update --host-claude 查看原因', at: Date.now() };
      },
    ).finally(() => void refresh());
  };
  if (process.platform === 'darwin') {
    popover = createPopover(async () => {
      const child = spawn(await popoverBinary(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.stderr.on('data', (data) => console.error('Remote Claude usage popover:', String(data).trim()));
      return child;
    }, (action) => {
      if (action === 'update') runUpdate();
      else if (action === 'host-claude-update') runHostClaudeUpdate();
      // A click showed it: refreshed then, at most once a minute; its button refreshes at once.
      else fetchRemote(action === 'shown' ? 60_000 : 0);
    });
    // Compiled if need be, then started hidden ahead of the first click, which then only shows it.
    popover.warm().catch((e) => console.error('Remote Claude usage popover:', e.message));
  }
  orca.commands?.register('usage.open', async () => {
    if (popover) {
      try {
        await popover.toggle(popoverState);
      } catch (e) {
        console.error('Remote Claude usage popover:', e.message);
        return '无法打开远程 Claude 用量弹窗';
      }
      return;
    }
    return '远程 Claude 用量弹窗目前仅支持 macOS';
  });
  void refresh();
  // Reads local files; asks the host only through refreshDue's throttle, or when the popover opens.
  timer = setInterval(refresh, 10_000);
  timer.unref?.();
  // What cc-remote saves shows once saved: a refresh's usage before the update checks that `cc-remote
  // usage` runs after it are done, and a chat turn's limits. The timer still reads it without this.
  try {
    watcher = watch(dir, () => {
      if (soon) return;
      soon = setTimeout(() => { soon = undefined; void refresh(); }, 200);
      soon.unref?.();
    });
    watcher.on('error', () => {});
    watcher.unref?.();
  } catch { /* No cache folder yet. */ }
}

export function deactivate() {
  if (timer) clearInterval(timer);
  watcher?.close();
  watcher = undefined;
  if (soon) clearTimeout(soon);
  soon = undefined;
  popover?.stop();
  popover = undefined;
  stopCompiling?.abort();
  compiling = undefined;
}
