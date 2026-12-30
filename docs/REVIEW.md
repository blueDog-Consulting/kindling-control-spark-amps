# Pull request review (`/review`)

Claude reviews pull requests: contributors' automatically, and any pull request,
your own included, when a maintainer comments `/review`. It only comments and
labels. It never approves, blocks, closes or merges anything.

## What it does

| When | What happens |
| --- | --- |
| A contributor opens a pull request, reopens it or marks it ready | Posts a review with inline comments, and adds `sensitive` if it touches a risky path (list below) |
| Someone pushes to a pull request that has had a review | Reviews it again, whoever opened it, checking that earlier findings are fixed |
| A maintainer (owner, member or collaborator) comments `/review` on a pull request | Reviews it now, including your own and drafts |
| CI finishes on a reviewed commit | Updates the review label from the checks |

Automatic reviews skip pull requests opened by maintainers or bots (Dependabot,
auto-fix), drafts, and anyone who has opened more than five issues or pull
requests in a day. Once a pull request has had a review, including one you asked
for with `/review`, new commits get another, up to ten a day per pull request.
`/review` always runs.

It doesn't triage issues and adds no type labels: `bug` starts the auto-fix
workflow and `enhancement` the feature-request workflow, so those stay a
person's (or the scheduled triage's) decision.

### Review labels

| Label | Meaning |
| --- | --- |
| `needs-fixes` | The latest review has `blocking` or `should-fix` findings, or a check is failing. Don't merge yet |
| `ready-to-merge` | The latest review has nothing left to fix and the checks pass. `minor` findings are optional and may remain |
| Neither | Not reviewed yet, new commits are waiting for a review, checks haven't finished, or some files had no diff to review |
| `sensitive` | The pull request changes CI or this bot, the telemetry Worker or what error reports collect, the desktop app's security settings, the app's CSP, release/auto-fix/guard-rail scripts, native build or signing config, dependencies, agent instructions, or the licence and trademark files. Read it yourself even when it's `ready-to-merge` |

The labels update when the **CI** workflow finishes. If a new check workflow
should count, add its `name:` under `workflow_run` in `review.yml`. Checks from
other services (Cloudflare Workers Builds) count once they've finished, but
don't trigger an update themselves. The labels don't stop anyone merging.

If a finding is wrong or you accept it, reply to its comment saying so, then
comment `/review`. The next review takes a maintainer's reply as final.

GitHub may hold workflows on a new contributor's pull request until you click
**Approve workflows to run**. The review waits for that click too. To get the
review first, comment `/review`, which doesn't need the approval. The first line
of each review names the commit it covers.

## Setup

1. In the [Claude Console](https://platform.claude.com), create a workspace for
   this repo, give it a monthly spend limit, and create an API key in it.
2. Add the key to the repo as an Actions secret named `ANTHROPIC_API_KEY`
   (Settings → Secrets and variables → Actions).

Until the secret exists, the workflow runs and does nothing (a notice in the
run log says so), so forks don't fail. To turn reviews off, delete the secret or
disable the **PR review** workflow in the Actions tab.

The model is `claude-opus-5-6`. Set an Actions *variable* named `REVIEW_MODEL`
to use another; pick one that supports effort, structured outputs and
server-side fallbacks.

## Why it's built this way

Anyone can write a pull request, and its text or diff can try to give Claude
instructions. The design assumes that will sometimes work, and limits what it
could achieve:

- **Claude has no tools.** It gets text and returns JSON. It can't read the
  runner, reach the network or call GitHub, so it can't leak a secret.
- **The script decides what is posted.** Inline comments must be on changed
  lines, and mentions, links, images and HTML are broken before posting.
- **`sensitive` comes from file paths**, not from Claude.
- **A pull request's code is never checked out or run** in the job that has the
  API key. `pr-opened.yml` runs without secrets and only signals `review.yml`
  through `workflow_run`, which always runs from the default branch.

Claude sees the diff, the pull request's title and description, `AGENTS.md`,
`docs/PROTOCOL.md`, and the default branch's `src/`, `desktop/`, `telemetry/`,
`tools/` and `package.json` (only the changed files if that's over 400,000
characters). A review can still be wrong or be talked into missing something.
Treat it as a first pass, not as approval.

Claude reads the pull request description as text from a stranger, so keep
instructions to reviewers out of `.github/pull_request_template.md`.

## Changing it

- `.github/review/index.mjs`: the prompt, limits, what is sent to Claude.
- `.github/review/lib.mjs`: labels, sensitive paths, rendering. Its tests are
  `test/review-bot.test.js`, part of `npm test`.
- `.github/review/package.json`: its one dependency, `@anthropic-ai/sdk`,
  pinned like every other package (an exact version at least 14 days old).

Changes take effect once they're on `main`, because both triggers always use the
default branch's copy. The feature-request workflow may not edit
`.github/review/` (`deniedPaths`).

Adapted from the triage bot in jerdog/personal-slide-site.
