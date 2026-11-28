# Anonymous error reports

If the user agrees, released apps send a small, anonymous report when something goes wrong, so we can see which errors happen in which build. Reports go to a Cloudflare Worker (`telemetry/`) and land in **Workers Logs**. When the same error comes from 2 or more installs, the Worker opens a GitHub issue, and an auto-fix agent (Workers AI) can propose a draft PR. Nothing that identifies a person, a device or an amp is sent or stored.

```
app ──POST /v1/report──▶ kindling-errors Worker ──▶ Workers Logs (every report)
                                │
                                └─▶ D1: count installs per error ──(≥ 2)──▶ GitHub issue [error-report]
                                                                                   │
                         .github/workflows/autofix.yml ◀──────── label ────────────┘
                         Workers AI model → patch → npm test → draft PR (or a comment with its analysis)

app ──POST /v1/log───▶ kindling-errors Worker ──▶ Workers Logs (the whole log, event = console_log, log_id)
   (user pressed Send)          │
                                └─▶ D1 logs row ──(≤ MAX_LOG_ISSUES_PER_DAY)──▶ GitHub issue [console-log] → link to the log entry
```

Users can also send their **Console log** on purpose, from Settings (see [Console logs](#console-logs) below).

## Consent: opt-in

- **First run:** released apps ask **"Help improve KindlingControl?"** (`#consent-dialog`), showing what is and isn't sent. *Send error reports* stores `on`, *No thanks* stores `off` (localStorage key `kindling-control.error-reports`). Closing it without choosing asks again next launch.
- **Nothing is sent before the user answers.** Up to 5 errors from before the answer are held in memory and sent only if they say yes.
- **Later:** the gear button in the top bar opens **Settings** (`#settings-dialog`): the *Send anonymous error reports* switch with the same explanation, and **About** (version, which app, licence, links). The switch is hidden where reports can't be sent (dev builds, the simulated amp, forks with no endpoint).
- The user guide explains it in **Settings and About** (`#settings`) and **Privacy and error reports** (`#privacy`).

## What a report contains

```json
{
  "v": 1,
  "app": "desktop",            // desktop | android | ios | web
  "os": "windows",             // desktop only: windows | macos | linux
  "version": "0.3.0",          // from the release tag (src/version.js)
  "kind": "caught",            // error (uncaught) | unhandledrejection | caught
  "where": "connect",          // which action failed, e.g. connect, save-preset, reorder
  "name": "NetworkError",
  "message": "GATT operation failed for unknown reason",
  "stack": "at WebBluetoothTransport.write (/spark/transport-ble.js:88:13)\n…",
  "first": true                // first time this install reports this error
}
```

The Worker adds a `fingerprint` (a short hash of name + message with numbers normalised + first stack frame) so the same error groups together.

### Counting installs without an install id

To open an issue only when an error affects **several installs**, the Worker needs to count installs, but we don't want any id. So each app remembers, **on the device only** (`kindling-control.error-reports.seen`, up to 200 fingerprints), which errors it has already reported, and sends `first: true` only the first time. The Worker's count of `first: true` reports for a fingerprint is the number of installs that hit it. Nothing links two reports to the same install. (Clearing the app's data makes it count as a new install; that only means a slightly early issue.)

## What is never sent or kept

- No user, device, install or session ids. No cookies, no timestamps from the device.
- No amp serial number, amp or Bluetooth device names, Bluetooth ids, preset names or descriptions.
- `scrub()` in `src/app/telemetry.js` removes, from both message and stack: URLs (cut to their path), home-directory user names, e-mail addresses, anything in quotes, UUIDs, MAC addresses, base64/serial-like tokens, hex dumps and long numbers. Messages are capped at 300 characters and stacks at 15 frames / 1500 characters.
- The Worker never reads the client IP, headers, user agent or `request.cf` (location, ASN). It re-validates every field against an allow-list and scrubs the text again (`sanitizeReport()`), so a modified client can't push extra data into the logs, D1 or issues.
- `telemetry/wrangler.jsonc` turns **off invocation logs and traces for this Worker**. Cloudflare's automatic traces record the user agent, country/city and ASN on each fetch span, and invocation logs record request metadata; with both off, the only things stored are the Worker's own scrubbed log line and the D1 row. Observability settings are per Worker, so this doesn't change your other Workers: keep a separate Worker for error reports rather than adding the route to one that has tracing on.
- D1 stores one row per distinct error: counts, first/last version, the apps it was seen on, the sanitised name/message/stack, and the issue number. Dates are the server's date, at day resolution.

## When reports are sent

- Only from released builds: the release workflow stamps the version into `src/version.js` (`tools/stamp-version.js`). The committed value is `dev`, and `dev` builds send nothing.
- Never with the simulated amp (`?mock`), and only after the user said yes.
- At most 20 reports per app session, and each distinct error once per session.
- What is reported: uncaught errors, unhandled promise rejections, Bluetooth client errors, and failures of connect, reading/selecting/loading/saving presets, New, changing effects, parameter/on-off sends and chain reorder. A user closing the Bluetooth chooser (`NotFoundError`, `AbortError`) isn't reported. File imports and capture decoding aren't reported (their messages are about the user's files).

Requests are `POST text/plain` with `mode: 'no-cors'`, `credentials: 'omit'` and no referrer, so there's no CORS preflight from the `kindling://` (desktop) and `capacitor://`/`https://localhost` (mobile) origins.

## Console logs

The Console log is often what a bug report needs, so released apps can send it on request (issue #25).

- **Only when the user asks, every time.** Settings → **Send Console log…** (`#settings-log`, `#send-log-open`) opens `#log-dialog`, which shows the scrubbed log exactly as it will be sent, an optional note ("What happened?", up to 500 characters) and an optional GitHub issue number. Nothing is sent unless they press **Send**; the text sent is the previewed text, not whatever the Console holds by then. It doesn't depend on the error-report switch. Like error reports, it's hidden in `dev` builds (unless `?errors=on`), with `?mock` and in forks without an endpoint. At most 3 logs per session (`reporter.sendLog`, `canSendLog`).
- **What is sent** (`buildLog()`): `{ v, app, os?, version, kind: "log", lines, log, note?, issue? }` to `/v1/log` on the same host as `ENDPOINT` (`LOG_ENDPOINT`), as the same `text/plain` `no-cors` request.
- **Scrubbing** (`scrubLog()`, run by the app and again by the Worker in `sanitizeLog()`): only the newest 300 lines / 24,000 characters are kept, lines are capped, and the text of each line goes through `scrub()` (quotes, ids, e-mail addresses, paths, serial-like tokens). The decoded `ampName` and `serial` values are dropped. **Raw hex bytes are kept as they are** (runs of 4 or more bytes), as agreed with the maintainer: they make the log useful, but they can contain preset names and the amp's serial number. The preview and the guide's `#send-log` section say so.
- **Worker:** `POST /v1/log` (body up to 64 KB) validates with `sanitizeLog()`, gives the log a random `log_id` (`crypto.randomUUID()`, linked to nothing else) and writes one line to Workers Logs: `event = console_log`, `log_id`, `app`, `os`, `version`, `lines`, `note`, `issue`, `log`. It never counts towards error fingerprints or `ISSUE_THRESHOLD`.
- **Issue:** with D1 and `GITHUB_TOKEN`, `trackLog()` stores a row in the `logs` table (id, date, app, version, lines, issue number; not the log) and opens a public issue titled `[console log] <app> <version> (for #<issue>)`, labelled `console-log` (added in a second request if GitHub drops it). Its body (`logIssueBody()`) has the app, version, line count, whether there's a note, the related issue, the `log_id`, and a **link back to the log entry**: `LOG_LINK` (an optional var: the dashboard URL of the Worker's logs, `{id}` replaced by the log id) or, without it, where to find it (Observability, filter `log_id = <id>`). The log and the note are **never** put in the issue, because issues are public; the link needs a Cloudflare login. It has no `<!-- error-report -->` block and isn't labelled `error-report`, so the auto-fix agent doesn't pick it up. If a log shows a real bug, copy the relevant lines (checked for anything personal) into a `bug` or existing issue.
- **Flood limit:** `MAX_LOG_ISSUES_PER_DAY` (default 5). Logs past the cap are still logged and recorded (`log_issue_capped`), just without an issue. Failures log `log_issue_failed`.
- After deploying this change, apply `schema.sql` again to create the `logs` table (`CREATE TABLE IF NOT EXISTS`, safe to re-run), and create the `console-log` label once in GitHub if you want a colour/description for it (GitHub creates it on first use otherwise).

## Setting up the Worker

wrangler is a devDependency of this repo, kept at `"latest"` on purpose, so run `npm install` once and use `npx wrangler` from `telemetry/`. The lockfile holds the version actually installed; `npm install wrangler@latest` (and committing `package-lock.json`) moves it forward.

```sh
cd telemetry
npx wrangler login                                   # once
npx wrangler d1 create kindling-errors               # once: paste the id into wrangler.jsonc
npx wrangler d1 execute kindling-errors --remote --file schema.sql
npx wrangler secret put GITHUB_TOKEN                 # optional: lets it open issues
npx wrangler deploy                                  # first deploy; later ones are automatic (below)
```

- It deploys as `kindling-errors` on the custom domain `errors.kindlingcontrol.app`. The route names its zone (`"zone_name": "kindlingcontrol.app"`), because wrangler can't always infer it and fails with *Can't infer zone from route* (code 10082). The zone must be in the same Cloudflare account you deploy to (`npx wrangler whoami` shows which account that is). Remove any existing DNS record for `errors.kindlingcontrol.app` first: a custom domain creates its own. To use another host, change `routes` in `wrangler.jsonc` **and** `ENDPOINT` in `src/app/telemetry.js`.
- `GITHUB_TOKEN`: a fine-grained personal access token (or GitHub App token) for **this repository only**, with **Issues: read and write**. Issues opened with a personal token trigger the auto-fix workflow; ones opened with Actions' own token wouldn't. That permission is enough: GitHub silently drops labels on a new issue unless the token has push access, so the Worker adds the `error-report` label in a second request when the created issue doesn't have it. If that request fails, Workers Logs shows `issue_label_failed`; add the label by hand to start the auto-fix workflow.
- Vars in `wrangler.jsonc`: `GITHUB_REPO`, `ISSUE_THRESHOLD` (installs before an issue opens, default 2), `MAX_ISSUES_PER_DAY` (default 5; the endpoint is public, so this stops a flood of forged reports from flooding the tracker), `MAX_LOG_ISSUES_PER_DAY` (Console-log issues, default 5), `ISSUE_MIN_DAYS` (an error issue opens only once the error has been reported on this many different days, default `2` in `wrangler.jsonc` and `1` when unset; `first` is client-supplied, so this stops a burst of forged reports from opening an issue and starting the auto-fix workflow on its own) and the optional `LOG_LINK` (see [Console logs](#console-logs)).
- **Rate limits** (`ratelimits` in `wrangler.jsonc`, Cloudflare's Workers Rate Limiting): `REPORT_LIMIT` (20 a minute per error fingerprint), `LOG_LIMIT` (10 Console logs a minute) and `GLOBAL_LIMIT` (300 requests a minute). Keys are the fingerprint or a fixed name, **never the IP** or anything else about the sender. Over a limit the Worker answers `429` and logs nothing but a `rate_limited` line (no report content). Limits are counted per Cloudflare location, so they are approximate. Without the bindings (tests, forks) nothing is limited, and if a check fails the report is let through.
- Without the D1 binding the Worker only logs; without the token it counts but opens no issues.
- Forks: set `ENDPOINT` to your own Worker, or to `''` to send nothing (the Settings switch and first-run question then disappear).
- Check the bundle without deploying: `npx wrangler deploy --dry-run --outdir /tmp/kindling-errors`.

## Deploys

The Worker is connected to this repository with [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) (Cloudflare dashboard → **Workers & Pages → kindling-errors → Settings → Build**). Every push to `main` installs the repo's dev dependencies and runs `npx wrangler deploy` from `telemetry/`, so:

- **A merge is a deploy.** Changes to `telemetry/` and to `src/app/telemetry.js` (the Worker bundles its `sanitizeReport()`, `sanitizeLog()` and scrubbing) go live a few minutes after merging. There is no separate redeploy step. Check the build under the Worker's **Deployments** tab, or **Workers Builds: kindling-errors** on the merge commit.
- **Schema and secrets are still manual.** Workers Builds only deploys the code and `wrangler.jsonc`. Before merging a change that needs a new table or column, apply `schema.sql` to the remote database (`npx wrangler d1 execute kindling-errors --remote --file schema.sql`, safe to re-run). Set new secrets with `npx wrangler secret put` first too. Otherwise the new code goes live against the old database.
- **No preview builds.** Builds for non-production branches are turned off in the build settings (**Branch control**). `wrangler.jsonc` deliberately has no `previews` block, because a preview Worker would share the production D1 database and `GITHUB_TOKEN`, and forged test reports could open real `error-report` issues and start the auto-fix workflow. With preview builds on and no `previews` block, `npx wrangler preview` fails with *Your Wrangler configuration is missing a `previews` block*, which shows as a red **Workers Builds: kindling-errors** check on pull requests. To bring previews back, add a `previews` block that points at a separate preview-only D1 database and rate-limit namespaces and sets no `GITHUB_TOKEN`.
- `npx wrangler deploy` by hand still works, for example to roll a fix out before it merges, but the next push to `main` deploys `main` over it.
- Forks don't get any of this. Connect your own Worker, or deploy by hand.

## Issues

An issue is titled `[error] <name>: <message>`, labelled `error-report` (added in a separate request if GitHub drops it on creation), and contains a table (installs, reports, apps, versions, where, fingerprint) and a machine-readable block (`<!-- error-report -->` + JSON) that the auto-fix agent reads. **The repository is public, so issues are public**; they only contain the sanitised report. The Worker opens one issue per fingerprint, ever: after you close it, a regression of the same error is visible in the logs (and in D1's `last_version`) but doesn't reopen it. To get a fresh issue, set the row's `issue_state` and `issue_number` to NULL in D1.

## Auto-fix agent

`.github/workflows/autofix.yml` runs when an issue gets the `error-report` label, or the `bug` label, using `tools/autofix.js`. A `bug` is skipped if the issue already has the `triaged` label: Claude's scheduled issue triage adds `triaged` before it adds the type label, and opens its own draft PR.

1. **propose** (read-only): for an error report, reads only the issue's report block and picks up to 4 source files (from the stack frames, the file that reports that `where`, and files containing the message text). For a bug (no report block), reads the issue's title and description, with HTML comments removed and capped at 200 / 4,000 characters, and picks up to 4 files: those the issue names (e.g. `app/rig.js`), then those sharing the most words with its title and description. It then asks a Workers AI model via the OpenAI-compatible endpoint for a JSON answer with an analysis and exact search/replace edits; applies them.
2. **test** (read-only, no secrets): checks the patch paths and runs `npm test` with the patch applied.
3. **publish**: if the tests pass, pushes `autofix/issue-<n>` and opens a **draft** PR (`Fixes #n`, with the model's analysis); otherwise comments on the issue with the analysis and why there's no PR. It never runs the patched code and never merges.

Setup (repository Settings → Secrets and variables → Actions):

| | Name | |
|---|---|---|
| variable | `AUTOFIX_ENABLED` | `true` to turn it on (off by default) |
| secret | `CLOUDFLARE_ACCOUNT_ID` | your account id |
| secret | `CLOUDFLARE_API_TOKEN` | a token with **Workers AI: Read** and **Workers AI: Edit** |
| variable | `AUTOFIX_MODEL` | optional, default `@cf/openai/gpt-oss-120b` |
| secret | `AUTOFIX_PR_TOKEN` | optional fine-grained token (Contents + Pull requests: write). PRs opened with Actions' own token don't trigger CI; with this they do. It doesn't need Issues access: comments on the issue are always posted with Actions' own token. Without it, also enable *Settings → Actions → General → Allow GitHub Actions to create and approve pull requests*. |

**Model choice.** The default is `@cf/openai/gpt-oss-120b`: 128k context, about $0.35 / $0.75 per million input/output tokens, and usable within the 10,000 free neurons a day on Workers AI (a typical issue here is roughly 30k tokens in and a few thousand out, about $0.01–0.02, or a few issues a day within the free allowance). `@cf/zai-org/glm-5.3` is the strongest coding model on Workers AI (1M context) if the fixes aren't good enough, but it needs Workers Paid and costs about $1.40 / $4.40: roughly $0.10–0.15 per issue. `@cf/qwen/qwen2.5-coder-32b-instruct` (a code-specialised model, about $0.66 / $1.00, also within the free allowance) works too, but its context window is only 32,768 tokens for prompt and answer together, so the agent sends it less source (about 60,000 characters, usually `app.js` plus one smaller file) and caps its answer at 4,096 tokens (`MODEL_LIMITS` in `tools/autofix.js`). It's a 2024 model: fine for small, local fixes like a missing null check, weaker at bugs that span files. Prices as listed by Cloudflare in October 2026. Set the model with the `AUTOFIX_MODEL` variable; add an entry to `MODEL_LIMITS` for any other model with a context window under 128k.

**Safety.** Anyone can post a report or open an issue, so treat every auto-fix PR as untrusted code:

- Only the sanitised report block reaches the model, as data, and its text is scrubbed and length-capped. For a bug, only the title and description reach it, as data, length-capped and without HTML comments (text GitHub hides from reviewers). Only people with triage access can apply either label, so a stranger's issue only reaches the model once someone has read it and labelled it.
- The agent may only change `src/app/*.js` and `src/spark/*.js`, never `src/app/telemetry.js`, `src/version.js`, tests, tools, workflows or package files (`ALLOWED_PATH`, checked when applying and again before pushing).
- The model call and the tests run with read-only permissions; the job that can write never executes the patched code.
- PRs are drafts. Review them like any outside contribution, and test on a real amp: CI has none. Commits carry `Docs-Not-Needed`; add docs in review if the fix changes behaviour.
- To re-run for an issue, remove and re-add the `error-report` or `bug` label (only people with triage access can).

## Reading the reports

Cloudflare dashboard → **Workers & Pages → kindling-errors → Observability** (or the account-wide Observability page). Each report is one log line with `event = client_error` and these fields indexed: `fingerprint`, `app`, `os`, `version`, `kind`, `where`, `name`, `message`, `stack`, `first`. Useful queries:

- errors by version: filter `event = client_error`, group by `version`
- one platform: `app = android`
- top problems: group by `fingerprint` (then by `message` to read them)
- installs affected: filter `first = true`, group by `fingerprint`
- a new release: `version = 0.3.0`, group by `where`

Console logs are `event = console_log`; find one with `log_id = <id>` (from its `console-log` issue). The Worker also logs `event = issue_created`, `event = track_failed`, `event = log_issue_created`, `event = log_issue_capped` and `event = log_issue_failed`. For totals per error: `npx wrangler d1 execute kindling-errors --remote --command "SELECT fingerprint, installs, reports, last_version, issue_number, message FROM errors ORDER BY installs DESC LIMIT 20"`.

## Testing locally

`npm run serve` and open `http://localhost:8787/?errors=on`: `?errors=on` lets a `dev` build ask and send, with `app: "web"` and `version: "dev"`, so you can see reports arrive (or point `ENDPOINT` at `npx wrangler dev` while testing). Clear the site's localStorage to see the first-run question again. Tests: `test/telemetry.test.js` (scrubbing, allow-list, consent, the `first` flag, Console logs, the Worker), `test/telemetry-issues.test.js` (D1 counting, error and console-log issues, against `node:sqlite`; skipped on Node versions without it), `test/autofix.test.js` (the agent's parsing, file picking, edits and path checks).

## App stores

Declare this as anonymous **diagnostics / crash data, not linked to the user, not used for tracking, optional** (Apple's privacy label; Google Play's Data safety form: "Crash logs" / "Diagnostics", collected, not shared, optional via the first-run question and Settings).
