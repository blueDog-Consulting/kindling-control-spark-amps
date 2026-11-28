// The error-report Worker's D1 counting and GitHub issue creation, against a real
// SQLite database (node:sqlite) standing in for D1, and a fake GitHub API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { track, issueBody, handle, ISSUE_LABEL, trackLog, logIssueBody, LOG_LABEL, daysBetween } from '../telemetry/worker.js';

let sqlite = null;
try {
  process.removeAllListeners('warning'); // node:sqlite is experimental; keep test output clean
  sqlite = await import('node:sqlite');
} catch {}

/** Minimal D1 API (prepare/bind/first/run) over node:sqlite. */
function fakeD1() {
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../telemetry/schema.sql', import.meta.url), 'utf8'));
  return {
    db,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind: (...a) => ((args = a), stmt),
        first: async () => db.prepare(sql).get(...args) ?? null,
        run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
      };
      return stmt;
    },
  };
}

const report = (over = {}) => ({ app: 'android', version: '0.3.0', kind: 'caught', name: 'Error', message: 'timeout waiting for 03 01', where: 'connect', stack: 'at f (/spark/client.js:190:20)', first: true, ...over });
const quiet = { log() {}, warn() {}, error() {} };

/**
 * Fake GitHub API. `calls` holds issue creations, `labelCalls` the follow-up label requests.
 * By default it drops `labels` on creation, as GitHub does for tokens without push access.
 */
function fakeGitHub({ keepLabels = false, labelStatus = 200 } = {}) {
  const calls = [];
  const labelCalls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (/\/issues\/\d+\/labels$/.test(url)) {
      labelCalls.push({ url, init, body });
      return new Response(JSON.stringify(body.labels.map((name) => ({ name }))), { status: labelStatus });
    }
    calls.push({ url, init, body });
    const labels = keepLabels ? body.labels.map((name) => ({ name })) : [];
    return new Response(JSON.stringify({ number: 41 + calls.length, labels }), { status: 201 });
  };
  return { calls, labelCalls, restore: () => (globalThis.fetch = original) };
}

test('counts installs (first = true only) and opens one issue at the threshold', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const gh = fakeGitHub();
  try {
    const env = { DB, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r', ISSUE_THRESHOLD: '2' };
    let r = await track(env, 'abc', report(), quiet, '2026-11-01');
    assert.equal(r.row.installs, 1);
    assert.equal(r.issue, null);
    r = await track(env, 'abc', report({ first: false }), quiet, '2026-11-01'); // same install again
    assert.equal(r.row.installs, 1);
    assert.equal(r.row.reports, 2);
    assert.equal(gh.calls.length, 0);
    r = await track(env, 'abc', report({ app: 'desktop', os: 'windows', version: '0.3.1' }), quiet, '2026-11-02');
    assert.equal(r.row.installs, 2);
    assert.equal(r.issue.number, 42);
    assert.equal(gh.calls.length, 1);
    const { url, init, body } = gh.calls[0];
    assert.equal(url, 'https://api.github.com/repos/o/r/issues');
    assert.equal(init.headers.Authorization, 'Bearer t');
    assert.deepEqual(body.labels, [ISSUE_LABEL]);
    assert.match(body.title, /^\[error\] Error: timeout waiting for 03 01/);
    assert.match(body.body, /android,desktop\/windows/);
    assert.match(body.body, /first seen 0\.3\.0, latest 0\.3\.1/);
    // GitHub dropped the label on creation, so the Worker adds it in a second call
    assert.equal(gh.labelCalls.length, 1);
    assert.equal(gh.labelCalls[0].url, 'https://api.github.com/repos/o/r/issues/42/labels');
    assert.equal(gh.labelCalls[0].init.headers.Authorization, 'Bearer t');
    assert.deepEqual(gh.labelCalls[0].body, { labels: [ISSUE_LABEL] });
    // more reports don't open more issues
    await track(env, 'abc', report(), quiet, '2026-11-02');
    assert.equal(gh.calls.length, 1);
    const row = DB.db.prepare('SELECT issue_number, issue_state, installs FROM errors WHERE fingerprint = ?').get('abc');
    assert.deepEqual({ ...row }, { issue_number: 42, issue_state: 'open', installs: 3 });
  } finally {
    gh.restore();
  }
});

