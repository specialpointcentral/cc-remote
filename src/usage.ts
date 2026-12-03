import { createHash } from "node:crypto";
import { join } from "node:path";
import { readPrivateJson, writePrivateJson } from "./setup/files";
import { cacheFolder } from "./version";

/** The four cumulative token counters Claude reports per model. */
export type TokenTotals = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type SessionUsage = { sessionId: string; observedAt: string; totals: TokenTotals };
export type UsageWindow = { usedPercent: number; resetsAt: number | null; observedAt: string };
type ModelWindow = UsageWindow & { name: string };

/**
 * One of the plan's limits, in the server's own terms: a row of the usage endpoint's limits[], which
 * the SDK has a client render as it is. A row is classified by its kind ('session', 'weekly_all',
 * 'weekly_scoped' or one cc-remote doesn't know), grouped by its group in the server's order,
 * coloured by the server's severity, and the row marked active is the one a single-value indicator
 * shows. An account has the rows its plan has: none for a five-hour session on a plan without one,
 * a weekly row for each model or surface with a limit of its own.
 */
export type LimitRow = UsageWindow & {
  kind: string;
  group: string;
  /** The model or surface a scoped row is for, by the server's display name. */
  scope?: string;
  /** The server's grading: 'normal', 'warning', 'critical'; absent on rows cc-remote made itself. */
  severity?: string;
  /** The server's headline row. */
  active?: true;
};
/** The plan's rows: the server's (`server`), or cc-remote's from the older fixed windows (`windows`), when a reply has no rows. */
export type Limits = { source: "server" | "windows"; rows: LimitRow[] };

/** Quota windows in the saved form, from a query or the cache; `extra`, the extra-usage spend, from a query only. */
export type FetchedUsage = { fiveHour?: UsageWindow; sevenDay?: UsageWindow; models?: ModelWindow[]; limits?: Limits; extra?: { usedPercent: number } };

type Kind = "session" | "account" | "model" | "limits";
/**
 * Named by the host alone, unlike the version cache: the Orca plugin finds the same file with the
 * same sha256, and refreshes in Orca's environment, which may lack the CC_REMOTE_SSH of sessions.
 */
const cacheFile = (kind: Kind, host: string) =>
  join(Bun.env.CC_REMOTE_USAGE_CACHE_DIR || cacheFolder(), `${kind}-usage-v1-${createHash("sha256").update(host).digest("hex").slice(0, 24)}.json`);

/** A finite number from 0 to `max`. */
const amount = (n: unknown, max = Infinity): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= max;

/** A saved window as cc-remote writes it, or undefined. */
const savedWindow = <T>(w: T): T | undefined => {
  const x = w as any;
  return amount(x?.usedPercent, 100) && typeof x.observedAt === "string" && (x.resetsAt === null || amount(x.resetsAt)) ? w : undefined;
};

/** Every file names its host and when it was written. */
function save(kind: Kind, host: string, data: object): void {
  try {
    writePrivateJson(cacheFile(kind, host), { host, observedAt: new Date().toISOString(), ...data });
  } catch (e) {
    console.error(`cc-remote: could not save ${kind} usage: ${(e as Error).message}`);
  }
}

/** An event may carry only one window: keep the saved other one. */
function saveAccount(host: string, fiveHour: UsageWindow | undefined, sevenDay: UsageWindow | undefined): void {
  if (!fiveHour && !sevenDay) return;
  const old = lastAccountUsage(host);
  save("account", host, { fiveHour: fiveHour ?? old?.fiveHour, sevenDay: sevenDay ?? old?.sevenDay });
}

/** A rate-limit window type, as claude's events name them, and the plan row it is. */
const EVENT_ROWS: Record<string, { kind: string; scope?: string }> = {
  five_hour: { kind: "session" },
  seven_day: { kind: "weekly_all" },
  seven_day_opus: { kind: "weekly_scoped", scope: "Opus" },
  seven_day_sonnet: { kind: "weekly_scoped", scope: "Sonnet" },
};
/** A window's status in claude's events, as the server's grading of a row. */
const EVENT_SEVERITY: Record<string, string> = { allowed: "normal", allowed_warning: "warning", rejected: "critical" };

