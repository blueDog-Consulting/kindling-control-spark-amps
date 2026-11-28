// Cloudflare Worker that receives anonymous error reports from the apps
// (src/app/telemetry.js) and writes them to Workers Logs, where they can be
// queried in the dashboard (Workers & Pages -> kindling-errors -> Observability).
//
// With a D1 database bound as DB, it also counts each distinct error (by
// fingerprint) and, once ISSUE_THRESHOLD installs have hit it, opens a GitHub
// issue labelled `error-report` (needs the GITHUB_TOKEN secret). That label
// starts the auto-fix workflow (.github/workflows/autofix.yml).
//
// Privacy: only the validated, re-scrubbed report is logged or stored. The
// request's IP, headers, user agent and `request.cf` (location, ASN) are never
// read, and wrangler.jsonc turns off invocation logs and traces for this Worker,
// because Cloudflare would otherwise record user agent, location and request
// metadata automatically. "Installs" are counted without ids: each app sends
// first = true only the first time it reports a given error. See docs/TELEMETRY.md.
//
// POST /v1/log takes a Console log the user chose to send (Settings → Send Console
// log…). It is logged in full to Workers Logs with a random log_id and, with DB and
// GITHUB_TOKEN, opened as a GitHub issue labelled `console-log` that links back to that
// log entry. The issue never contains the log itself, because issues are public.
//
// Abuse: the endpoints are public and `first` is whatever the client says, so the Worker
// rate-limits with Cloudflare's Rate Limiting bindings (REPORT_LIMIT keyed by fingerprint,
// GLOBAL_LIMIT for everything, LOG_LIMIT for Console logs; never keyed by IP or anything
// about the sender), and only opens an error issue once the error has been reported on
// ISSUE_MIN_DAYS different days, so a burst of forged reports can't open one by itself.

import { sanitizeReport, sanitizeLog, fingerprint } from '../src/app/telemetry.js';

const MAX_BODY = 8 * 1024;
const MAX_LOG_BODY = 64 * 1024;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
export const ISSUE_LABEL = 'error-report';
export const LOG_LABEL = 'console-log';

export async function handle(request, env = {}, ctx = { waitUntil: () => {} }, log = console) {
  const { pathname } = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (pathname !== '/v1/report' && pathname !== '/v1/log') return new Response('not found', { status: 404, headers: CORS });
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405, headers: { ...CORS, Allow: 'POST' } });
  if (pathname === '/v1/log') return handleLog(request, env, ctx, log);

  const body = await readLimited(request, MAX_BODY);
  if (body == null) return new Response('too large', { status: 413, headers: CORS });
  let input;
  try {
    input = JSON.parse(body);
  } catch {
    return new Response('bad json', { status: 400, headers: CORS });
  }
  const report = sanitizeReport(input);
  if (!report) return new Response('bad report', { status: 400, headers: CORS });

  const fp = await fingerprint(report);
  if (!(await allowed(env.GLOBAL_LIMIT, 'report')) || !(await allowed(env.REPORT_LIMIT, fp))) {
    log.warn({ event: 'rate_limited', fingerprint: fp });
    return new Response('too many reports', { status: 429, headers: { ...CORS, 'Retry-After': '60' } });
  }
  // One structured log line per report; Workers Logs indexes each field.
  log.error({ event: 'client_error', fingerprint: fp, ...report });
  if (env.DB) ctx.waitUntil(track(env, fp, report, log).catch((err) => log.warn({ event: 'track_failed', fingerprint: fp, error: String(err?.message ?? err) })));
  return new Response(null, { status: 204, headers: CORS });
}

async function handleLog(request, env, ctx, log) {
  const body = await readLimited(request, MAX_LOG_BODY);
  if (body == null) return new Response('too large', { status: 413, headers: CORS });
  let input;
  try {
    input = JSON.parse(body);
  } catch {
    return new Response('bad json', { status: 400, headers: CORS });
  }
  const report = sanitizeLog(input);
  if (!report) return new Response('bad log', { status: 400, headers: CORS });
  if (!(await allowed(env.GLOBAL_LIMIT, 'log')) || !(await allowed(env.LOG_LIMIT, 'log'))) {
    log.warn({ event: 'rate_limited', kind: 'log' });
    return new Response('too many logs', { status: 429, headers: { ...CORS, 'Retry-After': '60' } });
  }
  const logId = globalThis.crypto.randomUUID();
  // The whole (re-scrubbed) log, in one line: filter event = console_log, log_id = <id>.
  log.log({ event: 'console_log', log_id: logId, ...report });
  if (env.DB) ctx.waitUntil(trackLog(env, logId, report, log).catch((err) => log.warn({ event: 'log_issue_failed', log_id: logId, error: String(err?.message ?? err).slice(0, 200) })));
  return new Response(null, { status: 204, headers: CORS });
}