test('no token or repo: counts only; daily cap; GitHub failure releases the claim', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const gh = fakeGitHub();
  try {
    await track({ DB }, 'x', report(), quiet, '2026-11-01');
    assert.equal((await track({ DB }, 'x', report(), quiet, '2026-11-01')).row.installs, 2);
    assert.equal(gh.calls.length, 0);

    const env = { DB, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r', ISSUE_THRESHOLD: '1', MAX_ISSUES_PER_DAY: '2' };
    for (const fp of ['a', 'b', 'c']) await track(env, fp, report({ message: fp }), quiet, '2026-11-01');
    assert.equal(gh.calls.length, 2, 'capped at 2 issues a day');
    await track(env, 'c', report({ message: 'c', first: false }), quiet, '2026-11-02');
    assert.equal(gh.calls.length, 3, 'opened the next day');

    globalThis.fetch = async () => new Response('nope', { status: 500 });
    await assert.rejects(track(env, 'd', report({ message: 'd' }), quiet, '2026-11-03'), /500/);
    const row = DB.db.prepare('SELECT issue_state, issue_created FROM errors WHERE fingerprint = ?').get('d');
    assert.deepEqual({ ...row }, { issue_state: null, issue_created: null });
  } finally {
    gh.restore();
  }
});

test('no second label call when GitHub kept the label', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const gh = fakeGitHub({ keepLabels: true });
  try {
    const env = { DB, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r', ISSUE_THRESHOLD: '1' };
    const r = await track(env, 'k', report(), quiet, '2026-11-01');
    assert.equal(r.issue.number, 42);
    assert.equal(gh.labelCalls.length, 0);
  } finally {
    gh.restore();
  }
});

test('a labelling failure keeps the issue claimed (no duplicate) and is logged', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const gh = fakeGitHub({ labelStatus: 403 });
  const warnings = [];
  const log = { ...quiet, warn: (w) => warnings.push(w) };
  try {
    const env = { DB, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r', ISSUE_THRESHOLD: '1' };
    const r = await track(env, 'l', report(), log, '2026-11-01');
    assert.equal(r.issue.number, 42);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].event, 'issue_label_failed');
    assert.match(warnings[0].error, /403/);
    const row = DB.db.prepare('SELECT issue_number, issue_state FROM errors WHERE fingerprint = ?').get('l');
    assert.deepEqual({ ...row }, { issue_number: 42, issue_state: 'open' });
    await track(env, 'l', report(), log, '2026-11-01');
    assert.equal(gh.calls.length, 1, 'no duplicate issue');
  } finally {
    gh.restore();
  }
});

test('handle() tracks in the background when DB is bound', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const waits = [];
  const req = new Request('https://e.test/v1/report', { method: 'POST', body: JSON.stringify({ v: 1, ...report() }) });
  const res = await handle(req, { DB }, { waitUntil: (p) => waits.push(p) }, quiet);
  assert.equal(res.status, 204);
  await Promise.all(waits);
  assert.equal(DB.db.prepare('SELECT count(*) AS n FROM errors').get().n, 1);
});

test('issue body has the machine-readable report block and nothing else from the request', () => {
  const body = issueBody('abc', report(), { installs: 2, reports: 3, apps: 'android', first_version: '0.3.0', last_version: '0.3.0' });
  const json = JSON.parse(/<!-- error-report -->\n```json\n([\s\S]+?)\n```/.exec(body)[1]);
  assert.deepEqual(Object.keys(json), ['fingerprint', 'name', 'message', 'where', 'stack']);
});

const logReport = (over = {}) => ({ app: 'desktop', os: 'macos', version: '0.3.0', kind: 'log', lines: 12, log: '0.1s raw 01 fe 00 00', note: 'secret note', issue: 16, ...over });