/** From claude's rate_limit_event: fractions of 1 (unlike the status line's percentages) and resets in epoch seconds. */
export function rememberAccountUsage(host: string, message: any): void {
  const info = message?.type === "rate_limit_event" ? message.rate_limit_info : undefined;
  if (!info || typeof info !== "object") return;
  const observedAt = new Date().toISOString();
  const window = (w: any): UsageWindow | undefined => amount(w?.utilization, 1)
    ? { usedPercent: Math.round(w.utilization * 10000) / 100, resetsAt: amount(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt * 1000 : null, observedAt }
    : undefined;
  const pick = (type: string) => window(info.unifiedWindows?.[type]) ?? (info.rateLimitType === type ? window(info) : undefined);
  const status = (type: string) => (info.unifiedWindows?.[type] ? info.unifiedWindows[type].status : info.rateLimitType === type ? info.status : undefined);
  saveAccount(host, pick("five_hour"), pick("seven_day"));
  updateLimits(host, Object.keys(EVENT_ROWS).flatMap((type) => {
    const w = pick(type);
    return w ? [{ ...EVENT_ROWS[type]!, window: w, severity: EVENT_SEVERITY[status(type)] }] : [];
  }));
}

/**
 * A session's event brings the plan rows it names up to date: their use, reset and grading. It adds
 * none: which rows the plan has is the server's word, from the last query.
 */
function updateLimits(host: string, updates: { kind: string; scope?: string; window: UsageWindow; severity?: string }[]): void {
  const saved = savedLimits(host);
  if (!saved || !updates.length) return;
  let changed = false;
  const rows = saved.rows.map((row) => {
    const u = updates.find((u) => u.kind === row.kind && (u.scope ?? "").toLowerCase() === (row.scope ?? "").toLowerCase());
    if (!u) return row;
    changed = true;
    return { ...row, ...u.window, ...(u.severity ? { severity: u.severity } : {}) };
  });
  if (changed) save("limits", host, { source: saved.source, rows });
}

/** A string up to `max` characters, trimmed; undefined for anything else. */
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : undefined);

/** An ISO time as epoch milliseconds, or null. */
const isoTime = (v: unknown) => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** The server's rows in its order, or undefined when the reply has none (an older CLI or server); empty when the server lists no limits. */
function serverRows(rows: unknown, observedAt: string): LimitRow[] | undefined {
  if (!Array.isArray(rows)) return undefined;
  return rows.flatMap((r: any) => {
    const kind = text(r?.kind, 40), group = text(r?.group, 40);
    if (!kind || !group || !amount(r.percent, 100)) return [];
    const scope = text(r.scope?.model?.display_name, 80) ?? text(r.scope?.surface?.display_name, 80);
    const severity = text(r.severity, 20);
    return [{
      kind, group, ...(scope ? { scope } : {}), usedPercent: r.percent, resetsAt: isoTime(r.resets_at), observedAt,
      ...(severity ? { severity } : {}), ...(r.is_active === true ? { active: true as const } : {}),
    }];
  });
}

/** Rows made from the fixed windows of a reply without the server's rows, in the order the plugin used to show them. */
function windowRows(usage: FetchedUsage, values: Record<string, any>, window: (w: any) => UsageWindow | undefined): LimitRow[] {
  const rows: LimitRow[] = [];
  const add = (kind: string, group: string, w: UsageWindow | undefined, scope?: string) => {
    if (w) rows.push({ kind, group, ...(scope ? { scope } : {}), usedPercent: w.usedPercent, resetsAt: w.resetsAt, observedAt: w.observedAt });
  };
  add("session", "session", usage.fiveHour);
  add("weekly_all", "weekly", usage.sevenDay);
  for (const m of usage.models ?? []) add("weekly_scoped", "weekly", m, m.name);
  const named = new Set((usage.models ?? []).map((m) => m.name.toLowerCase()));
  for (const [key, name] of [["seven_day_opus", "Opus"], ["seven_day_sonnet", "Sonnet"]] as const) {
    if (!named.has(name.toLowerCase())) add("weekly_scoped", "weekly", window(values[key]), name);
  }
  return rows;
}

