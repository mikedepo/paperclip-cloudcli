#!/usr/bin/env node
// The scheduled-jobs skill's script: this server's jobs, which are Paperclip routines run by the "Runner" agent
// (Claude), or by the optional "Codex" agent for the jobs given to it.
// Talks to Paperclip's REST API over Railway's private network with the board API key the template stored in
// ~/.config/scheduled-jobs/paperclip.json. Part of AvgSoft's Paperclip + CloudCLI template; rewritten at every start.
// The same script runs on Paperclip's server for the "Scheduler" agent (assistants connected through Paperclip's MCP
// server give it the commands), with SCHEDULED_JOBS_CONFIG naming its key; there, CloudCLI's watch records the jobs.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `node jobs.mjs <command> [options]   (--json for raw output)
  repos                                     the connected repos: a job runs a skill from one of them
  list                                      every job: status, repo, schedule, next and last run
  create "<title>" --prompt "<prompt>" [--cron "<min hour dom mon dow>"] [--tz <IANA zone, default: the server's TZ>] [--paused] [--agent <name>] [--repo <name or owner/name>] [--secrets "NAME,NAME"]
  update <job> [--title ...] [--prompt ...] [--cron ...] [--tz ...] [--repo ...] [--agent ...] [--secrets ...]   (--secrets "" clears them)
  pause <job> | resume <job> | archive <job>
  run <job> [--wait]                        run it now; --wait: wait for the run to finish (up to 9 minutes), then print its log
  runs <job> [--limit N]                    recent runs
  log <job> [--run N] [--full]              a run's task status, summary, tokens and cost, and its log (default: the latest run)
  sync [--repo <name>]                      record every job in its repo's .claude/jobs.json (after changes made in Paperclip's dashboard)
  restore [--repo <name>] [--yes]           recreate the jobs the repos' .claude/jobs.json list that Paperclip doesn't have (a new server); without --yes, only shows them
  watch                                     run by the server every 5 minutes: no overlap and no backlog on jobs made outside this script, and every job recorded in its repo
  connectors [<service>]                    what exists for an outside service (telegram, slack, email...): Paperclip's apps, the connections set up, plugins; plugins on npm and MCP servers in the MCP registry
  sentry setup --org <slug> --project <slug[,slug]> [--token-var NAME] [--sentry-url URL] [--repo <name>] [--refresh]
                                            Sentry alerts that open fix pull requests (sentry.md): the repo's fix-sentry-alert skill, its job, the user's steps
  sentry check [--repo <name>]              what is set up, then one run of the job, with the verdict (token accepted or refused)
  sentry test --dsn <DSN> [--environment <env>] [--repo <name>]   sends a labelled test event to Sentry and follows it: the webhook, the run, the comment
<job> is a job's title (any case) or the start of its ID.
A job runs on one repo: the one the current folder is in (its git remote), or the one --repo names.
Every change to a job is recorded in its repo's .claude/jobs.json, committed and pushed.
--agent: Runner (Claude, the default) or Codex (OpenAI's Codex, once connected on /setup).`;

const CONFIG = process.env.SCHEDULED_JOBS_CONFIG || path.join(os.homedir(), '.config', 'scheduled-jobs', 'paperclip.json');
const SETUP = path.join(os.homedir(), '.config', 'paperclip-cloudcli', 'setup.json');
const argv = process.argv.slice(2);
const opts = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    if (['json', 'paused', 'full', 'help', 'yes', 'wait', 'refresh'].includes(k)) opts[k] = true;
    else opts[k] = argv[++i];
  } else pos.push(a);
}
const [cmd, ...args] = pos;
const die = (m) => { console.error(m); process.exit(1); };
if (!cmd || opts.help) { console.log(USAGE); process.exit(cmd ? 0 : 1); }
if (cmd === 'watch' && !fs.existsSync(CONFIG)) process.exit(0); // not connected yet: the next round tries again

let cfg;
try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch {
  die(`Not connected to Paperclip: ${CONFIG} is missing. It is written at CloudCLI's start; redeploy CloudCLI, then check its log for "[wiring]".`);
}

// soft: an error answer returns null instead of stopping the script.
async function api(method, p, body, { allow404 = false, soft = false } = {}) {
  const headers = { authorization: `Bearer ${cfg.token}`, accept: 'application/json', origin: cfg.publicUrl || cfg.url };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(cfg.url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  } catch (e) { die(`Paperclip at ${cfg.url} did not answer (${e.cause?.code || e.message}). Is the Paperclip service running?`); }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if ((res.status === 404 && allow404) || (!res.ok && soft)) return null;
  if (!res.ok) die(`${method} ${p} -> ${res.status}: ${(json?.error || json?.message || text).toString().slice(0, 400)}`);
  return json;
}
const arr = (j) => (Array.isArray(j) ? j : j?.items || j?.data || j?.runs || j?.secrets || []);
const out = (data, text) => console.log(opts.json ? JSON.stringify(data, null, 2) : text);
// Times are shown in the server's time zone (TZ on the deploy form), the default for new jobs too.
const ZONE = (() => {
  const z = cfg.timezone || process.env.TZ || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch { return 'UTC'; }
})();
const when = (t) => (t ? new Intl.DateTimeFormat('sv-SE', { timeZone: ZONE, dateStyle: 'short', timeStyle: 'short' }).format(new Date(t)) + ' ' + ZONE : '-');
// Links into Paperclip's dashboard for the user (same login as CloudCLI).
let PREFIX = '';
const link = (p) => (cfg.publicUrl ? `${cfg.publicUrl}/${PREFIX ? PREFIX + '/' : ''}${p}` : '');

async function context(agentName = 'Runner') {
  const companies = arr(await api('GET', '/api/companies')).filter((c) => c.status !== 'archived');
  if (!companies.length) die('Paperclip has no company yet; the template creates "Jobs" at Paperclip\'s start (check its log for "[wiring]").');
  for (const company of companies) {
    const agents = arr(await api('GET', `/api/companies/${company.id}/agents`));
    const agent = agents.find((a) => a.name.toLowerCase() === agentName.toLowerCase() && a.status !== 'terminated');
    if (agent) return { company, agent };
  }
  die(noAgent(agentName));
}
const noAgent = (name) => (/^codex$/i.test(String(name))
  ? `No "Codex" agent in Paperclip yet: the user connects Codex (their ChatGPT account) in the "Optional: Codex" card of ${SETUP_PAGE} (same login), which creates it. Then run this again.`
  : `No agent named "${name}" in Paperclip (the template's are "Runner", and "Codex" once connected on ${SETUP_PAGE}).`);

// ---- repos: each connected repo has its own Paperclip project, whose primary workspace it is ----

