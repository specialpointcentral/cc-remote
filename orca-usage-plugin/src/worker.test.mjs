import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import activate, { coalesce, deactivate, formatLimits, formatLimitStatus, formatPanel, formatStatus, hostClaudeInfo, limitRows, limitsDue, olderVersion, paceLevel, readHostClaude, refreshDue, RESULT_SHOWN, rowLabel, settled } from './worker.mjs';

const now = Date.parse('2026-11-19T12:00:00Z');
const recent = new Date(now - 60_000).toISOString();

test('shows the remote five-hour usage in the status bar', () => {
  const status = formatStatus(formatPanel({
    fiveHour: { usedPercent: 24, resetsAt: now + 3600_000, observedAt: recent },
    sevenDay: { usedPercent: 13, resetsAt: now + 86400_000, observedAt: recent },
  }, undefined, now));
  assert.equal(status.text, '远程 Claude 24%');
  assert.equal(status.tooltip, '点击查看远程 Claude 用量');
});

test('worker publishes the configured host data from private local cache files, never another host\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccr-plugin-test-'));
  const previousDir = process.env.CC_REMOTE_USAGE_CACHE_DIR;
  const previousHost = process.env.CC_REMOTE_HOST;
  process.env.CC_REMOTE_USAGE_CACHE_DIR = dir;
  process.env.CC_REMOTE_HOST = 'central';
  const observedAt = new Date().toISOString();
  const name = (host) => `account-usage-v1-${createHash('sha256').update(host).digest('hex').slice(0, 24)}.json`;
  const write = (file, host, used) => writeFileSync(join(dir, file), JSON.stringify({ host, observedAt, fiveHour: { usedPercent: used, resetsAt: null, observedAt } }), { mode: 0o600 });
  write(name('central'), 'central', 31);
  write(name('different'), 'different', 88);
  try {
    const published = new Promise((resolve) => activate({ host: { call: async (method, value) => { assert.equal(method, 'statusBar.update'); resolve(value); } } }));
    const value = await published;
    assert.equal(value.text, '远程 Claude 31%');
  } finally {
    deactivate();
    if (previousDir === undefined) delete process.env.CC_REMOTE_USAGE_CACHE_DIR; else process.env.CC_REMOTE_USAGE_CACHE_DIR = previousDir;
    if (previousHost === undefined) delete process.env.CC_REMOTE_HOST; else process.env.CC_REMOTE_HOST = previousHost;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker shows what cc-remote saves as soon as it is saved, not at its next 10-second read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccr-plugin-watch-'));
  const previousDir = process.env.CC_REMOTE_USAGE_CACHE_DIR;
  const previousHost = process.env.CC_REMOTE_HOST;
  process.env.CC_REMOTE_USAGE_CACHE_DIR = dir;
  process.env.CC_REMOTE_HOST = 'central';
  const key = createHash('sha256').update('central').digest('hex').slice(0, 24);
  const write = (used) => {
    const observedAt = new Date().toISOString();
    writeFileSync(join(dir, `account-usage-v1-${key}.json`), JSON.stringify({ host: 'central', observedAt, fiveHour: { usedPercent: used, resetsAt: null, observedAt } }), { mode: 0o600 });
  };
  write(31);
  const seen = [];
  let told;
  try {
    activate({ host: { call: async (_method, value) => { seen.push(value.text); told?.(); } } });
    while (!seen.includes('远程 Claude 31%')) await new Promise((resolve) => { told = resolve; });
    // Past events from the folder's creation, which macOS may still deliver.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const started = Date.now();
    write(57);
    while (!seen.includes('远程 Claude 57%')) await new Promise((resolve) => { told = resolve; });
    assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
  } finally {
    deactivate();
    if (previousDir === undefined) delete process.env.CC_REMOTE_USAGE_CACHE_DIR; else process.env.CC_REMOTE_USAGE_CACHE_DIR = previousDir;
    if (previousHost === undefined) delete process.env.CC_REMOTE_HOST; else process.env.CC_REMOTE_HOST = previousHost;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('marks old quota as stale and waits when there is none', () => {
  const old = new Date(now - 31 * 60_000).toISOString();
  const status = formatStatus(formatPanel({ fiveHour: { usedPercent: 24, resetsAt: now + 60_000, observedAt: old } }, undefined, now));
  assert.match(status.text, /过期/);
  assert.match(formatStatus(formatPanel(undefined, undefined, now)).text, /等待/);
});

test('panel shows 5h, 7d and Fable limits with relative reset times', () => {
  const account = {
    fiveHour: { usedPercent: 24, resetsAt: now + 3 * 3600_000 + 15 * 60_000, observedAt: recent },
    sevenDay: { usedPercent: 13, resetsAt: now + 2 * 86400_000 + 4 * 3600_000, observedAt: recent } };
  const models = { observedAt: recent, models: [
    { name: 'Fable', usedPercent: 42, resetsAt: now + 3 * 86400_000 + 5 * 3600_000, observedAt: recent },
  ] };
  const rows = formatPanel(account, models, now);
  assert.deepEqual(rows.map(({ label, used, remaining }) => ({ label, used, remaining })), [
    { label: '5 小时', used: 24, remaining: '3h 15m' },
    { label: '7 天', used: 13, remaining: '2d 4h' },
    { label: 'Fable', used: 42, remaining: '3d 5h' },
  ]);
  assert.ok(rows.every((row) => row.stale === false));
  // A window without a value isn't listed, rather than listed as having no data.
  assert.deepEqual(formatPanel(account, undefined, now).map((r) => r.label), ['5 小时', '7 天']);
  assert.deepEqual(formatPanel({ sevenDay: account.sevenDay }, models, now).map((r) => r.label), ['7 天', 'Fable']);
  assert.deepEqual(formatPanel(undefined, undefined, now), []);
});

test('a refresh asked for while one runs runs once more after it, never lost', async () => {
  let runs = 0;
  let release;
  const refresh = coalesce(async () => { runs++; if (runs === 1) await new Promise((r) => (release = r)); });
  const first = refresh();
  void refresh();
  void refresh();
  assert.equal(runs, 1);
  release();
  await first;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(runs, 2);
});

test('colours by pace as the remote status line does', () => {
  const HOUR = 3600_000;
  // Half of the five hours gone: the even pace is 50%, red past 50 + 0.6 × 50 = 80%.
  const reset = now + 2.5 * HOUR;
  assert.equal(paceLevel(50, reset, 5 * HOUR, now), 'ok');
  assert.equal(paceLevel(51, reset, 5 * HOUR, now), 'warn');
  assert.equal(paceLevel(80, reset, 5 * HOUR, now), 'warn');
  assert.equal(paceLevel(81, reset, 5 * HOUR, now), 'high');
  // Early in a week, little use already runs ahead of pace.
  assert.equal(paceLevel(10, now + 6.5 * 24 * HOUR, 7 * 24 * HOUR, now), 'warn');
  // No reset ahead: the fixed 50% / 80% scale.
  assert.equal(paceLevel(49, null, 5 * HOUR, now), 'ok');
  assert.equal(paceLevel(50, null, 5 * HOUR, now), 'warn');
  assert.equal(paceLevel(80, now - 1, 5 * HOUR, now), 'high');
});

test('the status bar takes its tone and staleness from the five-hour row alone', () => {
  const old = new Date(now - 31 * 60_000).toISOString();
  const account = { fiveHour: { usedPercent: 90, resetsAt: now + 2.5 * 3600_000, observedAt: recent } };
  const models = { models: [{ name: 'Fable', usedPercent: 5, resetsAt: now + 86400_000, observedAt: old }] };
  const rows = formatPanel(account, models, now);
  assert.equal(rows.find((r) => r.label === 'Fable').stale, true);
  const status = formatStatus(rows);
  assert.equal(status.text, '远程 Claude 90%');
  assert.equal(status.tone, 'danger');
});

test('with only the seven-day window the status bar shows it, labelled', () => {
  const rows = formatPanel({ sevenDay: { usedPercent: 37, resetsAt: now + 3 * 86400_000, observedAt: recent } }, undefined, now);
  assert.equal(formatStatus(rows).text, '远程 Claude 7 天 37%');
});

test('refreshes on its own when there is no data, data is getting old, or a window is stale', () => {
  const fresh = { fiveHour: { usedPercent: 10, resetsAt: now + 3600_000, observedAt: recent } };
  assert.equal(refreshDue(fresh, undefined, formatPanel(fresh, undefined, now), now), false);
  assert.equal(refreshDue(undefined, undefined, formatPanel(undefined, undefined, now), now), true);
  const aging = { fiveHour: { ...fresh.fiveHour, observedAt: new Date(now - 21 * 60_000).toISOString() } };
  assert.equal(refreshDue(aging, undefined, formatPanel(aging, undefined, now), now), true);
  const reset = { fiveHour: { ...fresh.fiveHour, resetsAt: now - 1 } };
  assert.equal(refreshDue(reset, undefined, formatPanel(reset, undefined, now), now), true);
});

const row = (kind, group, usedPercent, more = {}) => ({ kind, group, usedPercent, resetsAt: now + 3 * 86400_000, observedAt: recent, ...more });

test('an account without a five-hour window: its own rows, and the server\'s headline on the status bar', () => {
  const limits = { source: 'server', rows: [
    row('weekly_all', 'weekly', 1, { severity: 'normal' }),
    row('weekly_scoped', 'weekly', 2, { scope: 'Fable', severity: 'normal', active: true }),
  ] };
  const rows = formatLimits(limitRows(limits), now);
  assert.deepEqual(rows.map(({ label, used, remaining, level }) => ({ label, used, remaining, level })), [
    { label: '每周 · 全部模型', used: 1, remaining: '3d 0h', level: 'ok' },
    { label: '每周 · Fable', used: 2, remaining: '3d 0h', level: 'ok' },
  ]);
  assert.ok(!rows.some((r) => /5 小时/.test(r.label)));
  const status = formatLimitStatus(rows);
  assert.equal(status.text, '远程 Claude Fable 2%');
  assert.equal(status.tone, 'neutral');
  // The headline is the server's pick, even beside a row more used and coloured worse.
  const busier = formatLimits([row('weekly_all', 'weekly', 90, { severity: 'warning' }), row('weekly_scoped', 'weekly', 2, { scope: 'Fable', severity: 'normal', active: true })], now);
  assert.equal(busier[0].level, 'high');
  assert.equal(formatLimitStatus(busier).text, '远程 Claude Fable 2%');
});

test('colours follow pace, as the remote status line does, not the server\'s grading; a five-hour headline needs no name', () => {
  const rows = formatLimits([
    row('session', 'session', 12, { resetsAt: now + 4.9 * 3600_000, severity: 'critical', active: true }),
    row('weekly_all', 'weekly', 95, { severity: 'normal' }),
  ], now);
  // 6 minutes into five hours the pace is 2%: 12% is ahead of it, short of red (2 + 0.6 × 98 = 60.8%).
  // Four days into the week the pace is 57.1%: 95% is past red (57.1 + 0.6 × 42.9 = 82.9%).
  assert.deepEqual(rows.map((r) => [r.label, r.level]), [['5 小时会话', 'warn'], ['每周 · 全部模型', 'high']]);
  assert.equal(formatLimitStatus(rows).text, '远程 Claude 12%');
  assert.equal(formatLimitStatus(rows).tone, 'warning');
  // At or under pace stays plain, whatever the server says.
  assert.equal(formatLimits([row('weekly_all', 'weekly', 57, { severity: 'warning' })], now)[0].level, 'ok');
});

test('a row without a pace, its reset unknown or past or its window\'s length unknown, takes the server\'s grading', () => {
  assert.equal(formatLimits([row('weekly_all', 'weekly', 5, { resetsAt: null, severity: 'critical' })], now)[0].level, 'high');
  assert.equal(formatLimits([row('weekly_all', 'weekly', 95, { resetsAt: now - 1, severity: 'normal' })], now)[0].level, 'ok');
  assert.equal(formatLimits([row('monthly_spend', 'monthly', 10, { severity: 'warning' })], now)[0].level, 'warn');
});

test('without a headline, the row most in trouble shows, then the most used; unknown kinds show as they are', () => {
  const rows = formatLimits([
    row('weekly_all', 'weekly', 50, { severity: 'normal' }),
    row('monthly_spend', 'monthly', 40, { scope: 'Claude Code', severity: 'warning' }),
    row('daily_messages', 'daily', 10, { severity: 'normal' }),
  ], now);
  assert.deepEqual(rows.map((r) => r.label), ['每周 · 全部模型', 'monthly · Claude Code', 'daily · daily_messages']);
  assert.equal(formatLimitStatus(rows).text, '远程 Claude Claude Code 40%');
  const calm = formatLimits([row('weekly_all', 'weekly', 30, { severity: 'normal' }), row('weekly_scoped', 'weekly', 55, { scope: 'Opus', severity: 'normal' })], now);
  assert.equal(formatLimitStatus(calm).text, '远程 Claude Opus 55%');
});

test('rows cc-remote made from fixed windows, without grading, colour by pace for their group, else the fixed scale', () => {
  const HOUR = 3600_000;
  const rows = formatLimits([row('session', 'session', 51, { resetsAt: now + 2.5 * HOUR })], now);
  assert.equal(rows[0].level, 'warn');
  // A group with no known length: the fixed 50% / 80% scale.
  assert.equal(formatLimits([row('quarterly', 'quarter', 79)], now)[0].level, 'warn');
});

test('the server listing no limits says so; a cache from an older cc-remote falls back to the fixed windows', () => {
  assert.deepEqual(limitRows({ source: 'server', rows: [] }), []);
  assert.equal(formatLimitStatus(formatLimits([], now)).text, '远程 Claude');
  assert.equal(limitRows(undefined), undefined);
  assert.equal(limitRows({ source: 'windows', rows: [] }), undefined);
  assert.equal(limitRows({ source: 'mystery', rows: [row('weekly_all', 'weekly', 1)] }), undefined);
  // Malformed rows are dropped, not shown.
  assert.deepEqual(limitRows({ source: 'server', rows: [row('', 'weekly', 1), row('weekly_all', 'weekly', 101), row('weekly_all', 'weekly', 5)] }).map((r) => r.usedPercent), [5]);
  assert.equal(rowLabel({ kind: 'weekly_scoped', group: 'weekly' }), '每周 · weekly_scoped');
});

test('plan rows refresh on their own when old or past a reset, and an empty list by when it was saved', () => {
  const fresh = [row('weekly_all', 'weekly', 1)];
  assert.equal(limitsDue({}, fresh, formatLimits(fresh, now), now), false);
  const aging = [row('weekly_all', 'weekly', 1, { observedAt: new Date(now - 21 * 60_000).toISOString() })];
  assert.equal(limitsDue({}, aging, formatLimits(aging, now), now), true);
  const past = [row('weekly_all', 'weekly', 1, { resetsAt: now - 1 })];
  assert.equal(limitsDue({}, past, formatLimits(past, now), now), true);
  assert.equal(limitsDue({ observedAt: recent }, [], [], now), false);
  assert.equal(limitsDue({}, [], [], now), true);
});

test('the worker shows the plan rows cc-remote saved ahead of the older files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccr-plugin-limits-'));
  const previousDir = process.env.CC_REMOTE_USAGE_CACHE_DIR;
  const previousHost = process.env.CC_REMOTE_HOST;
  process.env.CC_REMOTE_USAGE_CACHE_DIR = dir;
  process.env.CC_REMOTE_HOST = 'central';
  const observedAt = new Date().toISOString();
  const key = createHash('sha256').update('central').digest('hex').slice(0, 24);
  writeFileSync(join(dir, `account-usage-v1-${key}.json`), JSON.stringify({ host: 'central', observedAt, sevenDay: { usedPercent: 1, resetsAt: null, observedAt } }), { mode: 0o600 });
  writeFileSync(join(dir, `limits-usage-v1-${key}.json`), JSON.stringify({ host: 'central', observedAt, source: 'server', rows: [
    { kind: 'weekly_all', group: 'weekly', usedPercent: 1, resetsAt: null, observedAt, severity: 'normal' },
    { kind: 'weekly_scoped', group: 'weekly', scope: 'Fable', usedPercent: 2, resetsAt: null, observedAt, severity: 'normal', active: true },
  ] }), { mode: 0o600 });
  try {
    const published = new Promise((resolve) => activate({ host: { call: async (_method, value) => resolve(value) } }));
    assert.equal((await published).text, '远程 Claude Fable 2%');
  } finally {
    deactivate();
    if (previousDir === undefined) delete process.env.CC_REMOTE_USAGE_CACHE_DIR; else process.env.CC_REMOTE_USAGE_CACHE_DIR = previousDir;
    if (previousHost === undefined) delete process.env.CC_REMOTE_HOST; else process.env.CC_REMOTE_HOST = previousHost;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offers a newer cc-remote build only while it is about the installed one', async () => {
  const { readUpdate } = await import('./worker.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ccr-plugin-update-'));
  const home = mkdtempSync(join(tmpdir(), 'ccr-plugin-home-'));
  try {
    assert.equal(readUpdate(dir, home), null);
    writeFileSync(join(dir, 'update-status.json'), JSON.stringify({ current: '0.1.0-aaaaaaa', latest: '0.1.0-bbbbbbb', source: '/src', checkedAt: 1 }), { mode: 0o600 });
    assert.deepEqual(readUpdate(dir, home), { current: '0.1.0-aaaaaaa', latest: '0.1.0-bbbbbbb' });
    const rows = formatPanel(undefined, undefined, now);
    assert.equal(formatStatus(rows, readUpdate(dir, home)).icon, 'download');
    assert.match(formatStatus(rows, readUpdate(dir, home)).tooltip, /可更新/);
    assert.equal(formatStatus(rows, null).icon, 'gauge');
    // Switched since: install.json names another current version, so the saved status is stale.
    const share = join(home, '.local', 'share', 'cc-remote');
    mkdirSync(share, { recursive: true });
    writeFileSync(join(share, 'install.json'), JSON.stringify({ current: '0.1.0-bbbbbbb' }), { mode: 0o600 });
    assert.equal(readUpdate(dir, home), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('offers the remote claude update while its channel has a newer release, on the item as cc-remote\'s is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccr-plugin-claude-'));
  try {
    const key = (host) => createHash('sha256').update(host).digest('hex').slice(0, 24);
    const save = (host, status) => writeFileSync(join(dir, `host-claude-v1-${key(host)}.json`), JSON.stringify(status), { mode: 0o600 });
    assert.equal(readHostClaude(dir, 'central'), null);
    save('central', { host: 'central', current: '2.1.337', channel: 'latest', latest: '2.1.346', checkedAt: 1 });
    // Another host's file under this host's name is not this host's.
    save('other', { host: 'central', current: '2.1.1', channel: 'latest', latest: '2.1.346', checkedAt: 1 });
    assert.equal(readHostClaude(dir, 'other'), null);
    const status = readHostClaude(dir, 'central');
    const info = hostClaudeInfo(status);
    assert.deepEqual(info, { current: '2.1.337', latest: '2.1.346', channel: 'latest', available: true, state: 'idle', message: null });
    const rows = formatLimits([], now);
    assert.deepEqual([formatLimitStatus(rows, null, info).icon, formatLimitStatus(rows, null, info).tooltip], ['download', '点击查看远程 Claude 用量 · 远端 Claude 可更新']);
    assert.equal(formatLimitStatus(rows, { current: 'a', latest: 'b' }, info).tooltip, '点击查看远程 Claude 用量 · cc-remote 和 远端 Claude 可更新');
    assert.equal(formatStatus(formatPanel(undefined, undefined, now), null, info).icon, 'download');
    // Up to date: nothing to offer, unless the button has something to say.
    const current = { ...status, current: '2.1.346' };
    assert.equal(hostClaudeInfo(current), null);
    assert.equal(formatLimitStatus(rows, null, hostClaudeInfo(current)).icon, 'gauge');
    assert.deepEqual(hostClaudeInfo(current, { state: 'done', message: 'central 上的 claude：2.1.337 → 2.1.346' }),
      { current: '2.1.346', latest: '2.1.346', channel: 'latest', available: false, state: 'done', message: 'central 上的 claude：2.1.337 → 2.1.346' });
    // The channel couldn't be read: nothing to compare with.
    assert.equal(hostClaudeInfo({ host: 'central', current: '2.1.337', channel: 'latest', checkedAt: 1 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an update button\'s result is shown for a while, then the banner shows what is true now', () => {
  const t = 1_000_000;
  const idle = { state: 'idle', message: null };
  assert.equal(settled(idle, t), idle);
  // A run in progress is never dropped, however long it takes.
  const running = { state: 'running', message: null };
  assert.equal(settled(running, t + 60 * 60_000), running);
  for (const state of ['done', 'failed', 'stopped', 'partial']) {
    const result = { state, message: 'said', at: t };
    assert.equal(settled(result, t + RESULT_SHOWN), result, state);
    assert.deepEqual(settled(result, t + RESULT_SHOWN + 1), idle, state);
  }
  // Up to date after the button's update: once its result has been shown, no banner is left.
  const current = { host: 'central', current: '2.1.346', channel: 'latest', latest: '2.1.346', checkedAt: 1 };
  assert.equal(hostClaudeInfo(current, settled({ state: 'done', message: 'said', at: t }, t + RESULT_SHOWN + 1)), null);
});

test('versions compare as cc-remote compares them', () => {
  assert.equal(olderVersion('2.1.337', '2.1.346'), true);
  assert.equal(olderVersion('2.1.346', '2.1.337'), false);
  assert.equal(olderVersion('2.1.99', '2.1.100'), true);
  assert.equal(olderVersion('2.1.346', '2.1.346'), false);
  assert.equal(olderVersion('2.2.0', '2.1.999'), false);
});

test('the worker puts the remote claude\'s newer release on the status bar and in the popover\'s state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccr-plugin-claude-worker-'));
  const previousDir = process.env.CC_REMOTE_USAGE_CACHE_DIR;
  const previousHost = process.env.CC_REMOTE_HOST;
  process.env.CC_REMOTE_USAGE_CACHE_DIR = dir;
  process.env.CC_REMOTE_HOST = 'central';
  const observedAt = new Date().toISOString();
  const key = createHash('sha256').update('central').digest('hex').slice(0, 24);
  writeFileSync(join(dir, `limits-usage-v1-${key}.json`), JSON.stringify({ host: 'central', observedAt, source: 'server', rows: [
    { kind: 'weekly_all', group: 'weekly', usedPercent: 1, resetsAt: null, observedAt, severity: 'normal', active: true },
  ] }), { mode: 0o600 });
  writeFileSync(join(dir, `host-claude-v1-${key}.json`), JSON.stringify({ host: 'central', current: '2.1.337', channel: 'latest', latest: '2.1.346', checkedAt: Date.now() }), { mode: 0o600 });
  try {
    const published = new Promise((resolve) => activate({ host: { call: async (_method, value) => resolve(value) } }));
    const status = await published;
    assert.equal(status.icon, 'download');
    assert.equal(status.tooltip, '点击查看远程 Claude 用量 · 远端 Claude 可更新');
  } finally {
    deactivate();
    if (previousDir === undefined) delete process.env.CC_REMOTE_USAGE_CACHE_DIR; else process.env.CC_REMOTE_USAGE_CACHE_DIR = previousDir;
    if (previousHost === undefined) delete process.env.CC_REMOTE_HOST; else process.env.CC_REMOTE_HOST = previousHost;
    rmSync(dir, { recursive: true, force: true });
  }
});