/** The plan rows saved for this host, or undefined. */
export function savedLimits(host: string): Limits | undefined {
  const value = readPrivateJson(cacheFile("limits", host)) as any;
  if (value?.host !== host || (value.source !== "server" && value.source !== "windows") || !Array.isArray(value.rows)) return undefined;
  const rows = (value.rows as LimitRow[]).filter((r) => text(r?.kind, 40) && text(r?.group, 40) && savedWindow(r));
  return { source: value.source, rows };
}

export function lastAccountUsage(host: string): Pick<FetchedUsage, "fiveHour" | "sevenDay"> | undefined {
  const value = readPrivateJson(cacheFile("account", host));
  if (value?.host !== host) return undefined;
  const fiveHour = savedWindow(value.fiveHour as UsageWindow), sevenDay = savedWindow(value.sevenDay as UsageWindow);
  return fiveHour || sevenDay ? { fiveHour, sevenDay } : undefined;
}

/** Every window saved for this host, for when a query fails: from earlier queries and session events. */
export function savedUsage(host: string): FetchedUsage | undefined {
  const value = readPrivateJson(cacheFile("model", host)) as any;
  const models = value?.host === host && Array.isArray(value.models)
    ? (value.models as ModelWindow[]).filter((m) => typeof m?.name === "string" && m.name && savedWindow(m))
    : [];
  const account = lastAccountUsage(host);
  const limits = savedLimits(host);
  return account || models.length || limits ? { ...account, models, ...(limits ? { limits } : {}) } : undefined;
}

/** From the SDK's usage query: 0–100 percentages and ISO reset times. Saves and returns what it understood. */
export function rememberFetchedUsage(host: string, limits: unknown): FetchedUsage {
  // What follows replaces the saved windows, so a reply that is no reply must not get that far.
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) throw new Error("the usage query returned no usage report");
  const values = limits as Record<string, any>;
  const observedAt = new Date().toISOString();
  const window = (w: any): UsageWindow | undefined => {
    if (!amount(w?.utilization, 100)) return undefined;
    const reset = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
    return { usedPercent: w.utilization, resetsAt: Number.isFinite(reset) ? reset : null, observedAt };
  };
  const usage: FetchedUsage = { fiveHour: window(values.five_hour), sevenDay: window(values.seven_day) };
  if (Array.isArray(values.model_scoped)) {
    usage.models = values.model_scoped.flatMap((item: any) => {
      const name = typeof item?.display_name === "string" ? item.display_name.trim() : "";
      const w = window(item);
      return name && name.length <= 80 && w ? [{ name, ...w }] : [];
    });
    // Separate from live account events: an older running cc-remote must not erase model limits.
    save("model", host, { models: usage.models });
  }
  // The server's word on which windows the account has: one it no longer lists goes, rather than
  // living on, stale, in an older plugin's status bar. Events only ever add to what they name.
  save("account", host, { fiveHour: usage.fiveHour, sevenDay: usage.sevenDay });
  // The server's rows when the reply has them (the SDK leaves them untyped there), else the fixed windows'.
  const rows = serverRows(values.limits, observedAt);
  usage.limits = rows ? { source: "server", rows } : { source: "windows", rows: windowRows(usage, values, window) };
  save("limits", host, usage.limits);
  const extra = values.extra_usage;
  if (extra?.is_enabled === true && amount(extra.utilization, 100)) usage.extra = { usedPercent: extra.utilization };
  return usage;
}

/** Keep only numeric totals and an identifier, never conversation text or credentials. */
export function rememberSessionUsage(host: string, message: any): void {
  if (message?.type !== "result" || typeof message.session_id !== "string" || !message.session_id) return;
  const totals = tokenTotals(message.modelUsage);
  if (totals) save("session", host, { sessionId: message.session_id, totals });
}