test('console logs open one console-log issue each, linking back to the log, capped per day', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const gh = fakeGitHub();
  try {
    const env = { DB, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r', MAX_LOG_ISSUES_PER_DAY: '2', LOG_LINK: 'https://dash.example/logs?q={id}' };
    const r = await trackLog(env, 'id-1', logReport(), quiet, '2026-11-04');
    assert.equal(r.issue.number, 42);
    const { body } = gh.calls[0];
    assert.equal(body.title, '[console log] desktop/macos 0.3.0 (for #16)');
    assert.deepEqual(body.labels, [LOG_LABEL]);
    assert.match(body.body, /\(https:\/\/dash\.example\/logs\?q=id-1\)/);
    assert.match(body.body, /log_id = id-1/);
    assert.match(body.body, /Related issue \| #16/);
    assert.ok(!body.body.includes('secret note'), 'the note stays in Cloudflare');
    assert.ok(!body.body.includes('01 fe'), 'the log stays in Cloudflare');
    assert.ok(!body.body.includes('<!-- error-report -->'), 'not picked up by the auto-fix agent');
    assert.deepEqual(gh.labelCalls[0].body.labels, [LOG_LABEL]);
    await trackLog(env, 'id-2', logReport({ issue: undefined }), quiet, '2026-11-04');
    assert.equal(gh.calls[1].body.title, '[console log] desktop/macos 0.3.0');
    const r3 = await trackLog(env, 'id-3', logReport(), quiet, '2026-11-04');
    assert.equal(r3.issue, null, 'capped');
    assert.equal(gh.calls.length, 2);
    assert.equal(DB.db.prepare('SELECT count(*) AS n FROM logs').get().n, 3, 'still recorded');
    await trackLog(env, 'id-4', logReport(), quiet, '2026-11-05');
    assert.equal(gh.calls.length, 3, 'a new day');
    const row = DB.db.prepare('SELECT issue_number FROM logs WHERE log_id = ?').get('id-1');
    assert.equal(row.issue_number, 42);
  } finally {
    gh.restore();
  }
});

test('console-log issue without LOG_LINK says where to find the log', () => {
  const body = logIssueBody('abc', logReport({ note: undefined, issue: undefined }));
  assert.match(body, /Observability, filter `log_id = abc`/);
  assert.match(body, /Note from the user \| no/);
  assert.ok(!/Related issue/.test(body));
});

test('ISSUE_MIN_DAYS: a burst on one day does not open an issue; a report on a later day does', { skip: !sqlite && 'needs node:sqlite' }, async () => {
  const DB = fakeD1();
  const gh = fakeGitHub();
  try {
    const env = { DB, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r', ISSUE_THRESHOLD: '2', ISSUE_MIN_DAYS: '2' };
    for (let i = 0; i < 5; i++) await track(env, 'burst', report(), quiet, '2026-11-10');
    assert.equal(gh.calls.length, 0);
    const r = await track(env, 'burst', report({ first: false }), quiet, '2026-11-11');
    assert.equal(r.issue.number, 42);
  } finally {
    gh.restore();
  }
});

test('daysBetween counts calendar days', () => {
  assert.equal(daysBetween('2026-11-10', '2026-11-10'), 0);
  assert.equal(daysBetween('2026-11-10', '2026-11-12'), 2);
  assert.equal(daysBetween('bad', '2026-11-12'), 0);
});

test('rate limits answer 429 and record nothing; keys never come from the request', async () => {
  const keys = [];
  const limiter = (ok) => ({ limit: async ({ key }) => (keys.push(key), { success: ok }) });
  const logged = [];
  const log = { error: (x) => logged.push(x), log: (x) => logged.push(x), warn() {} };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const body = JSON.stringify({ v: 1, ...report() });
  const req = () => new Request('https://e.test/v1/report', { method: 'POST', body, headers: { 'CF-Connecting-IP': '9.9.9.9' } });
  let res = await handle(req(), { DB: {}, GLOBAL_LIMIT: limiter(true), REPORT_LIMIT: limiter(false) }, ctx, log);
  assert.equal(res.status, 429);
  assert.equal(logged.length, 0);
  assert.equal(waits.length, 0);
  assert.equal(keys[0], 'report');
  assert.match(keys[1], /^[0-9a-f]{12}$/); // the fingerprint
  assert.ok(!keys.includes('9.9.9.9'));
  const logReq = new Request('https://e.test/v1/log', { method: 'POST', body: JSON.stringify(logReport()) });
  res = await handle(logReq, { GLOBAL_LIMIT: limiter(true), LOG_LIMIT: limiter(false) }, ctx, log);
  assert.equal(res.status, 429);
  assert.equal(logged.length, 0);
  // a limiter that throws lets the report through
  res = await handle(req(), { GLOBAL_LIMIT: { limit: async () => Promise.reject(new Error('down')) } }, ctx, log);
  assert.equal(res.status, 204);
});
