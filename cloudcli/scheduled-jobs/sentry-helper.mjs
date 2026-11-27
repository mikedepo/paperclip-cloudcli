#!/usr/bin/env node
// Sentry for the fix-sentry-alert skill: the open issues not handled yet, one issue in full, a comment. Node 22, no
// dependencies. Its settings are in sentry.json next to it: the Sentry org, the project(s), the API's address and the
// name of the variable that holds the token (the Sentry internal integration's token, with Project Read and Issue &
// Event Read & Write; Paperclip's Runner gets it as an Organization secret). Written by the scheduled-jobs skill's
// `sentry setup` (https://github.com/mikedepo/paperclip-cloudcli); `sentry setup --refresh` replaces it with a newer one.
//
//   node .claude/skills/fix-sentry-alert/sentry.mjs open                  unresolved, not handled since they (re)opened
//   node .claude/skills/fix-sentry-alert/sentry.mjs show PROJECT-3        the issue, its latest event's tags and exception
//   node .claude/skills/fix-sentry-alert/sentry.mjs comment PROJECT-3 "what was found; the PR, or what the user does"
//
// A comment starts with MARK, and an issue counts as handled once such a comment is newer than its last (re)opening.
// Exit 2: the token is missing or refused, or sentry.json is wrong; the printed line says where the user fixes it
// (mark the task blocked with that line, word for word).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARK = '[fix-sentry-alert]';
const REOPENED = new Set(['first_seen', 'set_regression', 'set_unresolved', 'set_escalating']);
// The event `jobs.mjs sentry test` sends: the skill comments on it and changes no code.
const TEST_TYPE = 'FixSentryAlertTest';

const blocked = (line) => { console.error(line); process.exit(2); };
const CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sentry.json');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) {
  blocked(`${path.relative(process.cwd(), CONFIG) || CONFIG} is missing or unreadable (${e.message}): the user runs the scheduled-jobs skill's "sentry setup" in CloudCLI for this repo.`);
}
// Only sentry.json decides the org, projects and token name: the Runner's environment serves every repo on the server.
const ORG = String(cfg.org || '');
const PROJECTS = [cfg.projects || cfg.project].flat().filter(Boolean).map(String);
const TOKEN_VAR = String(cfg.tokenVar || 'SENTRY_AUTH_TOKEN');
const BASE = `${String(cfg.api || 'https://sentry.io').replace(/\/+$/, '')}/api/0`;
if (!ORG || !PROJECTS.length) blocked(`${CONFIG} names no Sentry org or project: the user runs "sentry setup" again in CloudCLI.`);
const WHERE = `on Paperclip's Runner agent (Harness / Runtime, Environment variables, as an Organization secret)`;

const token = process.env[TOKEN_VAR]?.trim();
if (!token) blocked(`${TOKEN_VAR} is not set: the user adds it ${WHERE}. Its value is the token from the Sentry integration's Tokens section, not its Client Secret.`);