export function lastSessionUsage(host: string): SessionUsage | undefined {
  const value = readPrivateJson(cacheFile("session", host)) as any;
  const t = value?.totals;
  const valid = typeof value?.sessionId === "string" && typeof value.observedAt === "string" && t && [t.input, t.output, t.cacheRead, t.cacheWrite].every((n) => amount(n));
  return valid ? value : undefined;
}

const TOKEN_FIELDS = { input: "inputTokens", output: "outputTokens", cacheRead: "cacheReadInputTokens", cacheWrite: "cacheCreationInputTokens" } as const;

/** Model totals are cumulative; sum the latest snapshot, never successive result messages. */
function tokenTotals(models: unknown): TokenTotals | undefined {
  if (!models || typeof models !== "object" || Array.isArray(models)) return undefined;
  const total: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const m of Object.values(models) as any[]) {
    for (const [key, field] of Object.entries(TOKEN_FIELDS) as [keyof TokenTotals, string][]) {
      if (!amount(m?.[field])) return undefined;
      total[key] += m[field];
    }
  }
  return total;
}

/** A row's name: its scope's, else what its kind is; a kind cc-remote doesn't know shows as it is. */
export function limitLabel(row: LimitRow): string {
  if (row.scope) return row.kind === "session" ? `Session · ${row.scope}` : row.scope;
  return ({ session: "Session (5-hour)", weekly_all: "All models" } as Record<string, string>)[row.kind] ?? row.kind;
}

/**
 * The plan's limits: the rows it has, under their groups in the server's order, the headline marked;
 * without rows (a cache from an older cc-remote), the fixed windows that were saved.
 */
function limitLines(usage: FetchedUsage | undefined, line: (label: string, w: UsageWindow | undefined) => string): string[] {
  const rows = usage?.limits && (usage.limits.source === "server" || usage.limits.rows.length) ? usage.limits.rows : undefined;
  if (rows) {
    if (!rows.length) return ["Plan limits: none listed for this account"];
    const groups = [...new Set(rows.map((r) => r.group))];
    return groups.flatMap((g) => [
      `${g.charAt(0).toUpperCase()}${g.slice(1)}:`,
      ...rows.filter((r) => r.group === g).map((r) => `  ${line(limitLabel(r), r)}${r.active ? " (headline)" : ""}${r.severity && r.severity !== "normal" ? ` [${r.severity}]` : ""}`),
    ]);
  }
  const windows = [["5-hour", usage?.fiveHour], ["7-day", usage?.sevenDay], ...(usage?.models ?? []).map((m) => [m.name, m])] as [string, UsageWindow | undefined][];
  const known = windows.filter(([, w]) => w);
  return known.length ? known.map(([label, w]) => line(label, w)) : ["Plan limits: unavailable"];
}

/**
 * Show account-wide windows separately from a locally observed, possibly older session. `saved`:
 * the windows come from the cache, each with when it was observed.
 */
export function renderUsage(host: string, usage: FetchedUsage | undefined, last: SessionUsage | undefined, saved = false): string {
  const line = (label: string, w: UsageWindow | undefined) => {
    if (!w) return `${label}: unavailable`;
    const reset = w.resetsAt === null ? "" : `, resets ${new Date(w.resetsAt).toISOString()}`;
    return `${label}: ${w.usedPercent}% used${reset}${saved ? `, observed ${w.observedAt}` : ""}`;
  };
  const t = last?.totals;
  return [
    `Remote Claude usage: ${host}${saved ? " (saved values: the query failed)" : ""}`,
    ...limitLines(usage, line),
    ...(usage?.extra ? [`Extra usage: ${usage.extra.usedPercent}% of the monthly limit`] : []),
    "",
    last && t
      ? `Most recently completed session: ${last.sessionId}\nObserved: ${last.observedAt}\nSession token totals (all models):\nInput: ${t.input}\nOutput: ${t.output}\nCache read: ${t.cacheRead}\nCache write: ${t.cacheWrite}`
      : "No completed session usage recorded locally yet.",
  ].join("\n");
}