/** Record a Console log in D1 and open its GitHub issue (capped per day: the endpoint is public). */
export async function trackLog(env, logId, report, log = console, today = new Date().toISOString().slice(0, 10)) {
  await env.DB.prepare('INSERT INTO logs (log_id, created, app, version, lines) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(logId, today, report.os ? `${report.app}/${report.os}` : report.app, report.version, report.lines)
    .run();
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return { issue: null };
  const { n } = await env.DB.prepare('SELECT count(*) AS n FROM logs WHERE created = ?1 AND issue_number IS NOT NULL').bind(today).first();
  if (n >= Number(env.MAX_LOG_ISSUES_PER_DAY ?? 5)) {
    log.warn({ event: 'log_issue_capped', log_id: logId });
    return { issue: null };
  }
  const title = `[console log] ${report.os ? `${report.app}/${report.os}` : report.app} ${report.version}${report.issue ? ` (for #${report.issue})` : ''}`;
  const res = await github(env, '/issues', { title, body: logIssueBody(logId, report, env), labels: [LOG_LABEL] });
  if (!res.ok) throw new Error(`GitHub issue creation failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const issue = await res.json();
  await env.DB.prepare('UPDATE logs SET issue_number = ?2 WHERE log_id = ?1').bind(logId, issue.number).run();
  log.log({ event: 'log_issue_created', log_id: logId, issue: issue.number });
  try {
    await ensureLabel(env, issue, LOG_LABEL);
  } catch (err) {
    log.warn({ event: 'issue_label_failed', log_id: logId, issue: issue.number, error: String(err.message).slice(0, 200) });
  }
  return { issue };
}

/**
 * The public issue for a Console log: what it came from and a link back to the log entry
 * in Workers Logs. Not the log or the user's note: those stay in Cloudflare.
 * LOG_LINK (optional var) is the dashboard URL of the Worker's logs; `{id}` in it becomes the log id.
 */
export function logIssueBody(logId, report, env = {}) {
  const link = env.LOG_LINK ? String(env.LOG_LINK).replaceAll('{id}', encodeURIComponent(logId)) : '';
  return [
    'A user sent their Console log from Settings → Send Console log… (see `docs/TELEMETRY.md`).',
    '',
    '| | |',
    '|---|---|',
    `| App | ${report.os ? `${report.app}/${report.os}` : report.app} |`,
    `| Version | ${report.version} |`,
    `| Lines | ${report.lines} |`,
    `| Note from the user | ${report.note ? 'yes (in the log entry)' : 'no'} |`,
    ...(report.issue ? [`| Related issue | #${report.issue} |`] : []),
    `| Log id | \`${logId}\` |`,
    '',
    link
      ? `**[Open the log entry in Cloudflare](${link})**, then filter \`log_id = ${logId}\`.`
      : `Open the log entry in Cloudflare: Workers & Pages → kindling-errors → Observability, filter \`log_id = ${logId}\`.`,
    '',
    'The log stays in Cloudflare because issues are public. If it shows a bug, open or update a bug issue with the lines that matter (check them for anything personal first), or link this from the matching `error-report` issue.',
  ].join('\n');
}

/** Count the report in D1 and open a GitHub issue when enough installs have hit it. */
export async function track(env, fp, report, log = console, today = new Date().toISOString().slice(0, 10)) {
  const app = report.os ? `${report.app}/${report.os}` : report.app;
  const row = await env.DB.prepare(
    `INSERT INTO errors (fingerprint, installs, reports, first_seen, last_seen, first_version, last_version, apps, name, message, stack, "where")
     VALUES (?1, ?2, 1, ?3, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(fingerprint) DO UPDATE SET
       installs = installs + excluded.installs,
       reports = reports + 1,
       last_seen = excluded.last_seen,
       last_version = excluded.last_version,
       apps = CASE WHEN instr(',' || apps || ',', ',' || excluded.apps || ',') > 0 THEN apps ELSE apps || ',' || excluded.apps END
     RETURNING installs, reports, apps, first_seen, first_version, last_version, issue_number, issue_state`,
  )
    .bind(fp, report.first ? 1 : 0, today, report.version, app, report.name, report.message, report.stack ?? null, report.where ?? null)
    .first();

  const threshold = Number(env.ISSUE_THRESHOLD ?? 2);
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || !(threshold > 0)) return { row, issue: null };
  if (row.installs < threshold || row.issue_state) return { row, issue: null };
  // Seen on enough different days? (1 = no wait.) Forged reports would have to keep coming.
  const minDays = Number(env.ISSUE_MIN_DAYS ?? 1);
  if (daysBetween(row.first_seen, today) + 1 < minDays) return { row, issue: null };

  // Cap new issues per day, so a flood of (possibly forged) reports can't flood the tracker.
  const { n } = await env.DB.prepare('SELECT count(*) AS n FROM errors WHERE issue_created = ?1').bind(today).first();
  if (n >= Number(env.MAX_ISSUES_PER_DAY ?? 5)) return { row, issue: null };

  // Claim the row so concurrent reports don't open the same issue twice.
  const claim = await env.DB.prepare(
    "UPDATE errors SET issue_state = 'creating', issue_created = ?2 WHERE fingerprint = ?1 AND issue_state IS NULL",
  )
    .bind(fp, today)
    .run();
  if (claim.meta?.changes !== 1) return { row, issue: null };

  let issue;
  try {
    issue = await createIssue(env, fp, report, row);
    await env.DB.prepare("UPDATE errors SET issue_number = ?2, issue_state = 'open' WHERE fingerprint = ?1").bind(fp, issue.number).run();
    log.log({ event: 'issue_created', fingerprint: fp, issue: issue.number });
  } catch (err) {
    await env.DB.prepare('UPDATE errors SET issue_state = NULL, issue_created = NULL WHERE fingerprint = ?1').bind(fp).run();
    throw err;
  }
  // The issue exists now, so a labelling failure must not release the claim (that would open a duplicate).
  try {
    await ensureLabel(env, issue);
  } catch (err) {
    log.warn({ event: 'issue_label_failed', fingerprint: fp, issue: issue.number, error: String(err.message).slice(0, 200) });
  }
  return { row, issue };
}

/** The issue: only the sanitised report and counts. The JSON block is what the auto-fix workflow reads. */
export function issueBody(fp, report, row) {
  const data = { fingerprint: fp, name: report.name, message: report.message, where: report.where ?? null, stack: report.stack ?? null };
  return [
    'Automatically opened from anonymous error reports (see `docs/TELEMETRY.md`).',
    '',
    '| | |',
    '|---|---|',
    `| Installs affected | ${row.installs} (${row.reports} reports) |`,
    `| Apps | ${row.apps} |`,
    `| Versions | first seen ${row.first_version}, latest ${row.last_version} |`,
    `| Where | \`${report.where ?? 'uncaught'}\` |`,
    `| Fingerprint | \`${fp}\` |`,
    '',
    'Look it up in Cloudflare: Workers & Pages → kindling-errors → Observability, filter `fingerprint = ' + fp + '`.',
    '',
    '<!-- error-report -->',
    '```json',
    JSON.stringify(data, null, 2),
    '```',
  ].join('\n');
}

function github(env, path, payload) {
  return fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'kindling-errors-worker',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
}

async function createIssue(env, fp, report, row) {
  const title = `[error] ${report.name}: ${report.message}`.slice(0, 120);
  const res = await github(env, '/issues', { title, body: issueBody(fp, report, row), labels: [ISSUE_LABEL] });
  if (!res.ok) throw new Error(`GitHub issue creation failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/**
 * GitHub silently drops `labels` on a new issue unless the token has push access, and the
 * recommended token only has Issues: read and write. Adding the label in a second call needs
 * only that permission, and it is what starts the auto-fix workflow.
 */
async function ensureLabel(env, issue, label = ISSUE_LABEL) {
  const names = (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
  if (names.includes(label)) return;
  const res = await github(env, `/issues/${issue.number}/labels`, { labels: [label] });
  if (!res.ok) throw new Error(`GitHub labelling failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
}

/** Days from one YYYY-MM-DD date to another (0 for the same day). */
export function daysBetween(from, to) {
  const d = Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
  return Number.isFinite(d) ? d : 0;
}

/**
 * One Rate Limiting binding check. Without the binding (local tests, a fork that didn't add it)
 * everything is allowed; if the check itself fails, the report is let through rather than lost.
 */
export async function allowed(limiter, key) {
  if (!limiter?.limit) return true;
  try {
    return (await limiter.limit({ key })).success !== false;
  } catch {
    return true;
  }
}

async function readLimited(request, max) {
  const declared = Number(request.headers.get('content-length'));
  if (declared > max) return null;
  const buf = await request.arrayBuffer();
  if (buf.byteLength > max) return null;
  return new TextDecoder().decode(buf);
}

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
};
