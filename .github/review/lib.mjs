// Pure helpers: no network, no environment. Tested in test/review-bot.test.js.

const SEVERITIES = ['blocking', 'should-fix', 'minor'];
const MAX_FINDINGS = 15;

/** The review's outcome. At most one is on a pull request at a time. */
export const OUTCOME_LABELS = {
  'needs-fixes': { color: 'd93f0b', description: 'The review or the checks found problems to fix before merging' },
  'ready-to-merge': { color: '0e8a16', description: 'The review found nothing left to fix and the checks pass' },
};

// Decided from paths, not by Claude, so nothing written in a pull request can
// talk its way out of the warning.
const SENSITIVE = [
  [/^\.github\//, 'CI, issue forms or this review bot'],
  [/^telemetry\//, 'the error-report Worker (deployed by Cloudflare on merge)'],
  [/^src\/app\/telemetry\.js$/, 'what error reports collect (also bundled into the Worker)'],
  [/^desktop\//, "the desktop app's Electron security settings"],
  [/^src\/(index|console)\.html$/, "the app's Content Security Policy"],
  [/^tools\/(release|stamp-version|autofix|feature-sweep|check-docs)/, 'release, auto-fix or guard-rail scripts'],
  [
    /^(android|ios)\/.*\.(gradle|plist|properties|entitlements|xcconfig)$|^capacitor\.config\.json$/,
    'native build or signing config',
  ],
  [/(^|\/)(package(-lock)?\.json|\.npmrc)$/, 'dependencies or scripts'],
  [/(^|\/)(AGENTS|CLAUDE)\.md$|^\.claude\//, 'instructions for AI agents'],
  [/^LICENSE$|^NOTICE$|^TRADEMARKS\.md$/, 'licence, attribution or trademark terms'],
];

export function sensitiveAreas(files) {
  const paths = files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
  return SENSITIVE.filter(([re]) => paths.some((p) => re.test(p))).map(([, name]) => name);
}

/**
 * Claude's words are posted under the bot's name but can be steered by whoever
 * wrote the issue or diff. Stop them pinging people, embedding HTML or images,
 * or making clickable links. A zero-width space breaks each without changing
 * how the text reads.
 */
export function defuse(text, max = 4000) {
  const s = String(text ?? '').trim();
  const cut = s.length > max ? `${s.slice(0, max)}…` : s;
  return cut
    .replace(/@(?=\w)/g, '@\u200b')
    .replace(/<(?=[\w/!?])/g, '<\u200b')
    .replace(/\](?=[([:])/g, ']\u200b')
    .replace(/:\/\//g, ':\u200b//')
    .replace(/\bwww\./gi, 'www\u200b.');
}

/** Numbers each line of a patch and records which lines GitHub accepts comments on. */
export function annotatePatch(patch) {
  const commentable = new Set();
  let line = 0;
  const text = patch
    .split('\n')
    .map((row) => {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
      if (hunk) {
        line = Number(hunk[1]);
        return row;
      }
      if (row.startsWith('-') || row.startsWith('\\')) return `      ${row}`;
      commentable.add(line);
      return `${String(line++).padStart(5)} ${row}`;
    })
    .join('\n');
  return { text, commentable };
}

const list = (v) => (Array.isArray(v) ? v : []);
const bullets = (items) => items.map((i) => `- ${i}`).join('\n');

/**
 * Sums up a commit's check runs. Other services' unfinished checks don't count
 * as waiting, because nothing would tell us when they finish.
 */
export function summarizeChecks(runs) {
  const failing = runs
    .filter((r) => ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion))
    .map((r) => r.name);
  const passed = runs.filter((r) => ['success', 'neutral', 'skipped'].includes(r.conclusion));
  const waiting = runs.filter((r) => r.app?.slug === 'github-actions').some((r) => !passed.includes(r));
  // No checks at all usually means GitHub is holding them for approval.
  return { failing, passed: !failing.length && !waiting && passed.length > 0 };
}

/** The label for a review outcome once the commit's checks are taken into account. */
export function outcomeWithChecks(outcome, checks) {
  if (outcome === 'needs-fixes' || checks.failing.length) return 'needs-fixes';
  return outcome === 'ready-to-merge' && checks.passed ? outcome : null;
}

// Kept in the review itself, so the label can be worked out again when checks
// finish. `defuse` breaks HTML comments, so nothing quoted can imitate it.
const OUTCOME_COMMENT = /<!-- outcome: ([\w-]+) -->/;

/** The outcome a past review recorded: a label, null for neither, or undefined if it predates this. */
export function recordedOutcome(body) {
  const found = OUTCOME_COMMENT.exec(body)?.[1];
  if (!found) return undefined;
  return found in OUTCOME_LABELS ? found : null;
}

/**
 * Turns Claude's review into labels, a review body and inline comments.
 * `outcome` is a key of OUTCOME_LABELS, or null when part of the change went
 * unreviewed and so can't be called ready.
 */
export function renderReview(result, { sensitive, commentable, unreviewed, sha, failing = [] }) {
  // No type labels: bug and enhancement start this repo's auto-fix and feature workflows.
  const labels = sensitive.length ? ['sensitive'] : [];

  const comments = [];
  const general = [];
  const findings = list(result.findings)
    .filter((f) => SEVERITIES.includes(f.severity))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))
    .slice(0, MAX_FINDINGS);
  for (const f of findings) {
    const text = `**${f.severity}:** ${defuse(f.comment, 1500)}`;
    if (commentable.get(f.path)?.has(f.line)) {
      comments.push({ path: f.path, line: f.line, side: 'RIGHT', body: text });
    } else {
      general.push(`${f.path ? `\`${defuse(f.path, 200).replaceAll('`', '')}\`: ` : ''}${text}`);
    }
  }

  // Minor findings are optional, so they don't hold a pull request back.
  const mustFix = findings.some((f) => f.severity !== 'minor');
  const outcome = mustFix ? 'needs-fixes' : unreviewed.length ? null : 'ready-to-merge';

  const counts = SEVERITIES.map((s) => [findings.filter((f) => f.severity === s).length, s])
    .filter(([n]) => n)
    .map(([n, s]) => `${n} ${s}`);
  const parts = [
    `<!-- outcome: ${outcome ?? 'none'} -->`,
    // Not in backticks, so GitHub links it to the commit.
    `**Reviewed commit:** ${sha.slice(0, 7)}`,
    defuse(result.summary, 1500),
    `**Findings:** ${counts.length ? counts.join(', ') : 'none'}`,
  ];
  if (failing.length) parts.push(`**Checks failing:** ${failing.map((n) => defuse(n, 100)).join(', ')}`);
  if (sensitive.length) {
    parts.push(`**Needs a careful human look, because it changes:**\n${bullets(sensitive)}`);
  }
  if (general.length) parts.push(`**Not tied to a changed line:**\n${bullets(general)}`);
  if (unreviewed.length) {
    parts.push(
      `**Not reviewed** (binary, or too large for GitHub to show a diff):\n${bullets(
        unreviewed.map((p) => `\`${defuse(p, 200).replaceAll('`', '')}\``),
      )}`,
    );
  }
  parts.push(`<sub>Automated review. It can be wrong, and a maintainer makes the decision.</sub>`);
  return { labels, outcome, body: parts.join('\n\n'), comments };
}