// On Paperclip's server (the Scheduler agent, cfg.recordedBy) the public domain is Paperclip's, not CloudCLI's. On
// CloudCLI, the address that reaches it, as the setup page keeps it (cloudcliUrl in layer.mjs).
const CLOUDCLI_HOST = (() => {
  if (cfg.recordedBy) return '';
  const env = process.env.RAILWAY_PUBLIC_DOMAIN || '';
  let d = {};
  try { d = JSON.parse(fs.readFileSync(SETUP, 'utf8')).domains || {}; } catch {}
  return d.cloudcli?.host && d.cloudcli.verified ? d.cloudcli.host : env && d.env?.host === env && d.env.ok ? env : d.lastWorking || d.railway || env;
})();
const SETUP_PAGE = CLOUDCLI_HOST ? `https://${CLOUDCLI_HOST}/setup` : "CloudCLI's /setup page";
// "host/owner/name" in lower case from an https or ssh git address ('' otherwise); GitHub names ignore case.
function repoKey(raw) {
  raw = String(raw || '').trim();
  const ssh = raw.match(/^(?:ssh:\/\/)?[\w.-]+@([^:/]+)[:/](.+)$/);
  if (ssh) raw = `https://${ssh[1]}/${ssh[2]}`;
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname}`.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
  } catch { return ''; }
}
const sameRepo = (a, b) => !!repoKey(a) && repoKey(a) === repoKey(b);
const projectRepos = (p) => arr(p.workspaces).filter((w) => w.repoUrl).sort((a, b) => (b.isPrimary === true) - (a.isPrimary === true));
// A project's repo as "owner/name" (its primary workspace's), or its name when it has no repo.
const repoOf = (p) => {
  const w = p && projectRepos(p)[0];
  if (!w) return p ? `${p.name} (no repo)` : '-';
  return String(w.repoUrl).replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).slice(-2).join('/');
};

async function projects(company, archived = false) {
  return arr(await api('GET', `/api/companies/${company.id}/projects${archived ? '?includeArchived=true' : ''}`)).filter((p) => archived || !p.archivedAt);
}

// A folder's remote addresses, origin first ([] when it isn't a git checkout).
function remotes(dir) {
  const r = spawnSync('git', ['-C', dir, 'config', '--local', '--get-regexp', '^remote\\..*\\.url$'], { encoding: 'utf8' });
  return (r.stdout || '').trim().split('\n').filter(Boolean).map((l) => l.split(/\s+/))
    .sort((a, b) => (b[0] === 'remote.origin.url') - (a[0] === 'remote.origin.url')).map((x) => x[1]);
}

// The repo the current folder is in: its top folder and remote addresses, origin first. null outside a git repo.
function folderRepo() {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return null;
  const dir = top.stdout.trim();
  return { dir, urls: remotes(dir) };
}

// The clone on this server of a project's repo: the current folder when it is that repo, else the folder /setup
// cloned it into (~/<name>, or ~/<owner>-<name> when that was taken). null when there is none.
function cloneOf(project) {
  const url = project && projectRepos(project)[0]?.repoUrl;
  if (!url) return null;
  let added = [];
  try { added = JSON.parse(fs.readFileSync(SETUP, 'utf8')).repos || []; } catch {}
  const [owner, name] = repoOf(project).split('/');
  const dirs = [folderRepo()?.dir, ...added.map((r) => r.dir), path.join(os.homedir(), name), path.join(os.homedir(), `${owner}-${name}`)];
  return dirs.find((d) => d && remotes(d).some((u) => sameRepo(u, url))) || null;
}

// The project a job goes in: the one --repo names; else the project of the repo the current folder is in; else the
// only project. Several repos and no way to tell which: stop and list them, so Claude asks the user.
async function projectFor(company) {
  const all = await projects(company);
  if (!all.length) die('Paperclip has no project to put jobs in.');
  const withRepo = all.filter((p) => projectRepos(p).length);
  const pool = withRepo.length ? withRepo : all;
  const names = pool.map(repoOf).join(', ');
  if (opts.repo) {
    const want = String(opts.repo).trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '');
    const hits = pool.filter((p) => p.name.toLowerCase() === want || projectRepos(p).some((w) =>
      repoKey(opts.repo) ? sameRepo(w.repoUrl, opts.repo) : `/${repoKey(w.repoUrl)}`.endsWith(`/${want}`)));
    if (hits.length === 1) return hits[0];
    die(hits.length ? `--repo "${opts.repo}" matches several repos: ${hits.map(repoOf).join(', ')}. Name it as owner/name.`
      : `No connected repo "${opts.repo}". Connected: ${names}. Another repo is added on step 3 of ${SETUP_PAGE}.`);
  }
  const here = folderRepo();
  if (here?.urls.length) {
    const hit = pool.find((p) => projectRepos(p).some((w) => here.urls.some((u) => sameRepo(w.repoUrl, u))));
    if (hit) return hit;
    die(`The current folder is in the repo ${here.dir} (${here.urls[0]}), which isn't connected to Paperclip, so a job can't run its skills. Ask the user: connect it on step 3 of ${SETUP_PAGE}, or name one of the connected repos with --repo: ${names}.`);
  }
  if (pool.length === 1) return pool[0];
  die(`Which repo is this job for? Several are connected: ${names}. Run the script from that repo's folder, or pass --repo <name>; ask the user if it isn't clear.`);
}

async function routines(company) {
  return arr(await api('GET', `/api/companies/${company.id}/routines`)).filter((r) => r.status !== 'archived' || opts.all);
}

async function findJob(company, ref) {
  if (!ref) die('Name the job (its title or the start of its ID).');
  const all = arr(await api('GET', `/api/companies/${company.id}/routines`));
  const r = ref.toLowerCase();
  const hit = all.filter((j) => j.title.toLowerCase() === r);
  const byId = all.filter((j) => j.id.startsWith(r));
  const partial = all.filter((j) => j.title.toLowerCase().includes(r));
  const found = hit.length ? hit : byId.length ? byId : partial;
  if (found.length !== 1) die(found.length ? `"${ref}" matches ${found.length} jobs: ${found.map((j) => j.title).join(', ')}` : `No job "${ref}". Run: list`);
  return api('GET', `/api/routines/${found[0].id}`);
}

const schedules = (job) => arr(job.triggers).filter((t) => t.kind === 'schedule' && !t.archived);
// Webhook triggers are added in Paperclip's dashboard (their secret is shown only there, to the user): another app,
// such as Sentry, starts the job.
const webhooks = (job) => arr(job.triggers).filter((t) => t.kind === 'webhook' && !t.archived);
const scheduleText = (job) => [
  ...schedules(job).map((t) => `${t.cronExpression} ${t.timezone}${t.enabled === false ? ' (off)' : ''}`),
  ...(webhooks(job).length ? [`on webhook${webhooks(job).every((t) => t.enabled === false) ? ' (off)' : ''}`] : []),
].join('; ') || 'run by hand only';

async function setSchedule(job, cron, tz) {
  const t = schedules(job)[0];
  if (t) return api('PATCH', `/api/routine-triggers/${t.id}`, { ...(cron ? { cronExpression: cron } : {}), ...(tz ? { timezone: tz } : {}) });
  if (!cron) die('This job has no schedule yet: give --cron.');
  return api('POST', `/api/routines/${job.id}/triggers`, { kind: 'schedule', cronExpression: cron, timezone: tz || ZONE });
}

async function jobRuns(job, limit) {
  return arr(await api('GET', `/api/routines/${job.id}/runs?limit=${limit}`));
}

// One line of text, at most n characters.
const oneLine = (t, n = 240) => { const x = String(t ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };

// Paperclip's native runner (2026.1106) logs its run as paperclip.prp.event records: the assistant's text arrives in
// pieces (item.delta), each tool call as started/progressed/completed. Returns readable lines for one event, keeping
// what it needs between events in `st` (the text so far, the command of each tool call).
function nativeEvent(ev, st) {
  const p = ev?.payload || {};
  const flush = () => {
    const out = [...st.text.values()].map((t) => oneLine(t, 400)).filter(Boolean).map((t) => t);
    st.text.clear();
    return out;
  };
  switch (ev?.eventType) {
    case 'session.started': return [`[session] ${p.context?.model || ''} in ${p.context?.workingDirectory || '?'}`];
    case 'item.delta':
      if (p.kind === 'agentMessage') { const id = p.update?.itemId || 'text'; st.text.set(id, (st.text.get(id) || '') + (p.text || '')); }
      return [];
    case 'tool.execution.progressed':
      if (p.progress && !/\(pending\)$/.test(p.progress)) st.cmd.set(p.executionId, p.progress);
      return [];
    case 'tool.execution.started': return flush();
    case 'tool.execution.completed': {
      const what = st.cmd.get(p.executionId) || '';
      const shown = p.name === 'Terminal' ? `$ ${oneLine(what.split(': ').slice(1).join(': ') || what, 200)}` : `${p.name}${what && !what.includes(p.name) ? ` ${oneLine(what, 160)}` : ''}`;
      let output = String(p.output ?? '');
      try { const j = JSON.parse(output); if (Array.isArray(j) && j.length && j.every((c) => c?.type === 'text')) output = j.map((c) => c.text).join(' '); } catch {}
      return [`[tool] ${shown}`, `  -> ${oneLine(output, 200) || '(no output)'}${p.exitCode ? ` (exit ${p.exitCode})` : ''}`];
    }
    case 'item.completed':
      if (p.kind === 'agentMessage' && p.providerPhase === 'final_answer') { st.text.clear(); return [`[result] ${oneLine(p.text, 600)}`]; }
      return [];
    case 'turn.completed': return [...flush(), ...(p.error ? [`[error] ${oneLine(typeof p.error === 'string' ? p.error : JSON.stringify(p.error), 300)}`] : [])];
    case 'run.terminal': return [`[done] run ${p.runTerminalState || '?'}${p.reportedWorkDisposition ? `, task ${p.reportedWorkDisposition}` : ''}`];
    default:
      return /error|fail/i.test(ev?.eventType || '') ? [`[${ev.eventType}] ${oneLine(JSON.stringify(p), 240)}`] : [];
  }
}

function logText(content) {
  const lines = [];
  const native = { text: new Map(), cmd: new Map() };
  for (const raw of String(content || '').split('\n')) {
    if (!raw.trim()) continue;
    let chunk = raw, stream = 'stdout';
    try { const j = JSON.parse(raw); if (typeof j.chunk === 'string') { chunk = j.chunk; stream = j.stream || stream; } } catch {}
    for (const l of chunk.split('\n')) {
      if (!l.trim()) continue;
      // The native runner's own diagnostics: only problems are shown.
      if (stream === 'stderr' && l.startsWith('[paperclip-runner]') && !/error|fail|denied|refused|timed out/i.test(l)) continue;
      if (l.startsWith('{"type":"paperclip.prp.event"')) {
        try { lines.push(...nativeEvent(JSON.parse(l).event, native).map((t) => (t.startsWith('[') || t.startsWith('  ') ? t : `[assistant] ${t}`))); continue; } catch {}
      }
      // Claude Code's stream-json: show the text parts, not the event envelopes.
      let shown = l;
      try {
        const e = JSON.parse(l);
        if (e.type === 'result') shown = `[result] ${e.result ?? e.subtype}`;
        // Codex's `codex exec --json` events: its messages, and the commands it ran.
        else if (e.item && typeof e.item === 'object') {
          const it = e.item;
          shown = ['agent_message', 'reasoning'].includes(it.type) ? String(it.text || `[${it.type}]`)
            : it.type === 'command_execution' ? `[command] ${it.command}${it.exit_code != null ? ` (exit ${it.exit_code})` : ''}`
            : `[${it.type || e.type}]`;
        }
        else if (e.type === 'assistant') shown = arr(e.message?.content).filter((c) => c.type === 'text').map((c) => c.text).join(' ') || `[${arr(e.message?.content).map((c) => c.type === 'tool_use' ? `tool ${c.name}` : c.type).join(', ')}]`;
        else if (e.type) shown = `[${e.type}${e.subtype ? ' ' + e.subtype : ''}]`;
      } catch {}
      lines.push(stream === 'stderr' ? `[stderr] ${shown}` : shown);
    }
  }
  return lines;
}

// A run's task status, summary, agent runs and log (the latest run, the --run'th, or the one runId names); printed
// unless print is false. Returns what it read and the lines.
async function showLog(job, { runId, print = true } = {}) {
  const runs = await jobRuns(job, 20);
  const run = runId ? runs.find((x) => x.id === runId) : runs[Number(opts.run || 1) - 1];
  if (!run) die('This job has no runs yet. Run: run <job>');
  const res = { run };
  const lines = [`Job "${job.title}", run of ${when(run.triggeredAt || run.createdAt)}: ${run.status}${run.failureReason ? ` (${run.failureReason})` : ''}`];
  if (run.linkedIssueId) {
    const issue = res.task = await api('GET', `/api/issues/${run.linkedIssueId}`);
    lines.push(`Task ${issue.identifier || issue.id}: ${issue.status}  ${link(`issues/${issue.identifier || issue.id}`)}`);
    const comments = arr(await api('GET', `/api/issues/${issue.id}/comments`));
    const last = comments[comments.length - 1];
    res.summary = String(last?.body || '').trim();
    if (last) lines.push(`Summary: ${res.summary.slice(0, 600)}`);
    const beats = res.agentRuns = arr(await api('GET', `/api/issues/${issue.id}/runs`));
    for (const b of beats) {
      const u = b.usageJson || {};
      const tokens = ['inputTokens', 'cachedInputTokens', 'outputTokens'].filter((k) => u[k] != null).map((k) => `${k.replace('Tokens', '')} ${u[k]}`).join(', ');
      const cost = u.costUsd ?? u.cacheAdjustedCostUsd;
      const id = String(b.runId || b.id);
      lines.push(`Agent run ${id.slice(0, 8)}${b.retryOfRunId ? ` (follow-up of ${b.retryOfRunId.slice(0, 8)})` : ''}: ${b.status}, ${when(b.startedAt || b.createdAt)}` +
        `${tokens ? `, tokens: ${tokens}` : ''}${cost != null ? `, cost $${Number(cost).toFixed(4)}` : ''}${u.billingType && u.billingType !== 'unknown' ? ` (${u.billingType})` : ''}` +
        `${b.error ? `, error: ${String(b.error).slice(0, 200)}` : ''}`);
    }
    const latest = beats[0];
    if (latest) {
      const latestId = String(latest.runId || latest.id);
      const lg = await api('GET', `/api/heartbeat-runs/${latestId}/log`, undefined, { allow404: true });
      if (!lg) lines.push(`Agent run ${latestId.slice(0, 8)} has no log yet (${latest.status}).`);
      const text = lg ? logText(lg.content ?? lg) : [];
      res.log = text;
      if (lg) lines.push(`Log of agent run ${latestId.slice(0, 8)} (${link(`agents/${latest.agentId}/runs/${latestId}`)})${opts.full ? '' : ', last 30 lines (--full for all)'}:`);
      lines.push(...(opts.full ? text : text.slice(-30)).map((l) => `  ${l.slice(0, 300)}`));
    }
  }
  const agent = job.assigneeAgentId ? await api('GET', `/api/agents/${job.assigneeAgentId}`, undefined, { allow404: true }) : null;
  if (agent && (agent.status === 'paused' || agent.lifecycleError)) {
    lines.push(`Agent ${agent.name} is ${agent.status}${agent.lifecycleError ? ` (${agent.lifecycleError})` : ''}: its runs wait. ${agent.adapterType === 'codex_local'
      ? `The Codex agent waits until Paperclip's check of its ChatGPT sign-in passes; the fix: connect Codex again in the "Optional: Codex" card of ${SETUP_PAGE} (same login), which signs it in and retries the agent.`
      : `A new Claude agent stays paused until Paperclip's check of its Claude sign-in passes; the fix: connect Claude on ${SETUP_PAGE} (same login), which gives Paperclip the token and retries the agent (or sign in to Claude on the agent's configuration page in Paperclip and press Retry).`}`);
  }
  if (cfg.publicUrl) lines.push(`Job: ${link(`routines/${job.id}`)}`);
  if (print) out(res, lines.join('\n'));
  return { res, lines };
}

// Waits until a job's run is finished: its task is done, blocked or cancelled and no agent run on it is still queued
// or running (Paperclip may start a follow-up run to close a task), or the run never got a task (skipped, failed).
// True when it finished before `until`.
async function waitRun(job, runId, until) {
  while (Date.now() < until) {
    await new Promise((res) => setTimeout(res, 10000));
    const run = (await jobRuns(job, 20)).find((x) => x.id === runId);
    if (!run?.linkedIssueId) { if (run && /skip|coalesc|fail|error|cancel/i.test(run.status || '')) return true; continue; }
    const task = await api('GET', `/api/issues/${run.linkedIssueId}`);
    const beats = arr(await api('GET', `/api/issues/${run.linkedIssueId}/runs`));
    if (['done', 'blocked', 'cancelled'].includes(task.status) && !beats.some((b) => ['queued', 'running'].includes(b.status))) return true;
  }
  return false;
}

// ---- the record: each repo's .claude/jobs.json lists its jobs, committed and pushed at every change ----

// Paperclip runs the jobs; the record keeps what they are in git, in plain terms another scheduler can read, so they
// survive this server and can be recreated on a new one (restore).
const RECORD = '.claude/jobs.json';
const ABOUT = "Scheduled jobs on this repo, kept by the scheduled-jobs skill (https://github.com/mikedepo/paperclip-cloudcli): every change to a job is a commit of this file. Each job runs its prompt in this repo with Claude Code (the Runner agent), or with the agent its \"agent\" names (Codex: OpenAI's Codex), on its 5-field cron schedule in its time zone; paused jobs don't run. To recreate them on a new server: node ~/.claude/skills/scheduled-jobs/jobs.mjs restore";
const git = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
const gitError = (r) => String(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').filter(Boolean).pop() || `exit ${r.status}`;
const sameJob = (e, job) => (!!e.paperclipId && e.paperclipId === job.id) || String(e.title || '').toLowerCase() === job.title.toLowerCase();
const describe = (e) => `"${e.title}" (${[...(e.schedules || (e.cron ? [e] : [])).map((s) => `${s.cron} ${s.timezone || ZONE}`), ...(e.webhook ? ['on webhook'] : [])].join('; ') || 'run by hand only'}, ${e.status || 'active'}${e.secrets?.length ? `, needs ${e.secrets.join(', ')}` : ''})`;

function readRecord(dir) {
  const file = path.join(dir, RECORD);
  if (!fs.existsSync(file)) return { jobs: null };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data.jobs)) throw new Error('it has no "jobs" list');
    return { jobs: data.jobs };
  } catch (e) { return { error: `${path.join(dir, RECORD)} isn't readable (${e.message})` }; }
}

