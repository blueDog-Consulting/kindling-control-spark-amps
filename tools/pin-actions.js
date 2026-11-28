#!/usr/bin/env node
// Pins every third-party GitHub Action in .github/workflows/ to a full commit SHA, keeping the tag as a
// comment (`uses: actions/checkout@<sha> # v7`), so a moved or hijacked tag can't change what the release
// and auto-fix jobs run. Dependabot (.github/dependabot.yml) then proposes SHA bumps and updates the comment.
//
//   node tools/pin-actions.js            resolve tags with `git ls-remote` and rewrite the workflows
//   node tools/pin-actions.js --check    list actions that are not pinned; exit 1 if there are any
//
// Local actions (`./…`) and `docker://` images are left alone.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const USES = /^(\s*-?\s*uses:\s*)([\w.-]+\/[\w.-]+)((?:\/[\w./-]+)?)@([^\s#]+)([ \t]*#.*)?$/;
const SHA = /^[0-9a-f]{40}$/;

/** Every `uses:` line that points at a remote action by tag or branch, not by SHA. */
export function findUnpinned(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    const m = line.match(USES);
    if (m && !SHA.test(m[4])) out.push({ line: i + 1, repo: m[2], path: m[3], ref: m[4] });
  });
  return out;
}

/** Rewrites unpinned `uses:` lines with `resolve(repo, ref)` -> sha, keeping the ref (and any comment). */
export function pinText(text, resolve) {
  return text
    .split('\n')
    .map((line) => {
      const m = line.match(USES);
      if (!m || SHA.test(m[4])) return line;
      const [, head, repo, path, ref, comment = ''] = m;
      const sha = resolve(repo, ref);
      if (!SHA.test(sha ?? '')) throw new Error(`could not resolve ${repo}@${ref}`);
      const rest = comment.replace(/^[ \t]*#\s*/, '');
      return `${head}${repo}${path}@${sha} # ${ref}${rest ? ` ${rest}` : ''}`;
    })
    .join('\n');
}

/** The commit a tag (or branch) points at, from `git ls-remote` output; annotated tags are peeled. */
export function shaFromLsRemote(output, ref) {
  const lines = output.split('\n').map((l) => l.split('\t'));
  const find = (name) => lines.find(([, n]) => n === name)?.[0];
  return find(`refs/tags/${ref}^{}`) ?? find(`refs/tags/${ref}`) ?? find(`refs/heads/${ref}`) ?? null;
}

function lsRemote(repo, ref) {
  const out = execFileSync('git', ['ls-remote', `https://github.com/${repo}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, `refs/heads/${ref}`], {
    encoding: 'utf8',
  });
  return shaFromLsRemote(out, ref);
}

function main(args) {
  const dir = '.github/workflows';
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(dir, f));
  if (args.includes('--check')) {
    const all = files.flatMap((f) => findUnpinned(readFileSync(f, 'utf8')).map((u) => ({ file: f, ...u })));
    for (const u of all) console.log(`${u.file}:${u.line}  ${u.repo}${u.path}@${u.ref}`);
    console.log(all.length ? `${all.length} action(s) not pinned to a SHA` : 'all actions are pinned to a SHA');
    return all.length ? 1 : 0;
  }
  const cache = new Map();
  const resolve = (repo, ref) => {
    const key = `${repo}@${ref}`;
    if (!cache.has(key)) cache.set(key, lsRemote(repo, ref));
    return cache.get(key);
  };
  for (const f of files) {
    const before = readFileSync(f, 'utf8');
    const after = pinText(before, resolve);
    if (after !== before) {
      writeFileSync(f, after);
      console.log(`pinned ${f}`);
    }
  }
  for (const [key, sha] of cache) console.log(`  ${key} -> ${sha}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