async function api(p, init = {}) {
  let res;
  try {
    res = await fetch(BASE + p, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) { throw new Error(`Sentry at ${BASE} did not answer (${e.cause?.code || e.message}); try again later.`); }
  const text = await res.text();
  if (res.status === 401) {
    blocked(`Sentry refused ${TOKEN_VAR} (HTTP 401): it must be the token from the Sentry integration's Tokens section, not its Client ID or Client Secret. The user replaces the secret's value in Paperclip (Company Settings, Secrets, the secret, Update value); the Runner reads its latest value.`);
  }
  if (res.status === 403) {
    blocked(`Sentry refused ${TOKEN_VAR} for ${p.split('?')[0]} (HTTP 403): the Sentry integration needs the permissions Project: Read and Issue & Event: Read & Write (its page in Sentry's Settings, Developer Settings, Custom Integrations).`);
  }
  if (res.status === 404 && /^\/projects\//.test(p)) {
    blocked(`Sentry has no project "${p.split('/')[3]}" in the org "${ORG}" (HTTP 404), or the token is for another org: check "org" and "projects" in .claude/skills/fix-sentry-alert/sentry.json (the user runs "sentry setup" again to change them), or the token's org.`);
  }
  if (!res.ok) throw new Error(`Sentry ${init.method ?? 'GET'} ${p.split('?')[0]}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/** A short id (PROJECT-3) or a numeric id, as the numeric id. */
async function idOf(ref) {
  if (/^\d+$/.test(ref)) return ref;
  return (await api(`/organizations/${ORG}/shortids/${encodeURIComponent(ref)}/`)).groupId;
}

/** Handled: a MARK note newer than the issue's last first_seen / regression / unresolve / escalation. */
function handled(issue) {
  const activity = issue.activity ?? [];
  const opened = Math.max(0, ...activity.filter((a) => REOPENED.has(a.type)).map((a) => Date.parse(a.dateCreated)));
  return activity.some((a) => a.type === 'note' && String(a.data?.text ?? '').startsWith(MARK) && Date.parse(a.dateCreated) > opened);
}
const isTest = (issue) => issue.metadata?.type === TEST_TYPE || String(issue.title || '').startsWith(TEST_TYPE);

async function open() {
  const list = [];
  for (const project of PROJECTS) {
    list.push(...await api(`/projects/${ORG}/${project}/issues/?query=${encodeURIComponent('is:unresolved')}&statsPeriod=14d&limit=25`));
  }
  const issues = await Promise.all(list.map((i) => api(`/organizations/${ORG}/issues/${i.id}/`)));
  const todo = issues.filter((i) => !handled(i)).sort((a, b) => Date.parse(a.firstSeen) - Date.parse(b.firstSeen));
  if (!todo.length) return console.log('No open Sentry issue needs handling.');
  for (const i of todo) {
    console.log(`${i.shortId}  events: ${i.count}  last: ${i.lastSeen}  ${i.title}${isTest(i) ? '  (the setup test event: comment only)' : ''}`);
  }
}

async function show(ref) {
  const id = await idOf(ref);
  const [issue, event] = await Promise.all([
    api(`/organizations/${ORG}/issues/${id}/`),
    api(`/organizations/${ORG}/issues/${id}/events/latest/`),
  ]);
  const skip = new Set(['level', 'logger', 'interface_type']);
  const tags = (event.tags ?? []).filter((t) => !skip.has(t.key)).map((t) => `${t.key}=${t.value}`);
  console.log(`${issue.shortId}  ${issue.status}  ${issue.priority ?? ''}  events: ${issue.count}  first: ${issue.firstSeen}  last: ${issue.lastSeen}  project: ${issue.project?.slug ?? '?'}`);
  console.log(issue.title);
  console.log(issue.permalink);
  if (isTest(issue)) console.log('This is the setup test event (jobs.mjs sentry test): comment that it arrived; no code.');
  console.log(`release: ${event.release?.version ?? event.release ?? '?'}  fingerprint: ${(event.fingerprints ?? []).join(' / ')}`);
  console.log(`tags: ${tags.join('  ')}`);
  for (const entry of event.entries ?? []) {
    if (entry.type === 'message' && entry.data?.formatted) console.log(`message: ${String(entry.data.formatted).slice(0, 500)}`);
    if (entry.type === 'request' && entry.data) console.log(`request: ${entry.data.method ?? ''} ${entry.data.url ?? ''}`);
    if (entry.type !== 'exception') continue;
    for (const ex of entry.data?.values ?? []) {
      console.log(`exception: ${ex.type}: ${ex.value}`);
      const frames = [...(ex.stacktrace?.frames ?? [])].reverse().slice(0, 15);
      for (const f of frames) console.log(`  at ${f.function ?? '?'} (${f.filename ?? f.absPath ?? '?'}:${f.lineNo ?? f.lineno ?? '?'})${f.inApp ? '' : '  [lib]'}`);
    }
  }
  const notes = (issue.activity ?? []).filter((a) => a.type !== 'note' || String(a.data?.text ?? '').startsWith(MARK));
  console.log(`activity: ${notes.map((a) => `${a.type}@${a.dateCreated}${a.type === 'note' ? ` "${String(a.data.text).slice(0, 120)}"` : ''}`).join('; ')}`);
  console.log(handled(issue) ? 'handled: yes (a fix-sentry-alert note since it last opened)' : 'handled: no');
}

async function comment(ref, text) {
  if (!text?.trim()) throw new Error('comment: give the text');
  const id = await idOf(ref);
  await api(`/organizations/${ORG}/issues/${id}/comments/`, { method: 'POST', body: JSON.stringify({ text: `${MARK} ${text.trim()}` }) });
  console.log(`Commented on ${ref}.`);
}

const [cmd, ref, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'open') await open();
  else if (cmd === 'show' && ref) await show(ref);
  else if (cmd === 'comment' && ref) await comment(ref, rest.join(' '));
  else {
    console.error('usage: sentry.mjs open | show <issue> | comment <issue> <text>');
    process.exit(1);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