const agentNames = new Map();
async function agentName(id) {
  if (!id) return null;
  if (id === ctx.agent.id) return ctx.agent.name;
  if (!agentNames.has(id)) agentNames.set(id, (await api('GET', `/api/agents/${id}`, undefined, { allow404: true }))?.name || null);
  return agentNames.get(id);
}

// The names (never the values) of the secrets and variables a job's skill needs. Paperclip binds them to the agent,
// not the job, so the record is where a job's list is kept; a new server learns from it what to set up.
const SECRETS = (() => {
  if (opts.secrets === undefined) return undefined;
  if (cfg.recordedBy) die(`Secret names live only in the repo's ${RECORD}: add "secrets": ["NAME", ...] to the job's entry there, then commit and push (the server keeps them). Their values go on the agent's Harness / Runtime page in Paperclip.`);
  const names = String(opts.secrets).split(/[\s,]+/).filter(Boolean);
  const bad = names.filter((n) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  if (bad.length) die(`--secrets takes variable names (letters, digits, _), not values: ${bad.join(', ')}`);
  return [...new Set(names)];
})();
const withSecrets = (entry, secrets) => {
  const { secrets: _, paperclipId, ...rest } = entry;
  return { ...rest, ...(secrets?.length ? { secrets } : {}), paperclipId };
};

// The job's secrets its agent doesn't have, as a line for the user ('' when none is missing); for a Codex job, also
// the names Codex won't see: Paperclip keeps variables named *KEY*, *SECRET* or *TOKEN* out of Codex's commands.
async function missingSecrets(job, secrets) {
  if (!secrets?.length || !job.assigneeAgentId) return '';
  const agent = await api('GET', `/api/agents/${job.assigneeAgentId}`, undefined, { allow404: true });
  const hidden = agent?.adapterType === 'codex_local' ? secrets.filter((n) => /key|secret|token/i.test(n)) : [];
  const rename = hidden.length ? `Codex never sees ${hidden.join(', ')}: Paperclip keeps variables whose names contain KEY, SECRET or TOKEN out of its commands. Rename ${hidden.length > 1 ? 'them' : 'it'} in the skill and with --secrets, for example TELEGRAM_BOT instead of TELEGRAM_BOT_TOKEN.` : '';
  const missing = secrets.filter((n) => !(n in (agent?.adapterConfig?.env || {})) && !hidden.includes(n));
  // Paperclip adds a variable on the agent's Harness / Runtime page; its Secrets & variables page only lists them.
  return [rename, missing.length ? `"${job.title}" needs ${missing.join(', ')}, which ${agent?.name || 'its agent'} doesn't have yet. The user adds ${missing.length > 1 ? 'each' : 'it'} on ${agent?.name || 'the agent'}'s Harness / Runtime page in Paperclip${agent && link('') ? ` (${link(`agents/${agent.id}/runtime`)})` : ''}: under Environment variables, Add variable, type the name, then choose "Organization secret" and "Create new secret..." for a key or token, or "Text value" for a plain setting such as a chat ID, and Save changes.` : ''].filter(Boolean).join('\n');
}

// A job as the record keeps it: title, prompt, schedule, status; the agent only when it isn't the Runner.
async function entryOf(job) {
  const s = schedules(job).map((t) => ({ cron: t.cronExpression, timezone: t.timezone }));
  const e = { title: job.title, prompt: job.description || '' };
  if (s.length > 1) e.schedules = s;
  else Object.assign(e, s[0] || { cron: null });
  // Only that it has one: its address and secret are new on every server, and the secret is never ours to keep.
  if (webhooks(job).length) e.webhook = true;
  e.status = job.status;
  const agent = await agentName(job.assigneeAgentId);
  if (agent && agent.toLowerCase() !== 'runner') e.agent = agent;
  e.paperclipId = job.id;
  return e;
}

// Puts a job's entry in place of its old one (same Paperclip ID, or its title before the change), or at the end.
// The old entry's secrets are kept unless `secrets` replaces them.
const put = (job, entry, { oldTitle = job.title, secrets } = {}) => (jobs) => {
  const i = jobs.findIndex((x) => sameJob(x, job) || sameJob(x, { id: job.id, title: oldTitle }));
  const next = withSecrets(entry, secrets ?? jobs[i]?.secrets);
  return i < 0 ? [...jobs, next] : jobs.map((x, k) => (k === i ? next : x));
};
const drop = (job) => (jobs) => jobs.filter((x) => !sameJob(x, job));

async function projectJobs(project, archived = false) {
  const all = arr(await api('GET', `/api/companies/${company.id}/routines`)).filter((j) => j.projectId === project.id && (archived || j.status !== 'archived'));
  return Promise.all(all.map((j) => api('GET', `/api/routines/${j.id}`)));
}

// Rewrites a repo's record with edit(jobs), then commits and pushes that file alone. A repo with no record yet starts
// from every job its project has, so jobs from before the record are listed too. Returns a line for the user.
async function saveRecord(project, message, edit) {
  if (!project) return 'Not recorded: the job has no repo.';
  const where = `${repoOf(project)}'s ${RECORD}`;
  // On Paperclip's server (the Scheduler agent) there is no clone: CloudCLI's watch records the change.
  if (cfg.recordedBy) return `${where} gets this change within 5 minutes (the server records every job).`;
  const dir = cloneOf(project);
  if (!dir) return `Not recorded: ${repoOf(project)} has no clone on this server (add it on step 3 of ${SETUP_PAGE}).`;
  return (await withLock(dir, () => writeRecord(project, dir, where, message, edit)))
    ?? `Not recorded: another change to ${where} was still being written. Run: sync`;
}

// One writer per clone at a time: this script run by hand and the server's watch both write the record.
async function withLock(dir, fn) {
  const lock = path.join(dir, '.git', 'scheduled-jobs.lock');
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5 * 60e3) { fs.rmdirSync(lock); continue; } } catch {}
      if (i >= 90) return null;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  try { return await fn(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

async function writeRecord(project, dir, where, message, edit) {
  git(dir, 'pull', '--ff-only', '--quiet'); // best effort: change the latest pushed record
  const rec = readRecord(dir);
  if (rec.error) return `Not recorded: ${rec.error}. Fix or delete the file, then run: sync`;
  const jobs = await edit(rec.jobs || await Promise.all((await projectJobs(project)).map(entryOf)));
  if (!rec.jobs && !jobs.length) return `No jobs in ${repoOf(project)}; nothing to record.`;
  const file = path.join(dir, RECORD);
  const text = JSON.stringify({ about: ABOUT, jobs }, null, 2) + '\n';
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return `Already recorded in ${where}.`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  let r = git(dir, 'add', '--force', RECORD);
  if (r.status === 0) r = git(dir, 'commit', '--quiet', '-m', message, '--', RECORD);
  if (r.status !== 0) return `Written to ${where}, not committed (${gitError(r)}): commit and push it.`;
  let p = git(dir, 'push', '--quiet');
  if (p.status !== 0) {
    // Someone pushed meanwhile: put this commit on top and push again.
    const rb = git(dir, 'pull', '--rebase', '--autostash', '--quiet');
    if (rb.status === 0) p = git(dir, 'push', '--quiet');
    else git(dir, 'rebase', '--abort');
  }
  const sha = git(dir, 'rev-parse', '--short', 'HEAD').stdout.trim();
  const branch = git(dir, 'branch', '--show-current').stdout.trim();
  const main = git(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').stdout.trim().replace(/^origin\//, '');
  const off = branch && main && branch !== main ? `, on branch ${branch}: merge it into ${main} to keep the record there` : '';
  return p.status === 0 ? `Recorded in ${where}: commit ${sha}, pushed${off}.` : `Recorded in ${where}: commit ${sha}, not pushed (${gitError(p)}): push it.`;
}

async function newJob(project, { title, prompt, schedules: list = [], status = 'active', agentId = ctx.agent.id }) {
  const job = await api('POST', `/api/companies/${company.id}/routines`, {
    title,
    description: prompt,
    assigneeAgentId: agentId,
    projectId: project.id,
    priority: 'medium',
    status,
    concurrencyPolicy: 'skip_if_active',
    catchUpPolicy: 'skip_missed',
  });
  for (const s of list) await api('POST', `/api/routines/${job.id}/triggers`, { kind: 'schedule', cronExpression: s.cron, timezone: s.timezone || ZONE });
  return api('GET', `/api/routines/${job.id}`);
}

// ---- Sentry alerts that open fix pull requests (sentry.md says how Claude uses these) ----
// A Sentry alert calls a webhook trigger on the repo's "Fix Sentry alerts" job; the Runner then runs the repo's
// fix-sentry-alert skill, written here from sentry-skill.md and sentry-helper.mjs. No secret passes through this
// script: the user puts the trigger's secret into Sentry and Sentry's token into Paperclip, by hand.

const SENTRY_SKILL = '.claude/skills/fix-sentry-alert';
const SENTRY_PROMPT = 'Run the fix-sentry-alert skill.';
const SENTRY_TITLE = 'Fix Sentry alerts';
const SENTRY_TOKEN_VAR = 'SENTRY_AUTH_TOKEN';
const HERE = path.dirname(fileURLToPath(import.meta.url));
// Where an assistant on the user's computer gets the skill's files (the Scheduler has no clone to write them to).
const RAW = 'https://raw.githubusercontent.com/mikedepo/paperclip-cloudcli/main/cloudcli/scheduled-jobs';
// Merged into the repo's .claude/settings.json: the Runner's commits and pull requests carry no Claude attribution.
const ATTRIBUTION = { commit: '', pr: '', sessionUrl: false };
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const isSlug = (s) => /^[a-z0-9][a-z0-9_.-]*$/i.test(String(s || ''));

const sentryJob = async (project) => (await projectJobs(project)).find((j) => /\bfix-sentry-alert\b/.test(j.description || '')) || null;
const defaultBranch = (dir) => git(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').stdout.trim().replace(/^origin\//, '') || 'main';

// The repo's settings for the helper: from the flags, else its sentry.json.
function sentryConf(old) {
  const conf = {
    about: 'Settings of the fix-sentry-alert skill (sentry.mjs reads them): the Sentry org and project(s) this repo reports to, the API address, and the name of the variable the token comes in, an Organization secret on Paperclip\'s Runner. Written by the scheduled-jobs skill\'s "sentry setup". Never put a token here.',
    org: String(opts.org ?? old?.org ?? '').trim(),
    projects: opts.project !== undefined ? String(opts.project).split(/[\s,]+/).filter(Boolean) : [old?.projects || old?.project || []].flat(),
    tokenVar: String(opts['token-var'] ?? old?.tokenVar ?? SENTRY_TOKEN_VAR).trim(),
    api: String(opts['sentry-url'] ?? old?.api ?? 'https://sentry.io').trim().replace(/\/+$/, ''),
  };
  if (!isSlug(conf.org)) die('Name the Sentry org: --org <slug>, as in its address https://<slug>.sentry.io (Settings, Organization, "Organization Slug").');
  if (!conf.projects.length || !conf.projects.every(isSlug)) die('Name the Sentry project(s) this repo reports to: --project <slug> (several: a,b), as in Settings, Projects.');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(conf.tokenVar)) die('--token-var takes a variable name (letters, digits, _), never a token.');
  if (!/^https:\/\/[^/\s]+$/.test(conf.api)) die('--sentry-url is the Sentry API\'s address without a path: https://sentry.io (also US), https://de.sentry.io (EU), or a self-hosted Sentry\'s.');
  return conf;
}

// Sentry's pages, for the user's steps. sentry.io orgs use their own subdomain.
function sentryLinks(c) {
  const saas = /^https:\/\/([a-z]{2}\.)?sentry\.io$/.test(c.api);
  const web = saas ? `https://${c.org}.sentry.io` : `${c.api}/organizations/${c.org}`;
  const settings = saas ? `${web}/settings` : `${c.api}/settings/${c.org}`;
  return {
    newIntegration: `${settings}/developer-settings/new-internal/`,
    alerts: `${web}/alerts/rules/`,
    keys: (p) => `${settings}/projects/${p}/keys/`,
    testIssues: `${web}/issues/?query=${encodeURIComponent('fix_sentry_alert_test:yes')}`,
  };
}

// The token's binding on the Runner, read without its value: a company secret at its latest version is right.
async function tokenState(name) {
  const agent = await api('GET', `/api/agents/${ctx.agent.id}`);
  const b = agent?.adapterConfig?.env?.[name];
  if (b === undefined || b === null) return { ok: false, missing: true, text: `${name} isn't on the Runner yet (step C)` };
  if (typeof b === 'string' || b.type === 'plain') return { ok: false, text: `${name} is on the Runner as a text value, not an Organization secret: the user deletes that row on the Runner's Harness / Runtime page and adds it again as in step C` };
  if (b.type === 'user_secret_ref') return { ok: true, text: `${name} comes from a user's own secret "${b.key}"` };
  if (b.type !== 'secret_ref') return { ok: false, text: `${name} is bound on the Runner in a way this script doesn't know (${b.type}): add it again as in step C` };
  const secrets = arr(await api('GET', `/api/companies/${company.id}/secrets`, undefined, { soft: true }));
  const s = secrets.find((x) => x.id === b.secretId);
  const v = b.version ?? 'latest';
  if (secrets.length && !s) return { ok: false, text: `${name} is bound to a company secret that no longer exists: add it again as in step C` };
  if (s?.status && s.status !== 'active') return { ok: false, text: `${name} is bound to the company secret "${s.name}", which is ${s.status}` };
  if (v !== 'latest') return { ok: false, text: `${name} is bound to version ${v} of the company secret "${s?.name || '?'}": choose "latest" for it on the Runner's Harness / Runtime page, or an "Update value" won't reach the Runner` };
  return { ok: true, text: `${name} is bound on the Runner to the company secret "${s?.name || '?'}", latest version${s?.latestVersion ? ` (${s.latestVersion})` : ''}` };
}

// The job's webhook trigger: whether Sentry can start the job, and what Paperclip saw of its last call.
function hookState(job) {
  const all = webhooks(job);
  if (!all.length) return { ok: false, missing: true, text: 'the job has no webhook trigger yet (step A)' };
  const t = all.find((x) => x.enabled !== false) || all[0];
  const d = t.lastWebhookDelivery;
  const last = d?.receivedAt ? `; Paperclip's last call from it: ${when(d.receivedAt)}, ${d.status === 'rejected' ? 'refused (the secret in Sentry\'s "Authorization: Bearer ..." header isn\'t this trigger\'s)' : d.test ? 'received as a setup test' : 'received'}` : '; no call received yet';
  const url = t.signingMode === 'none' ? '' : t.webhookUrl || (cfg.publicUrl && t.publicId ? `${cfg.publicUrl}/api/routine-triggers/public/${t.publicId}/fire` : '');
  const base = { trigger: t, delivery: d, url };
  if (t.signingMode && !['app_webhook', 'bearer'].includes(t.signingMode)) return { ...base, ok: false, text: `the webhook trigger expects ${t.signingMode} signatures, which Sentry's integration doesn't send: delete it and add it again as "Another app or script" (step A)` };
  if (t.enabled === false) return { ...base, ok: false, text: `the webhook trigger is off: turn it on on the job's page${last}` };
  if (t.setupPending) return { ...base, ok: false, pending: true, text: `the webhook trigger is still in setup: Paperclip only records its calls as tests until the user presses "Finish setup" on it (end of step B)${last}` };
  return { ...base, ok: true, text: `the webhook trigger is on${url ? ` (${url})` : ''}${last}` };
}

// What may break: a push to the main branch that deploys (setup and every job change commit to .claude/ there).
function deployHints(dir) {
  const files = git(dir, 'ls-files').stdout.split('\n').filter(Boolean);
  const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
  const hints = [];
  for (const f of files.filter((x) => /^(railway\.(json|toml)|\.railway\/[^/]+\.(ts|js|json))$/.test(x))) {
    hints.push(`${f}: ${/watchPatterns/.test(read(f)) ? 'has Railway watch patterns; check that they leave out .claude/**' : 'no Railway watch patterns, so every push redeploys; add watchPatterns that leave out .claude/**'}`);
  }
  if (files.includes('vercel.json')) hints.push('vercel.json: Vercel builds every push unless its "Ignored Build Step" skips changes only under .claude/');
  if (files.includes('netlify.toml')) hints.push(`netlify.toml: ${/\bignore\s*=/.test(read('netlify.toml')) ? 'has a build ignore rule; check it skips .claude/' : 'Netlify builds every push; add [build] ignore for changes only under .claude/'}`);
  if (files.includes('render.yaml')) hints.push('render.yaml: Render deploys every push unless a buildFilter leaves out .claude/**');
  for (const f of files.filter((x) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(x))) {
    const t = read(f);
    if (/\bpush\s*:/.test(t) && /deploy|railway|vercel|netlify|fly|render|heroku|release|publish/i.test(t) && !/paths(-ignore)?\s*:/.test(t)) hints.push(`${f}: runs on push with no path filter; if it deploys, add paths-ignore: ['.claude/**']`);
  }
  return hints;
}

// Variables the Runner's machine sets that the repo's code or tests read: Paperclip's own, and the Runner's.
function envHints(dir, extra) {
  const names = [...new Set(['DATABASE_URL', 'PORT', 'NODE_ENV', 'TZ', ...extra])].filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  const r = git(dir, 'grep', '-I', '-n', '-o', '-w', '-E', names.join('|'), '--', '.', ':!*.md', ':!.claude/**', ':!*.lock', ':!package-lock.json');
  const by = new Map();
  for (const l of String(r.stdout || '').split('\n').filter(Boolean)) {
    const m = l.match(/^(.*?):\d+:(\w+)$/);
    if (m) by.set(m[2], new Set([...(by.get(m[2]) || []), m[1]]));
  }
  return [...by].map(([n, fl]) => `${n} (${[...fl].slice(0, 3).join(', ')}${fl.size > 3 ? `, ${fl.size - 3} more` : ''})`);
}

// Hints for filling in "This repo": the commands the repo declares, and the files a fix should read first.
function repoHints(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  const hints = [];
  const pkg = readJsonFile(path.join(dir, 'package.json'));
  if (pkg) {
    const pm = has('pnpm-lock.yaml') ? 'pnpm install --frozen-lockfile' : has('yarn.lock') ? 'yarn install --frozen-lockfile' : has('bun.lockb') || has('bun.lock') ? 'bun install' : has('package-lock.json') ? 'npm ci' : 'npm install';
    const scripts = Object.keys(pkg.scripts || {}).filter((s) => /^(build|test|typecheck|lint|check)(:|$)/.test(s));
    hints.push(`package.json: install with \`${pm}\`; scripts ${scripts.length ? scripts.map((s) => `"${s}"`).join(', ') : 'none for build or test'}`);
  }
  for (const [f, what] of [['pyproject.toml', 'Python (pytest?)'], ['requirements.txt', 'Python'], ['go.mod', 'Go (`go test ./...`)'], ['Cargo.toml', 'Rust (`cargo test`)'], ['Gemfile', 'Ruby'], ['composer.json', 'PHP'], ['Makefile', 'make targets']]) {
    if (has(f)) hints.push(`${f}: ${what}`);
  }
  const ci = fs.existsSync(path.join(dir, '.github', 'workflows')) ? fs.readdirSync(path.join(dir, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f)) : [];
  if (ci.length) hints.push(`CI: .github/workflows/${ci.join(', ')} (the commands CI runs)`);
  const docs = ['CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md', 'HANDOFF.md', 'docs/'].filter(has);
  if (docs.length) hints.push(`Conventions: ${docs.join(', ')}`);
  return hints;
}

// The user's part, as steps with links. Done steps say so.
function sentrySteps({ conf, job, hook, tok, repo, tokenShared, remote }) {
  const L = sentryLinks(conf);
  const runtime = link('') ? ` (${link(`agents/${ctx.agent.id}/runtime`)})` : '';
  const ask = remote ? 'give the Scheduler' : 'Claude runs';
  const lines = ["What only the user does. Paste no secret in a chat: the trigger's secret goes from Paperclip into Sentry, Sentry's token from Sentry into Paperclip."];
  lines.push(`A. Paperclip${hook.ok || hook.pending ? ' (done)' : ''}: on the job's page${link('') ? ` ${link(`routines/${job.id}`)}` : ''}, add a trigger: "When another app sends a webhook", then "Another app or script". Paperclip shows its Webhook URL and its secret key only now: keep the page open for step B, and don't press "Check connection" yet.`);
  lines.push(`B. Sentry${hook.ok ? ' (done, if Sentry\'s side was saved)' : ''}: ${L.newIntegration} (Settings, Developer Settings, Custom Integrations, Create New Integration, Internal Integration). One integration per repo, since its webhook starts this repo's job:`);
  lines.push(`   - Name: "Paperclip ${repo.split('/').pop()}".`);
  lines.push('   - Webhook URL: the trigger\'s Webhook URL from step A.');
  lines.push('   - Webhook Headers: one line, Authorization: Bearer <the secret key from step A>.');
  lines.push('   - Alert Action: on.');
  lines.push('   - Permissions: Project: Read, Issue & Event: Read & Write; the rest stays No Access.');
  lines.push('   - Webhooks: leave every box unchecked (Issues, Errors, Comments...). A Comments subscription would make the job\'s own comments start new runs.');
  lines.push('   - Save Changes. Then, back on Paperclip\'s page, press "Finish setup" on the trigger.');
  if (tok.ok && tokenShared) lines.push(`C. The token (done): ${tok.text}, and it serves every repo of the Sentry org "${conf.org}" (${tokenShared}). Skip this step.`);
  else {
    lines.push(`C. The token${tok.ok ? ` (${tok.text}: skip this step if it is a token of the Sentry org "${conf.org}"; for another org, run setup again with --token-var ${SENTRY_TOKEN_VAR}_${conf.org.toUpperCase().replace(/[^A-Z0-9]/g, '_')})` : ''}: on the integration's page in Sentry, the Tokens section, not Credentials (its Client ID and Client Secret don't work). Copy the token; if it is masked, press New Token and copy it at once.`);
    lines.push(`   In Paperclip, the Runner's Harness / Runtime page${runtime}: Environment variables, Add variable, name ${conf.tokenVar}, "Organization secret", "Create new secret...", paste the token, keep the version "latest", Save changes. Not "Text value". Every job on this server can read it, which is why it's the integration's narrow token.`);
  }
  lines.push(`D. Sentry alerts: ${L.alerts}: open the alert rule of ${conf.projects.length > 1 ? `each of ${conf.projects.join(', ')}` : `the project ${conf.projects[0]}`} (by default "Send a notification for high priority issues"), Edit Rule, add an action that notifies the integration from step B (listed by its name), keep the email action, Save Rule.`);
  lines.push(`E. Then ${ask} \`sentry check${remote ? ` --repo ${repo}` : ''}\` (one run of the job: about 7 s and $0.06 when there is nothing to fix), then \`sentry test${remote ? ` --repo ${repo}` : ''} --dsn <DSN>\`. The DSN is on ${L.keys(conf.projects[0])}, Client Keys (DSN): a public key that only lets an app send events, so it may be pasted.`);
  return lines;
}

// The repo's other uses of the same token name: one token serves one Sentry org.
function tokenUsers(conf, except) {
  const users = [];
  let added = [];
  try { added = JSON.parse(fs.readFileSync(SETUP, 'utf8')).repos || []; } catch {}
  for (const d of new Set([...added.map((r) => r.dir)].filter(Boolean))) {
    if (path.resolve(d) === path.resolve(except)) continue;
    const c = readJsonFile(path.join(d, SENTRY_SKILL, 'sentry.json'));
    if (c && (c.tokenVar || SENTRY_TOKEN_VAR) === conf.tokenVar) users.push({ dir: d, org: c.org });
  }
  return users;
}

async function sentrySetup() {
  const project = await projectFor(company);
  const repo = repoOf(project);
  let job = await sentryJob(project);
  let created = false;
  const makeJob = async () => {
    if (job) return;
    const taken = arr(await api('GET', `/api/companies/${company.id}/routines`)).some((j) => j.status !== 'archived' && j.title.toLowerCase() === SENTRY_TITLE.toLowerCase());
    job = await newJob(project, { title: taken ? `${SENTRY_TITLE} (${repo.split('/').pop()})` : SENTRY_TITLE, prompt: SENTRY_PROMPT });
    created = true;
  };

  if (cfg.recordedBy) {
    // On Paperclip's server, for an assistant on the user's computer: no clone here, so it writes the files.
    const conf = sentryConf(null);
    await makeJob();
    const hook = hookState(job);
    const tok = await tokenState(conf.tokenVar);
    const skill = `${SENTRY_SKILL}/SKILL.md`;
    const json = JSON.stringify(conf, null, 2);
    const entry = JSON.stringify({ title: job.title, prompt: SENTRY_PROMPT, cron: null, status: 'active', secrets: [conf.tokenVar] });
    out({ job, conf, hook, token: tok }, [
      `Job "${job.title}" on ${repo}: ${created ? 'created' : 'already there'}, started only by Sentry's webhook. ${link(`routines/${job.id}`)}`,
      '',
      "The repo's part, done by the assistant in the repo's clone on the user's computer (this server has none to write to), on its default branch, pulled:",
      `1. mkdir -p ${SENTRY_SKILL}, then: curl -fsSL ${RAW}/sentry-skill.md -o ${skill} && curl -fsSL ${RAW}/sentry-helper.mjs -o ${SENTRY_SKILL}/sentry.mjs`,
      `2. In ${skill}, replace every {{BRANCH}} with the default branch's name. Fill in its "This repo" section from the repo (the commands, the variables the tests read that the Runner's machine also sets: DATABASE_URL, PORT, NODE_ENV, TZ, RAILWAY_*, PAPERCLIP_*; what a push deploys; the files to read first; this repo's own error cases), and delete every "FILL IN".`,
      `3. Write ${SENTRY_SKILL}/sentry.json:`,
      json,
      `4. Merge into .claude/settings.json, keeping what is there: {"attribution": ${JSON.stringify(ATTRIBUTION)}} (no Claude attribution in the Runner's commits and pull requests).`,
      `5. In .claude/jobs.json, add "secrets": ["${conf.tokenVar}"] to the "${job.title}" entry; if it has no such entry yet (the server records the job within 5 minutes), add this one to "jobs": ${entry}`,
      '6. Commit these files alone and push them to the default branch. If a push there deploys the repo, keep .claude/** out of what triggers a deploy first: every job change commits there.',
      '',
      'Server checks now:',
      `- Webhook: ${hook.text}.`,
      `- Token: ${tok.text}.`,
      '',
      ...sentrySteps({ conf, job, hook, tok, repo, remote: true }),
    ].join('\n'));
    return;
  }

  const dir = cloneOf(project);
  if (!dir) die(`${repo} has no clone on this server; add it on step 3 of ${SETUP_PAGE}, then run this again.`);
  const branch = defaultBranch(dir);
  const current = git(dir, 'branch', '--show-current').stdout.trim();
  if (current !== branch) die(`The clone ${dir} is on ${current || 'a detached HEAD'}, not ${branch}: switch it to ${branch} (git switch ${branch}), then run this again. The skill goes on ${branch}, which the Runner pulls.`);
  if (['MERGE_HEAD', 'rebase-merge', 'rebase-apply'].some((f) => fs.existsSync(path.join(dir, '.git', f)))) die(`The clone ${dir} is in the middle of a merge or rebase: finish it first.`);
  git(dir, 'pull', '--ff-only', '--quiet', 'origin', branch);
  const skillDir = path.join(dir, SENTRY_SKILL);
  const confFile = path.join(skillDir, 'sentry.json');
  const conf = sentryConf(readJsonFile(confFile));
  const others = tokenUsers(conf, dir);
  const clash = others.find((u) => u.org && u.org !== conf.org);
  if (clash) die(`${conf.tokenVar} already carries the token of the Sentry org "${clash.org}" (${clash.dir}), and one token serves one org. Run this again with --token-var ${SENTRY_TOKEN_VAR}_${conf.org.toUpperCase().replace(/[^A-Z0-9]/g, '_')}.`);

  // The files: the generic skill and helper, written once (--refresh: the newer generic parts, "This repo" kept).
  const wrote = [];
  fs.mkdirSync(skillDir, { recursive: true });
  const write = (f, text, why) => { if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== text) { fs.writeFileSync(f, text); wrote.push(`${path.relative(dir, f).replace(/\\/g, '/')} (${why})`); } };
  write(confFile, JSON.stringify(conf, null, 2) + '\n', 'settings');
  const skillFile = path.join(skillDir, 'SKILL.md');
  const generic = fs.readFileSync(path.join(HERE, 'sentry-skill.md'), 'utf8').replaceAll('{{BRANCH}}', branch);
  const CUT = '\n## This repo\n';
  if (!fs.existsSync(skillFile)) write(skillFile, generic, 'the skill');
  else if (opts.refresh) {
    const mine = fs.readFileSync(skillFile, 'utf8');
    write(skillFile, mine.includes(CUT) ? generic.slice(0, generic.indexOf(CUT)) + mine.slice(mine.indexOf(CUT)) : generic, 'the skill, generic part refreshed');
  }
  const helperFile = path.join(skillDir, 'sentry.mjs');
  if (!fs.existsSync(helperFile) || opts.refresh) write(helperFile, fs.readFileSync(path.join(HERE, 'sentry-helper.mjs'), 'utf8'), 'the Sentry helper');
  const agent = await api('GET', `/api/agents/${ctx.agent.id}`);
  const runnerVars = Object.keys(agent?.adapterConfig?.env || {});
  const deploy = deployHints(dir);
  const deployLine = `Every job change, and this setup, commits to .claude/ on ${branch} and pushes.${deploy.length ? ` Found: ${deploy.join('; ')}.` : ''} If a push to ${branch} deploys this repo, keep .claude/** out of what triggers a deploy.`;

  const todo = fs.readFileSync(skillFile, 'utf8').split('\n').filter((l) => /FILL IN/.test(l)).length;
  if (todo) {
    const env = envHints(dir, runnerVars);
    out({ wrote, todo }, [
      `${wrote.length ? `Written in ${repo}: ${wrote.join(', ')}.` : `${repo} has the skill already.`} Nothing committed yet.`,
      `Next: fill in "This repo" at the end of ${SENTRY_SKILL}/SKILL.md from the repo (${todo} "FILL IN" line${todo > 1 ? 's' : ''}): short, exact, and delete every "FILL IN". Then run the same command again: it commits, pushes and creates the job.`,
      'What the repo shows:',
      ...repoHints(dir).map((h) => `- ${h}`),
      `- Test environment: the Runner runs the tests with Paperclip's environment (its own DATABASE_URL, PORT, NODE_ENV, TZ, RAILWAY_*, PAPERCLIP_*) and its own variables (${runnerVars.join(', ') || 'none'}). ${env.length ? `This repo reads: ${env.join('; ')}. Say how the tests avoid them (env -u NAME before the test command, or tests that clear the variables their config reads).` : 'The repo reads none of those by name; check its config loader.'}`,
      `- Deploy on push: ${deployLine}`,
    ].join('\n'));
    return;
  }

  // The repo's settings: no Claude attribution in the Runner's commits and pull requests (theirs kept if set).
  const settingsFile = path.join(dir, '.claude', 'settings.json');
  const settings = fs.existsSync(settingsFile) ? readJsonFile(settingsFile) : {};
  if (!settings) die(`${settingsFile} isn't valid JSON: fix it, then run this again.`);
  const merged = { ...settings, attribution: { ...ATTRIBUTION, ...(settings.attribution || {}) } };
  write(settingsFile, JSON.stringify(merged, null, 2) + '\n', 'no Claude attribution');

  // Commit and push the skill and the settings alone.
  const paths = [SENTRY_SKILL, '.claude/settings.json'];
  let commit = 'nothing new to commit';
  let r = git(dir, 'add', '--force', '--', ...paths);
  if (r.status !== 0) die(`git add failed in ${dir}: ${gitError(r)}`);
  const staged = git(dir, 'diff', '--cached', '--quiet', '--', ...paths).status !== 0;
  if (staged) {
    r = git(dir, 'commit', '--quiet', '-m', `fix-sentry-alert: Sentry alerts on ${conf.projects.join(', ')} (org ${conf.org}) open fix pull requests; no Claude attribution in the Runner's commits and PRs`, '--', ...paths);
    if (r.status !== 0) die(`Written, not committed (${gitError(r)}): commit ${paths.join(' and ')} and push, then run this again.`);
    commit = `commit ${git(dir, 'rev-parse', '--short', 'HEAD').stdout.trim()}`;
  }
  // Named explicitly, so a clone whose branch tracks nothing (or something else) still pushes to the main branch.
  const pushMain = () => git(dir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  let p = pushMain();
  if (p.status !== 0) {
    const rb = git(dir, 'pull', '--rebase', '--autostash', '--quiet', 'origin', branch);
    if (rb.status === 0) p = pushMain();
    else git(dir, 'rebase', '--abort');
  }
  if (p.status !== 0) die(`The skill is ${commit === 'nothing new to commit' ? 'committed' : `in ${commit}`}, not pushed (${gitError(p)}): push it, then run this again.`);

  // The job: no schedule, started by Sentry's webhook; its record names the token's variable.
  await makeJob();
  const entry = await entryOf(job);
  const record = await saveRecord(project, `Job "${job.title}" ${created ? 'created' : 'recorded'}: started by Sentry's alerts through a webhook, needs ${conf.tokenVar}`, (jobs) => {
    const had = jobs.find((x) => sameJob(x, job))?.secrets || [];
    return put(job, entry, { secrets: [...new Set([...had, conf.tokenVar])] })(jobs);
  });
  const hook = hookState(job);
  const tok = await tokenState(conf.tokenVar);
  const shared = others.filter((u) => u.org === conf.org).map((u) => path.basename(u.dir));
  out({ job, conf, wrote, hook, token: tok, record }, [
    `${repo}: the fix-sentry-alert skill is on ${branch} (${commit}, pushed${wrote.length ? `, with ${wrote.join(', ')}` : ''}).`,
    `Job "${job.title}": ${created ? 'created' : 'already there'}, no schedule: Sentry's webhook starts it. ${link(`routines/${job.id}`)}`,
    record,
    `Webhook: ${hook.text}.`,
    `Token: ${tok.text}.`,
    `Deploy on push: ${deployLine}`,
    'The first run after this setup loads the new .claude/settings.json only once it has pulled it; `sentry check` makes that run, so later fixes carry no Claude attribution.',
    '',
    ...sentrySteps({ conf, job, hook, tok, repo, tokenShared: shared.length ? `also used by ${shared.join(', ')}` : '' }),
  ].join('\n'));
}

// The setup's state on this server, then (check) one run of the job with its verdict.
async function sentryState() {
  const project = await projectFor(company);
  const job = await sentryJob(project);
  if (!job) die(`No Sentry job on ${repoOf(project)} yet: run sentry setup first (sentry.md).`);
  const dir = cfg.recordedBy ? null : cloneOf(project);
  const conf = dir ? readJsonFile(path.join(dir, SENTRY_SKILL, 'sentry.json')) : null;
  const tokenVar = conf?.tokenVar || opts['token-var'] || SENTRY_TOKEN_VAR;
  const lines = [`Job "${job.title}" on ${repoOf(project)} (${job.status}): ${scheduleText(job)}. ${link(`routines/${job.id}`)}`];
  if (dir) {
    const branch = defaultBranch(dir);
    git(dir, 'fetch', '--quiet', 'origin', branch);
    const pushed = git(dir, 'ls-tree', '-r', '--name-only', `origin/${branch}`, '--', SENTRY_SKILL).stdout.split('\n').filter(Boolean).map((f) => path.basename(f));
    const missing = ['SKILL.md', 'sentry.mjs', 'sentry.json'].filter((f) => !pushed.includes(f));
    lines.push(`Repo: ${missing.length ? `${missing.join(', ')} not on origin/${branch} yet: run sentry setup again` : `the skill is on origin/${branch}`}${conf ? `; Sentry org ${conf.org}, project ${[conf.projects].flat().join(', ')}` : ''}.`);
  }
  const hook = hookState(job);
  const tok = await tokenState(tokenVar);
  lines.push(`Webhook: ${hook.text}.`, `Token: ${tok.text}.`);
  return { project, job, conf, tokenVar, hook, tok, lines };
}

async function sentryCheck() {
  const st = await sentryState();
  const { job, tokenVar, tok } = st;
  const lines = [...st.lines];
  if (tok.missing || job.status !== 'active') {
    lines.push(`Not running the job: ${tok.missing ? `${tokenVar} isn't on the Runner yet, so the run would only stop at that (step C of sentry setup's steps)` : `it is ${job.status}; resume it first (resume "${job.title}")`}.`);
    out(st, lines.join('\n'));
    return;
  }
  if (!opts.json) console.log(`${lines.join('\n')}\nRunning "${job.title}" once and waiting for it...`);
  const r = await api('POST', `/api/routines/${job.id}/run`, { source: 'manual' });
  const finished = await waitRun(job, r?.id, Date.now() + 9 * 60e3);
  const { res } = await showLog(job, { runId: r?.id });
  const text = `${res.summary || ''}\n${(res.log || []).join('\n')}`;
  const status = res.task?.status;
  const verdict = !finished ? `Still running after 9 minutes: read it later with: log "${job.title}"`
    : status === 'done' ? `Verdict: Sentry accepted ${tokenVar}; the job works. This run also brought the repo's settings to the Runner's checkout, so later fixes carry no Claude attribution.`
    : /HTTP 401/.test(text) ? `Verdict: Sentry refused ${tokenVar} (401). The secret holds something else than the integration's token, most often its Client Secret: the user copies the token from the integration's Tokens section in Sentry (New Token if masked) and puts it in Paperclip's Company Settings, Secrets, the secret, "Update value". Then: sentry check`
    : /HTTP 403/.test(text) ? 'Verdict: Sentry refused the token for a project (403): the integration needs Project: Read and Issue & Event: Read & Write.'
    : /is not set/.test(text) ? `Verdict: the Runner's run didn't get ${tokenVar}: check its binding on the Runner's Harness / Runtime page (step C).`
    : status === 'blocked' ? `Verdict: the run stopped: ${oneLine(res.summary, 400)}`
    : `Verdict: the run ended without its task closed (${status || r?.status || '?'}): read its log above.`;
  console.log(verdict);
}

function parseDsn(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  const parts = u.pathname.split('/').filter(Boolean);
  const projectId = parts.pop();
  if (!u.username || !projectId || !/^\d+$/.test(projectId)) return null;
  return { endpoint: `${u.protocol}//${u.host}${parts.length ? `/${parts.join('/')}` : ''}/api/${projectId}/envelope/`, key: u.username, projectId, host: u.host, raw: String(raw).trim() };
}

async function sentryTest() {
  const st = await sentryState();
  const { project, job, conf, hook } = st;
  const dsn = parseDsn(opts.dsn);
  if (!dsn) die(`Give the project's DSN: sentry test --dsn <DSN>.${conf ? ` It's on ${sentryLinks(conf).keys([conf.projects].flat()[0])}` : ' It\'s in Sentry, Project Settings'}, Client Keys (DSN): a public key that only lets an app send events.`);
  if (hook.missing) die(`${st.lines.join('\n')}\nNot sending: nothing would start the job. Add the webhook trigger first (step A of sentry setup's steps).`);
  if (job.status !== 'active') die(`"${job.title}" is ${job.status}: resume it first.`);
  const before = new Set((await jobRuns(job, 20)).map((x) => x.id));
  const lastCall = hook.delivery?.receivedAt || '';
  const eventId = crypto.randomUUID().replaceAll('-', '');
  const now = Date.now();
  // A new issue each time (its own fingerprint), at error level: Sentry rates it high priority, so the default alert
  // rule fires. The skill's triage table knows it: a comment, no code.
  const event = {
    event_id: eventId,
    timestamp: now / 1000,
    platform: 'node',
    level: 'error',
    logger: 'scheduled-jobs',
    ...(opts.environment ? { environment: String(opts.environment) } : {}),
    fingerprint: ['fix-sentry-alert-test', eventId],
    exception: { values: [{ type: 'FixSentryAlertTest', value: `Test event sent by the scheduled-jobs skill's "sentry test" at ${when(now)}: nothing is broken. The "${job.title}" job comments on it and changes no code.` }] },
    tags: { fix_sentry_alert_test: 'yes' },
    extra: { sentBy: 'jobs.mjs sentry test', job: job.title, repo: repoOf(project) },
  };
  const body = `${JSON.stringify({ event_id: eventId, sent_at: new Date(now).toISOString(), dsn: dsn.raw })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}\n`;
  let res;
  try {
    res = await fetch(dsn.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${dsn.key}, sentry_client=paperclip-cloudcli-sentry-test/1.0` },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) { die(`Sentry at ${dsn.host} did not answer (${e.cause?.code || e.message}).`); }
  if (!res.ok) die(`Sentry refused the test event (HTTP ${res.status}${res.status === 401 || res.status === 403 ? ': the DSN is wrong or its key is disabled' : res.status === 429 ? ': rate limit or quota reached' : ''}). ${(await res.text()).slice(0, 200)}`);
  const lines = [...st.lines, `Sentry accepted the test event ${eventId} (project ${dsn.projectId}).${conf ? ` Its issue: ${sentryLinks(conf).testIssues}` : ''}`];
  if (!opts.json) { console.log(lines.join('\n')); lines.length = 0; }
  if (!opts.json) console.log('Waiting for Sentry\'s alert to call Paperclip (usually about 20 seconds)...');

  // 1. Sentry's call: a new run of the job, or a call Paperclip refused or took as a setup test.
  const until = now + 9 * 60e3;
  let run = null;
  let note = '';
  while (!run && !note && Date.now() < Math.min(until, now + 4 * 60e3)) {
    await new Promise((r) => setTimeout(r, 5000));
    run = (await jobRuns(job, 20)).find((x) => !before.has(x.id) && (x.source === 'webhook' || !x.source)) || null;
    if (run) break;
    const d = hookState(await api('GET', `/api/routines/${job.id}`)).delivery;
    if (d?.receivedAt && d.receivedAt !== lastCall) {
      if (d.status === 'rejected') note = 'Paperclip refused Sentry\'s call: the integration\'s Webhook Headers line must be "Authorization: Bearer <the trigger\'s secret key>". If the key is lost, the user replaces it on the trigger ("Edit webhook", "Replace key") and puts the new one in Sentry.';
      else if (d.test) note = 'Paperclip received Sentry\'s call as a setup test, so the job didn\'t run: the user presses "Finish setup" on the trigger, then run sentry test again.';
    }
  }
  if (!run) {
    lines.push(note || 'Sentry has not called Paperclip in 4 minutes. Check, in this order: the alert rule has the integration\'s action (step D) and the event matched it (the issue\'s page in Sentry shows the alert); the integration\'s Alert Action is on and its Webhook URL is the trigger\'s (step B). Then run sentry test again.');
    out({ eventId }, lines.join('\n'));
    return;
  }
  lines.push(`Sentry's alert started run ${String(run.id).slice(0, 8)} at ${when(run.triggeredAt || run.createdAt)} (${run.status}).`);
  if (/skip|coalesc/i.test(run.status || '')) {
    lines.push('That run was skipped: another run of the job was still working. It looks at Sentry again before it closes, so it picks the test event up; read it with: log "' + job.title + '"');
    out({ eventId, run }, lines.join('\n'));
    return;
  }
  if (!opts.json) { console.log(lines.join('\n')); lines.length = 0; console.log('Waiting for the Runner to handle it...'); }
  // 2. The Runner's run: it should comment on the test issue and close its task.
  const finished = await waitRun(job, run.id, until);
  const { res: got } = await showLog(job, { runId: run.id });
  const text = `${got.summary || ''}\n${(got.log || []).join('\n')}`;
  const status = got.task?.status;
  console.log(!finished ? `Still running after 9 minutes: read it later with: log "${job.title}"`
    : status === 'done' && /test|FixSentryAlertTest/i.test(text) ? 'Verdict: it works end to end: Sentry alerted, the webhook started the job, and the Runner commented on the test issue and closed its task. The user can resolve or delete the test issue in Sentry.'
    : status === 'done' ? 'Verdict: the run finished, but its summary doesn\'t mention the test event; check the test issue in Sentry for the job\'s comment.'
    : /HTTP 401/.test(text) ? `Verdict: the webhook works, but Sentry refused the token: see sentry check's 401 advice (the integration's token, not its Client Secret, in Company Settings, Secrets, "Update value").`
    : `Verdict: the webhook works; the run ended ${status || '?'}: ${oneLine(got.summary, 400)}`);
}

const projectById = async (id) => (id ? (await projects(company, true)).find((p) => p.id === id) || null : null);
const reposToCheck = async () => (opts.repo ? [await projectFor(company)] : (await projects(company)).filter((p) => projectRepos(p).length));

const ctx = await context(cmd === 'create' && opts.agent ? opts.agent : 'Runner');
const { company } = ctx;
PREFIX = company.issuePrefix || '';

switch (cmd) {
  case 'repos': {
    const connected = (await projects(company)).filter((p) => projectRepos(p).length);
    const rows = connected.map((p) => `${repoOf(p)}  ${projectRepos(p)[0].repoUrl}  (project "${p.name}")`);
    out(connected.map((p) => ({ repo: repoOf(p), url: projectRepos(p)[0].repoUrl, project: p.name, projectId: p.id })),
      `${rows.length ? `Connected repos (a job runs a skill from one of them):\n${rows.join('\n')}` : 'No repo is connected yet, so no job can be made.'}\nAnother repo is connected on step 3 of ${SETUP_PAGE}.`);
    break;
  }
  case 'list': {
    const jobs = await routines(company);
    const byId = new Map((await projects(company, true)).map((p) => [p.id, p]));
    const full = (await Promise.all(jobs.map((j) => api('GET', `/api/routines/${j.id}`)))).map((j) => ({ ...j, repo: repoOf(byId.get(j.projectId)) }));
    const rows = [];
    for (const j of full) {
      const last = (await jobRuns(j, 1))[0];
      const next = schedules(j).map((t) => t.nextRunAt).filter(Boolean).sort()[0];
      rows.push(`${j.id.slice(0, 8)}  ${j.title}  [${j.status}]  repo: ${j.repo}  ${scheduleText(j)}  next: ${j.status === 'active' ? when(next) : '-'}  last: ${last ? `${when(last.triggeredAt || last.createdAt)} ${last.status}` : '-'}\n          ${String(j.description || '').split('\n')[0].slice(0, 160)}\n          ${link(`routines/${j.id}`)}`);
    }
    // Where the repos' records and Paperclip disagree: a new server (jobs only in a record) or dashboard edits.
    const notes = [];
    for (const p of await projects(company)) {
      const dir = cloneOf(p);
      const rec = dir ? readRecord(dir) : { jobs: null };
      if (rec.error) { notes.push(`${rec.error}.`); continue; }
      const live = full.filter((j) => j.projectId === p.id && j.status !== 'archived');
      const only = (rec.jobs || []).filter((e) => !live.some((j) => sameJob(e, j)));
      const stale = [];
      for (const j of live) {
        const e = (rec.jobs || []).find((x) => sameJob(x, j));
        if (!e || JSON.stringify(e) !== JSON.stringify(withSecrets(await entryOf(j), e.secrets))) stale.push(j.title);
        const lacking = await missingSecrets(j, e?.secrets);
        if (lacking) notes.push(lacking);
      }
      if (only.length) notes.push(`${repoOf(p)}'s ${RECORD} lists jobs Paperclip doesn't have: ${only.map(describe).join('; ')}. Recreate them with: restore`);
      if (dir && stale.length) notes.push(`Not recorded as they are now in ${repoOf(p)}'s ${RECORD}: ${stale.map((t) => `"${t}"`).join(', ')}. Record them with: sync`);
    }
    const text = rows.length ? rows.join('\n') : 'No jobs yet. Create one: create "<title>" --prompt "Run the <skill> skill." --cron "0 9 * * *" --tz <zone>';
    out(full, [text, ...notes].join('\n'));
    break;
  }
  case 'create': {
    const title = args[0];
    if (!title || !opts.prompt) die('Usage: create "<title>" --prompt "Run the <skill> skill." [--cron "0 9 * * *"] [--tz Europe/Paris] [--paused]');
    const project = await projectFor(company);
    const full = await newJob(project, { title, prompt: opts.prompt, schedules: opts.cron ? [{ cron: opts.cron, timezone: opts.tz }] : [], status: opts.paused ? 'paused' : 'active' });
    const record = await saveRecord(project, `Job "${full.title}" created: ${scheduleText(full)}, ${full.status}${SECRETS?.length ? `, needs ${SECRETS.join(', ')}` : ''}`, put(full, await entryOf(full), { secrets: SECRETS }));
    const lacking = await missingSecrets(full, SECRETS);
    out({ ...full, repo: repoOf(project), record }, `Created job ${full.id.slice(0, 8)} "${full.title}" for ${ctx.agent.name} in project "${project.name}" (${projectRepos(project).length ? `repo ${repoOf(project)}` : 'no repo yet'}): ${scheduleText(full)}, ${full.status}. Test it: run "${full.title}" --wait. ${link(`routines/${full.id}`)}\n${record}${lacking ? `\n${lacking}` : ''}`);
    break;
  }
  case 'update': {
    const job = await findJob(company, args[0]);
    const patch = {};
    if (opts.title) patch.title = opts.title;
    if (opts.prompt) patch.description = opts.prompt;
    const moved = opts.repo ? await projectFor(company) : null;
    if (moved?.id === job.projectId) die(`"${job.title}" is already on ${repoOf(moved)}.`);
    if (moved) patch.projectId = moved.id;
    // --agent hands the job to another agent (Runner or Codex); the record keeps which.
    const handed = opts.agent ? arr(await api('GET', `/api/companies/${company.id}/agents`))
      .find((a) => a.name.toLowerCase() === String(opts.agent).toLowerCase() && a.status !== 'terminated') : null;
    if (opts.agent && !handed) die(noAgent(opts.agent));
    if (handed && handed.id !== job.assigneeAgentId) patch.assigneeAgentId = handed.id;
    if (Object.keys(patch).length) await api('PATCH', `/api/routines/${job.id}`, patch);
    if (opts.cron || opts.tz) await setSchedule(job, opts.cron, opts.tz);
    const full = await api('GET', `/api/routines/${job.id}`);
    const changes = [
      opts.title && full.title !== job.title ? `renamed from "${job.title}"` : '',
      opts.prompt ? 'new prompt' : '',
      patch.assigneeAgentId ? `run by ${handed.name}` : '',
      opts.cron || opts.tz ? `schedule ${scheduleText(full)}` : '',
      SECRETS ? (SECRETS.length ? `needs ${SECRETS.join(', ')}` : 'needs no secrets') : '',
    ].filter(Boolean).join(', ');
    const records = [];
    if (moved) {
      const from = await projectById(job.projectId);
      let carried; // the job's secrets, from the record it leaves
      if (from) records.push(await saveRecord(from, `Job "${job.title}" moved to ${repoOf(moved)}`, (jobs) => { carried = jobs.find((x) => sameJob(x, job))?.secrets; return drop(job)(jobs); }));
      records.push(await saveRecord(moved, `Job "${full.title}" moved here from ${from ? repoOf(from) : 'no repo'}${changes ? `: ${changes}` : ''}`, put(full, await entryOf(full), { oldTitle: job.title, secrets: SECRETS ?? carried })));
    } else {
      records.push(await saveRecord(await projectById(full.projectId), `Job "${full.title}" changed: ${changes || 'recorded again'}`, put(full, await entryOf(full), { oldTitle: job.title, secrets: SECRETS })));
    }
    const lacking = await missingSecrets(full, SECRETS);
    out({ ...full, record: records }, `Updated "${full.title}": ${scheduleText(full)}, ${full.status}${moved ? `, repo ${repoOf(moved)}` : ''}${handed ? `, run by ${handed.name}` : ''}\n${records.join('\n')}${lacking ? `\n${lacking}` : ''}`);
    break;
  }
  case 'pause':
  case 'resume':
  case 'archive': {
    const job = await findJob(company, args[0]);
    const status = { pause: 'paused', resume: 'active', archive: 'archived' }[cmd];
    await api('PATCH', `/api/routines/${job.id}`, { status });
    const full = await api('GET', `/api/routines/${job.id}`);
    const record = await saveRecord(await projectById(full.projectId), `Job "${full.title}" ${status}`, status === 'archived' ? drop(full) : put(full, await entryOf(full)));
    out({ ...full, record }, `"${job.title}" is ${status}\n${record}`);
    break;
  }
  case 'sync': {
    const lines = [];
    for (const p of await reposToCheck()) {
      const all = await projectJobs(p, true);
      const live = all.filter((j) => j.status !== 'archived');
      const archived = all.filter((j) => j.status === 'archived');
      const entries = await Promise.all(live.map(entryOf));
      let only = [];
      lines.push(await saveRecord(p, 'Jobs recorded as they are in Paperclip', (jobs) => {
        // Archived jobs leave the record; jobs Paperclip doesn't have (a new server) stay, for restore.
        let next = jobs.filter((x) => live.some((j) => sameJob(x, j)) || !archived.some((j) => sameJob(x, j)));
        live.forEach((j, i) => { next = put(j, entries[i])(next); });
        only = next.filter((x) => !live.some((j) => sameJob(x, j)));
        return next;
      }));
      if (only.length) lines.push(`  Only in the record, not in Paperclip: ${only.map(describe).join('; ')}. Recreate with: restore --repo ${repoOf(p)}; or, if no longer wanted, remove ${only.length > 1 ? 'them' : 'it'} from the file and commit.`);
    }
    out(lines, lines.join('\n') || 'No repo is connected.');
    break;
  }
  case 'restore': {
    const lines = [];
    const agents = arr(await api('GET', `/api/companies/${company.id}/agents`)).filter((a) => a.status !== 'terminated');
    for (const p of await reposToCheck()) {
      const dir = cloneOf(p);
      if (!dir) { lines.push(`${repoOf(p)}: no clone on this server.`); continue; }
      git(dir, 'pull', '--ff-only', '--quiet');
      const rec = readRecord(dir);
      if (rec.error) { lines.push(`${rec.error}.`); continue; }
      if (!rec.jobs?.length) { lines.push(`${repoOf(p)}: no jobs recorded.`); continue; }
      const all = await projectJobs(p, true);
      const live = all.filter((j) => j.status !== 'archived');
      const todo = [];
      for (const e of rec.jobs.filter((x) => !live.some((j) => sameJob(x, j)))) {
        const archived = all.find((j) => j.status === 'archived' && j.id === e.paperclipId);
        const agent = e.agent ? agents.find((a) => a.name.toLowerCase() === String(e.agent).toLowerCase()) : ctx.agent;
        if (archived) lines.push(`${repoOf(p)}: "${e.title}" was archived in Paperclip's dashboard; skipped. Run sync to drop it from the record.`);
        else if (!e.title || !e.prompt) lines.push(`${repoOf(p)}: an entry without a title or prompt; skipped.`);
        else if (!agent) lines.push(`${repoOf(p)}: "${e.title}" is for the agent "${e.agent}", which Paperclip doesn't have; skipped.${/^codex$/i.test(String(e.agent)) ? ` Connect Codex in the "Optional: Codex" card of ${SETUP_PAGE}, then restore again.` : ''}`);
        else todo.push({ e, agent });
      }
      if (!todo.length) { lines.push(`${repoOf(p)}: nothing to recreate (${rec.jobs.length} recorded).`); continue; }
      if (!opts.yes) { lines.push(`${repoOf(p)}: would recreate ${todo.map(({ e }) => describe(e)).join('; ')}. Run again with --yes to do it.`); continue; }
      const made = [];
      for (const { e, agent } of todo) {
        made.push(await newJob(p, { title: e.title, prompt: e.prompt, schedules: e.schedules || (e.cron ? [e] : []), status: e.status === 'paused' ? 'paused' : 'active', agentId: agent.id }));
      }
      const entries = await Promise.all(made.map(entryOf));
      lines.push(`${repoOf(p)}: recreated ${made.map((j) => `"${j.title}" (${scheduleText(j)}, ${j.status})`).join('; ')}.`);
      for (const [i, j] of made.entries()) {
        const lacking = await missingSecrets(j, todo[i].e.secrets);
        if (lacking) lines.push(lacking);
        // A webhook trigger can't be recreated with its old address and secret, and its secret is shown only to the
        // user: they add it again and give the sender the new pair.
        if (todo[i].e.webhook) lines.push(`"${j.title}" was started by another app's webhook: the user adds the trigger again on its page${link('') ? ` (${link(`routines/${j.id}`)})` : ''}: "When another app sends a webhook", "Another app or script", then gives the sender its new URL and secret, which Paperclip shows only then.${/fix-sentry-alert/.test(j.description || '') ? ' For Sentry: the integration\'s Webhook URL and its "Authorization: Bearer <secret>" header (sentry.md in the scheduled-jobs skill), then run: sentry check' : ''}`);
      }
      lines.push(await saveRecord(p, `Jobs recreated in Paperclip: ${made.map((j) => `"${j.title}"`).join(', ')}`, (jobs) => made.reduce((next, j, i) => put(j, entries[i])(next), jobs)));
    }
    out(lines, lines.join('\n') || 'No repo is connected.');
    break;
  }
  case 'watch': {
    // Run by the server every 5 minutes (CloudCLI's start), so the rules hold however a job was made: in Paperclip's
    // dashboard, by an assistant through Paperclip's MCP server (the Scheduler agent), or with this script.
    // 1. A job seen for the first time gets no overlap and no backlog, as `create` sets them; a policy changed later
    //    in the dashboard is left as the user set it.
    // 2. Each repo's record gets this server's jobs as they are, in the format the other commands write. An entry of
    //    the same title recorded by another server (a job recreated here, as `restore` does) is taken over once per
    //    job; if that server takes it back, it is left to it, so two servers never rewrite each other every round.
    //    A clone that isn't on its default branch, or is in a merge or rebase, waits; nothing is pulled unless the
    //    record must change. Prints only what changed.
    const STATE = path.join(path.dirname(CONFIG), 'watch.json');
    let state = {};
    try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
    const seen = new Set(state.policies || []);
    const lines = [];
    for (const j of arr(await api('GET', `/api/companies/${company.id}/routines`))) {
      if (seen.has(j.id) || j.status === 'archived') continue;
      if (j.concurrencyPolicy !== 'skip_if_active' || j.catchUpPolicy !== 'skip_missed') {
        await api('PATCH', `/api/routines/${j.id}`, { concurrencyPolicy: 'skip_if_active', catchUpPolicy: 'skip_missed' });
        lines.push(`"${j.title}": no overlap and no backlog set (made outside the scheduled-jobs script)`);
      }
      seen.add(j.id);
    }
    if (seen.size !== (state.policies || []).length) {
      fs.writeFileSync(STATE, JSON.stringify({ ...state, policies: [...seen] }, null, 2) + '\n', { mode: 0o600 });
    }
    const title = (x) => String(x?.title || '').toLowerCase();
    const claimed = new Set(state.claimed || []);
    const claiming = new Set();
    for (const p of await projects(company)) {
      if (!projectRepos(p).length) continue;
      const dir = cloneOf(p);
      if (!dir) continue;
      const all = await projectJobs(p, true);
      const live = all.filter((j) => j.status !== 'archived');
      const archived = all.filter((j) => j.status === 'archived');
      const entries = await Promise.all(live.map(entryOf));
      const edit = (jobs) => {
        let next = jobs.filter((x) => !(x.paperclipId && archived.some((j) => j.id === x.paperclipId)));
        live.forEach((j, i) => {
          let k = next.findIndex((x) => x.paperclipId === j.id);
          if (k < 0) {
            const other = next.findIndex((x) => x.paperclipId && title(x) === title(j));
            if (other >= 0 && claimed.has(j.id)) return; // taken back by another server: left to it
            if (other >= 0) { k = other; claiming.add(j.id); }
          }
          if (k < 0) k = next.findIndex((x) => !x.paperclipId && title(x) === title(j));
          const entry = withSecrets(entries[i], next[k]?.secrets);
          next = k < 0 ? [...next, entry] : next.map((x, n) => (n === k ? entry : x));
        });
        return next;
      };
      const rec = readRecord(dir);
      if (rec.error) continue; // `list` reports it
      if (!rec.jobs && !live.length) continue;
      if (rec.jobs && JSON.stringify(edit(rec.jobs)) === JSON.stringify(rec.jobs)) continue;
      const g = path.join(dir, '.git');
      const branch = git(dir, 'branch', '--show-current').stdout.trim();
      const main = git(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').stdout.trim().replace(/^origin\//, '');
      const busy = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD'].some((f) => fs.existsSync(path.join(g, f)))
        ? 'is in the middle of a merge or rebase' : main && branch !== main ? `is on ${branch || 'a detached HEAD'}, not ${main}` : '';
      if (busy) { lines.push(`${repoOf(p)}'s ${RECORD} waits: the clone ${dir} ${busy}. Run sync there once it is back.`); continue; }
      const saved = await saveRecord(p, 'Jobs recorded as they are in Paperclip (made or changed outside the scheduled-jobs script)', edit);
      lines.push(saved);
      if (claiming.size && /^Recorded in/.test(saved)) {
        lines.push(`  It now records ${live.filter((j) => claiming.has(j.id)).map((j) => `"${j.title}"`).join(', ')} as this server's job, in place of another server's entry of the same title.`);
        for (const id of claiming) claimed.add(id);
        claiming.clear();
        let cur = {};
        try { cur = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
        fs.writeFileSync(STATE, JSON.stringify({ ...cur, claimed: [...claimed] }, null, 2) + '\n', { mode: 0o600 });
      }
    }
    if (lines.length) out(lines, lines.join('\n'));
    break;
  }
  case 'run': {
    const job = await findJob(company, args[0]);
    const r = await api('POST', `/api/routines/${job.id}/run`, { source: 'manual' });
    if (!opts.wait) {
      out(r, `Started "${job.title}": run ${String(r?.id || '').slice(0, 8)} ${r?.status || ''}. Read it with: log "${job.title}"`);
      break;
    }
    if (!opts.json) console.log(`Started "${job.title}", waiting for it to finish...`);
    // Under the 10 minutes a Claude Code command may take.
    const finished = await waitRun(job, r?.id, Date.now() + 9 * 60e3);
    if (!finished && !opts.json) console.log(`Still running after 9 minutes; the log so far (read the rest later with: log "${job.title}"):`);
    await showLog(job, { runId: r?.id });
    break;
  }
  case 'runs': {
    const job = await findJob(company, args[0]);
    const runs = await jobRuns(job, Number(opts.limit || 10));
    out(runs, runs.length ? runs.map((r, i) => `${i + 1}. ${when(r.triggeredAt || r.createdAt)}  ${r.status}  ${r.source || ''}${r.failureReason ? `  (${r.failureReason})` : ''}`).join('\n') : 'No runs yet.');
    break;
  }
  case 'log': {
    await showLog(await findJob(company, args[0]));
    break;
  }
  case 'sentry': {
    const sub = args[0];
    if (sub === 'setup') await sentrySetup();
    else if (sub === 'check') await sentryCheck();
    else if (sub === 'test') await sentryTest();
    else die('Usage: sentry setup --org <slug> --project <slug> [--token-var NAME] [--sentry-url URL] [--repo <name>] [--refresh] | sentry check [--repo <name>] | sentry test --dsn <DSN> [--environment <env>] [--repo <name>]. sentry.md in this skill says how to use them.');
    break;
  }
  case 'connectors': {
    // What Paperclip already has for an outside service a job needs (connectors.md says how to choose). Read-only.
    const q = args.join(' ').trim().toLowerCase();
    const hit = (...xs) => !q || xs.flat().some((x) => String(x || '').toLowerCase().includes(q));
    const how = (m) => (m.purpose === 'channel' ? 'channel (people reach one agent through it, and it answers there)'
      : m.purpose === 'ai' ? 'AI model sign-in' : `tools for agents (${m.transport})`);
    const apps = arr((await api('GET', `/api/companies/${company.id}/tools/gallery`, undefined, { soft: true }))?.apps)
      .filter((a) => hit(a.slug, a.name, a.description, a.categories) && (q || !(a.methods || []).every((m) => m.purpose === 'ai')));
    const conns = arr((await api('GET', `/api/companies/${company.id}/tools/connections`, undefined, { soft: true }))?.connections)
      .filter((c) => hit(c.name, c.uid, c.config?.sourceTemplateKey));
    const plugins = arr(await api('GET', '/api/plugins', undefined, { soft: true }));
    const tools = arr(await api('GET', '/api/plugins/tools', undefined, { soft: true }));
    const lines = [`Paperclip apps${q ? ` for "${q}"` : ''}: ${apps.length || 'none'}`];
    for (const a of apps) lines.push(`  ${a.name} (${a.slug}): ${[...new Set((a.methods || []).map(how))].join('; ')}. ${a.description || ''}`);
    lines.push(`Connections set up${q ? ` for "${q}"` : ''}: ${conns.length || 'none'}`);
    for (const c of conns) lines.push(`  ${c.name} (${c.transport || '?'}, ${c.status || '?'}${c.enabled === false ? ', off' : ''})`);
    lines.push(`Plugins installed: ${plugins.length || 'none'}`);
    for (const p of plugins) {
      const own = tools.filter((t) => t.pluginId === p.id || String(t.name || '').startsWith(`${p.pluginKey}:`));
      lines.push(`  ${p.manifestJson?.displayName || p.pluginKey || p.packageName} ${p.version || ''} [${p.status}]${own.length ? `, tools: ${own.map((t) => t.name).join(', ')}` : ''}`);
    }
    if (cfg.publicUrl) lines.push(`Apps page: ${link('apps')} (your own MCP server: ${link('apps/byo')}). Plugins: ${link('company/settings/instance/plugins')}`);
    // What others published for the service: Paperclip plugins on npm and servers in the official MCP registry.
    // Leads, not recommendations: connectors.md says what to check before suggesting one.
    let npm = null;
    let mcps = null;
    if (q) {
      const get = async (u) => {
        try { const r = await fetch(u, { signal: AbortSignal.timeout(15000) }); return r.ok ? await r.json() : null; } catch { return null; }
      };
      const found = await get(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(`paperclip plugin ${q}`)}&size=25`);
      npm = found && arr(found.objects).map((o) => o.package).filter((p) => /paperclip/i.test(p.name) && hit(p.name, p.description, p.keywords));
      const reg = await get(`https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent(q)}&version=latest&limit=10`);
      mcps = reg && arr(reg.servers).map((s) => s.server).filter(Boolean);
      const about = (t) => (String(t || '').startsWith('[![') ? '' : String(t || '').slice(0, 120));
      lines.push(`Paperclip plugins on npm for "${q}": ${npm ? npm.length || 'none' : 'npm did not answer'}`);
      for (const p of npm || []) lines.push(`  ${p.name} ${p.version} (${String(p.date || '').slice(0, 10)}): ${about(p.description)} ${p.links?.repository || p.links?.npm || ''}`);
      lines.push(`MCP servers in the MCP registry for "${q}": ${mcps ? mcps.length || 'none' : 'the registry did not answer'}`);
      for (const s of mcps || []) {
        const where = s.remotes?.[0]?.url ? `hosted at ${s.remotes[0].url}` : s.packages?.[0] ? `${s.packages[0].registryType} package ${s.packages[0].identifier}` : '';
        lines.push(`  ${s.name}: ${about(s.title || s.description)}${where ? `, ${where}` : ''} ${s.repository?.url || ''}`);
      }
      if (npm?.length || mcps?.length) lines.push('Check one before suggesting it: fit, our Paperclip version, upkeep, and what it can reach (connectors.md).');
    }
    if (q && !apps.length && !conns.length && !plugins.length && !npm?.length && !mcps?.length) lines.push(`Nothing for "${q}" yet: weigh an inline call in the skill against a custom connector (connectors.md in this skill).`);
    out({ apps, connections: conns, plugins, tools, npm, mcpRegistry: mcps }, lines.join('\n'));
    break;
  }
  default:
    die(USAGE);
}
