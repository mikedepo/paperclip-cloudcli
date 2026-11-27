// AvgSoft's Paperclip + CloudCLI template: the wiring on the Paperclip service, run in the background at every start.
// 1. Clones REPO_URL into /paperclip/repos/<name> (once) and, when the repo has .claude/memory/, points Claude Code's
//    auto memory at it in the clone's .claude/settings.local.json (memory-sync.mjs keeps the machine-wide setting).
// 2. Signs in as the admin from the deploy form (the login comes on stdin, never in the environment). When
//    ADMIN_PASSWORD changed in Variables, sets it as the account's password (checked by signing in; put back if that
//    fails) and signs every browser out, as CloudCLI does. Then makes sure its own board API key exists (in
//    /paperclip/.bundle/wiring.json, mode 600) and works with it. With ADMIN_PASSWORD empty, as it can be after the
//    first start (the user deletes or seals it in Railway), the stored key does it all.
// 3. Makes sure the company "Jobs", a project for REPO_URL's repo (one project per repo, as CloudCLI's /setup adds
//    them) and the "Runner" agent exist, keeps the Runner on the repo and its instructions current, and stores
//    GH_TOKEN as the company secret GITHUB_TOKEN. Never renames a project or changes one that holds another repo.
//    The optional "Codex" agent, once CloudCLI's /setup page has created it, is kept the same way (never created here).
// 4. Turns on Paperclip's MCP server for assistants on people's own computers (the instance setting "Assistant
//    connections (MCP)", off by default), and keeps the "Scheduler" agent that manages the jobs for them: Paperclip's
//    MCP has no tools for routines, so an assistant gives the Scheduler a task with a scheduled-jobs command
//    (scheduler.mjs runs it, no AI). Its board API key is in /paperclip/.bundle/scheduled-jobs.json (mode 600).
// Idempotent: the IDs it created are kept in /paperclip/.bundle/state.json. Never prints the password or a token.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const log = (m) => console.log(`[wiring] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME = process.env.PAPERCLIP_HOME || '/paperclip';
const STATE_FILE = path.join(HOME, '.bundle', 'state.json');
const RUNNER_MD = fs.readFileSync(new URL('./runner.md', import.meta.url), 'utf8');
const CODEX_MD = fs.readFileSync(new URL('./codex.md', import.meta.url), 'utf8');
const COMPANY = 'Jobs';
// The company's name carries a pointer for assistants connected through Paperclip's MCP server: its first call,
// paperclip_connection, returns the company's name (not its description), and its tools have nothing named "routine"
// or "job". A company still called "Jobs" (the template's name before) is renamed; another name the user chose stays.
const COMPANY_NAME = 'Jobs (routines: give tasks to the Scheduler agent)';
const COMPANY_ABOUT = "Scheduled jobs (Paperclip routines), run by the Runner agent. To create or change them, give tasks to the Scheduler agent; paperclip_list_agents describes it.";
const AGENT = 'Runner';
const CODEX = 'Codex';
const SCHEDULER = 'Scheduler';
const SCHEDULER_MJS = new URL('./scheduler.mjs', import.meta.url).pathname;
const JOBS_CONFIG = path.join(HOME, '.bundle', 'scheduled-jobs.json');
// The wiring's own board API key: what lets every start after the first run without ADMIN_PASSWORD.
const WIRING_KEY = path.join(HOME, '.bundle', 'wiring.json');
const WIRING_KEY_NAME = 'Template wiring (Paperclip start)';
const NEEDS_PASSWORD = "set ADMIN_PASSWORD in Paperclip's Variables and redeploy";
const MANUAL = 'https://docs-production-3003.up.railway.app';
// What an assistant connected through Paperclip's MCP server reads about each agent (paperclip_list_agents returns
// the capabilities): how to manage jobs, and our conventions for them.
const RUNNER_ABOUT = 'Runs the repo skill each scheduled job names, then closes its task. Also does one-off requests: a task whose description says what to do once. Jobs are created and changed through the Scheduler agent.';
const SCHEDULER_ABOUT = [
  "Manages this server's scheduled jobs (Paperclip routines the Runner agent runs on a schedule). Give it a task (paperclip_create_task, assigneeAgentId: this agent) with one command per line in its description; it runs them at once, with no AI, posts the output as a comment and closes the task (blocked if a command failed). Read it with paperclip_read_task.",
  "First run `repos`: a job runs a skill from one of the connected repos it lists. The job's repo is the one the user names, else the git remote of the folder you are working in; pass it as --repo. If it isn't one of the connected repos, stop before writing or pushing anything, and tell the user to connect it on step 3 of CloudCLI's /setup page, or offer a connected repo.",
  'Something to do once ("say hi", "do X now") is not a job: give it to the Runner agent as a task with the request as its description. No skill, no push, no schedule.',
  'Commands: repos | list | create "<title>" --prompt "Run the <name> skill." --cron "<min hour dom mon dow>" --tz <IANA zone> --repo owner/name [--paused] [--agent Codex] | update "<job>" [--title, --prompt, --cron, --tz, --repo, --agent] | pause, resume or archive "<job>" | run "<job>" | runs "<job>" | log "<job>".',
  'Rules: one job runs one skill, .claude/skills/<name>/SKILL.md in a connected repo, pushed before the job runs. The prompt is "Run the <name> skill." plus at most one line of arguments. The skill ends by marking its task done with a one-line summary, or blocked with the reason. After creating or changing a job, test it with run, then read log. Jobs never overlap, skip runs missed while the server was down, and are recorded in their repo\'s .claude/jobs.json by the server.',
  'Sentry alerts that open fix pull requests on a repo: `sentry setup --repo owner/name --org <Sentry org slug> --project <project slug>` creates the job and prints what you write in the repo and the steps only the user does (no secret ever goes through you or a task: the user types them from Paperclip into Sentry and back). Then `sentry check --repo owner/name` (one run, the token\'s verdict) and `sentry test --repo owner/name --dsn <DSN>` (a test event, followed to the Runner\'s comment).',
  `Guide: ${MANUAL}/connect/mcp/ (Sentry: ${MANUAL}/using/sentry/)`,
].join('\n');
const MCP_PATH = '/mcp/paperclip'; // Paperclip's MCP endpoint (PUBLIC_MCP_PATH); its setup page is /mcp/setup
const base = `http://127.0.0.1:${process.env.PORT || 3100}`;
const publicUrl = (process.env.PAPERCLIP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const origin = publicUrl.startsWith('http') ? new URL(publicUrl).origin : base;
// The login, on stdin from node-start.sh: the email, a newline, the password (either may be empty).
const login = (() => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } })();
const cut = login.indexOf('\n');
const email = (cut < 0 ? login : login.slice(0, cut)).trim().toLowerCase();
const password = cut < 0 ? '' : login.slice(cut + 1);
const ghToken = (process.env.GH_TOKEN || '').trim();

// ---- repo and shared memory ----

function repoInfo(raw) {
  raw = (raw || '').trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return { error: 'REPO_URL is not a URL' }; }
  if (u.protocol !== 'https:') return { error: 'REPO_URL must start with https://' };
  u.username = ''; u.password = ''; // a token goes in GH_TOKEN, never in the URL
  const name = path.basename(u.pathname.replace(/\/+$/, '')).replace(/\.git$/, '');
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) return { error: 'REPO_URL has no repo name at the end' };
  return { url: u.toString().replace(/\/+$/, ''), name, dir: path.join(HOME, 'repos', name) };
}

function cloneRepo(repo) {
  if (fs.existsSync(path.join(repo.dir, '.git'))) return true;
  if (fs.existsSync(repo.dir)) { log(`${repo.dir} exists and is not a git checkout; not cloning`); return false; }
  fs.mkdirSync(path.dirname(repo.dir), { recursive: true });
  const tmp = `${repo.dir}.cloning`;
  fs.rmSync(tmp, { recursive: true, force: true });
  const r = spawnSync('git', ['clone', '--quiet', repo.url, tmp], {
    encoding: 'utf8', timeout: 20 * 60e3, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const why = (r.stderr || r.error?.message || '').trim().split('\n').pop();
    log(`cloning ${repo.url} failed (${why}). A private repo needs GH_TOKEN. It is retried at the next start.`);
    return false;
  }
  fs.renameSync(tmp, repo.dir);
  log(`cloned ${repo.url} into ${repo.dir}`);
  return true;
}

function mergeJson(file, values) {
  let current = {};
  if (fs.existsSync(file)) {
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { log(`${file} is not valid JSON; left as is`); return; }
  }
  if (Object.entries(values).every(([k, v]) => current[k] === v)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...current, ...values }, null, 2) + '\n');
}

function wireMemory(repo) {
  const memory = repo && path.join(repo.dir, '.claude', 'memory');
  if (!memory || !fs.existsSync(memory)) return;
  mergeJson(path.join(repo.dir, '.claude', 'settings.local.json'), { autoMemoryDirectory: memory });
  const exclude = path.join(repo.dir, '.git', 'info', 'exclude');
  const lines = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!lines.split('\n').includes('.claude/settings.local.json')) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${lines && !lines.endsWith('\n') ? '\n' : ''}.claude/settings.local.json\n`);
  }
  log(`Claude's auto memory in ${repo.dir} is its .claude/memory/`);
}

// "host/owner/name" in lower case from an https or ssh git address ('' otherwise); as in CloudCLI's layer.mjs.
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

// ---- Paperclip API, as the admin ----

// A session cookie while signing in with the password, then the wiring's own board API key (same rights).
let cookie = '';
let bearer = '';
async function call(method, p, body) {
  const headers = { origin, accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  else if (cookie) headers.cookie = cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const set = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]);
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 300), set };
}
const list = (r) => (Array.isArray(r.json) ? r.json : r.json?.items || r.json?.data || []);
function must(r, what) {
  if (!r.ok) throw new Error(`${what} failed (${r.status}: ${r.text})`);
  return r.json;
}

async function signIn() {
  const r = await call('POST', '/api/auth/sign-in/email', { email, password });
  if (r.ok && r.set.length) cookie = r.set.join('; ');
  return r;
}

// ADMIN_PASSWORD changed in Variables: Better Auth can't change a password without the old one, so write the new
// hash with Better Auth's own hasher, then prove it by signing in; on failure the old hash goes back.
async function syncPassword() {
  const fromServer = createRequire('/app/server/package.json');
  const fromDb = createRequire('/app/packages/db/package.json');
  const { hashPassword } = await import(pathToFileURL(fromServer.resolve('better-auth/crypto')).href);
  const postgres = (await import(pathToFileURL(fromDb.resolve('postgres')).href)).default;
  const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    const rows = await sql`select a.id, a.user_id, a.password from account a join "user" u on u.id = a.user_id
      where lower(u.email) = ${email} and a.provider_id = 'credential'`;
    if (rows.length !== 1) return `no account for ADMIN_EMAIL ${email}`;
    const { id, user_id: userId, password: old } = rows[0];
    await sql`update account set password = ${await hashPassword(password)} where id = ${id}`;
    await sql`delete from session where user_id = ${userId}`;
    const r = await signIn();
    if (r.ok) { log('the admin password was changed to ADMIN_PASSWORD; every browser was signed out'); return null; }
    await sql`update account set password = ${old} where id = ${id}`;
    return `sign-in with the new password failed (${r.status}); the old password was kept`;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

// 'ok', 'refused' (revoked, or another Paperclip's), or the status Paperclip answered.
async function keyStatus(token) {
  try {
    const r = await fetch(`${base}/api/companies`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    return r.ok ? 'ok' : [401, 403].includes(r.status) ? 'refused' : `status ${r.status}`;
  } catch (e) { return e.cause?.code || e.message; }
}

// Signed in with the password: keeps the stored key while it works, else creates one (the old one revoked).
async function ensureWiringKey(saved) {
  if (saved.token && (await keyStatus(saved.token)) === 'ok') return saved.token;
  const r = await call('POST', '/api/board-api-keys', { name: WIRING_KEY_NAME, expiresAt: null });
  if (!r.ok || !r.json?.token) { log(`creating the wiring's API key failed (${r.status}); later starts still need ADMIN_PASSWORD`); return null; }
  if (saved.keyId && saved.keyId !== r.json.id) await call('DELETE', `/api/board-api-keys/${saved.keyId}`).catch(() => {});
  writePrivate(WIRING_KEY, { keyId: r.json.id, token: r.json.token });
  log(`stored the wiring's board API key ("${WIRING_KEY_NAME}"): later starts don't need ADMIN_PASSWORD`);
  return r.json.token;
}

// Signs in with the password when there is one (changing the account's password when it changed in Variables),
// then works with the wiring's own key; without a password, with the stored key alone. False: nothing to wire with.
async function authenticate() {
  const saved = readJson(WIRING_KEY);
  let problem = '';
  if (password && email) {
    const r = await signIn();
    if (r.status === 401) problem = await syncPassword().then((p) => p && `signing in as ADMIN_EMAIL failed and ${p}`).catch((e) => `signing in as ADMIN_EMAIL failed and could not update the password: ${e.message}`);
    else if (!r.ok) problem = `signing in as ADMIN_EMAIL failed (${r.status})`;
    if (!problem) {
      const token = await ensureWiringKey(saved);
      if (token) {
        await call('POST', '/api/auth/sign-out', {}).catch(() => {});
        cookie = '';
        bearer = token;
      }
      return true;
    }
  } else if (password) problem = 'ADMIN_EMAIL is empty';
  const status = saved.token ? await keyStatus(saved.token) : 'missing';
  if (status === 'ok') {
    bearer = saved.token;
    log(problem ? `${problem}; the wiring uses its stored API key` : 'ADMIN_PASSWORD is empty, as it can be after the first start: the wiring uses its stored API key');
    return true;
  }
  if (problem) log(`${problem}. Nothing else wired. Fix it in Paperclip's Variables and redeploy.`);
  else if (status === 'missing') log(`ADMIN_PASSWORD is empty and the wiring has no stored API key yet: ${NEEDS_PASSWORD}. Nothing wired.`);
  else if (status === 'refused') log(`ADMIN_PASSWORD is empty and Paperclip refused the wiring's stored API key: ${NEEDS_PASSWORD}. Nothing wired.`);
  else log(`checking the wiring's stored API key failed (${status}); nothing wired. Redeploy to retry.`);
  return false;
}

async function ensureCompany(state) {
  let company = null;
  if (state.companyId) {
    const r = await call('GET', `/api/companies/${state.companyId}`);
    if (r.ok && r.json?.status !== 'archived') company = r.json;
  }
  company ??= list(await call('GET', '/api/companies')).find((c) => [COMPANY, COMPANY_NAME].includes(c.name) && c.status !== 'archived') || null;
  if (!company) {
    // Created as "Jobs" so its tasks are numbered JOB-n, then named with the pointer below.
    company = must(await call('POST', '/api/companies', { name: COMPANY, description: COMPANY_ABOUT }), 'creating the company');
    log(`created the company "${COMPANY}"`);
  }
  if (company.name === COMPANY) {
    const r = await call('PATCH', `/api/companies/${company.id}`, { name: COMPANY_NAME, description: COMPANY_ABOUT });
    if (r.ok) { company = { ...company, ...r.json }; log(`named the company "${COMPANY_NAME}" (assistants read it first)`); }
    else log(`renaming the company failed (${r.status})`);
  }
  return company;
}

async function ensureSecret(company, state) {
  if (!ghToken) return;
  const hash = crypto.createHash('sha256').update(ghToken).digest('hex');
  if (state.ghTokenHash === hash && state.secretCompanyId === company.id) return;
  const existing = list(await call('GET', `/api/companies/${company.id}/secrets`)).find((s) => s.name === 'GITHUB_TOKEN');
  const r = existing
    ? await call('POST', `/api/secrets/${existing.id}/rotate`, { value: ghToken })
    : await call('POST', `/api/companies/${company.id}/secrets`, { name: 'GITHUB_TOKEN', value: ghToken });
  if (!r.ok) { log(`storing GH_TOKEN as the company secret GITHUB_TOKEN failed (${r.status})`); return; }
  Object.assign(state, { ghTokenHash: hash, secretCompanyId: company.id });
  log(`${existing ? 'updated' : 'stored'} GH_TOKEN as the company secret GITHUB_TOKEN`);
}

// One project per repo, as CloudCLI's /setup page adds them (layer.mjs, repoProject). This wiring's own project (its
// ID in the state file; found by its description if the file is lost) is created at the first start, on REPO_URL's
// repo when there is one, else empty for /setup's first repo to take over. REPO_URL's repo goes in the project that
// already has it; else in the own project while that has no workspace; else in a new project named after it.
const OWN_PROJECT = 'Scheduled jobs on this server.';
async function ensureProject(company, repo, state) {
  const workspace = repo?.cloned ? { name: repo.name, cwd: repo.dir, repoUrl: repo.url, isPrimary: true } : null;
  const projects = list(await call('GET', `/api/companies/${company.id}/projects`)).filter((p) => !p.archivedAt);
  let own = (state.projectId && projects.find((p) => p.id === state.projectId)) || projects.find((p) => p.description === OWN_PROJECT) || null;
  if (!own) {
    const holder = workspace && projects.find((p) => (p.workspaces || []).some((w) => sameRepo(w.repoUrl, repo.url)));
    if (holder) return holder;
    const body = { name: repo?.name || COMPANY, description: OWN_PROJECT };
    if (workspace) body.workspace = workspace;
    own = must(await call('POST', `/api/companies/${company.id}/projects`, body), 'creating the project');
    state.projectId = own.id;
    log(`created the project "${body.name}"${workspace ? ` on ${repo.dir}` : ''}`);
    return own;
  }
  state.projectId = own.id;
  if (!workspace) return own;
  const holder = projects.find((p) => (p.workspaces || []).some((w) => w.cwd === repo.dir || sameRepo(w.repoUrl, repo.url)));
  if (holder) return holder;
  if (!(own.workspaces || []).length) {
    must(await call('POST', `/api/projects/${own.id}/workspaces`, workspace), 'adding the repo to the project');
    log(`added ${repo.dir} to the project "${own.name}"`);
    return own;
  }
  const taken = projects.some((p) => p.name.toLowerCase() === repo.name.toLowerCase());
  const owner = repoKey(repo.url).split('/').slice(-2, -1)[0];
  const name = taken && owner ? `${owner}/${repo.name}` : repo.name;
  const project = must(await call('POST', `/api/companies/${company.id}/projects`, { name, description: `Scheduled jobs on ${repo.url}.`, workspace }), 'creating the project');
  log(`created the project "${name}" on ${repo.dir} (the project "${own.name}" holds another repo)`);
  return project;
}

function signInHint(agent) {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !agent?.adapterConfig?.env?.CLAUDE_CODE_OAUTH_TOKEN) {
    log("Claude is not connected for the Runner yet: open CloudCLI's /setup page (same login) and connect Claude there; it takes effect without a redeploy.");
  }
}

async function ensureRunner(company, cwd, state) {
  let agent = null;
  if (state.agentId) {
    const r = await call('GET', `/api/agents/${state.agentId}`);
    if (r.ok && r.json?.status !== 'terminated') agent = r.json;
  }
  if (!agent) {
    agent = list(await call('GET', `/api/companies/${company.id}/agents`)).find((a) => a.name === AGENT && a.status !== 'terminated') || null;
  }
  if (!agent) {
    const body = {
      name: AGENT,
      role: 'general',
      title: 'Runs scheduled jobs',
      capabilities: RUNNER_ABOUT,
      adapterType: 'claude_local',
      // The legacy adapter (the real claude CLI): a new agent on Paperclip's native runner never passes Paperclip's
      // check in the official image (paperclipai/paperclip#18557). runnerEngine moves it to the native runner once
      // Paperclip's test of that passes. The token from /setup is bound as CLAUDE_CODE_OAUTH_TOKEN, GitHub as GH_PAT.
      // Sonnet: a job follows a written skill, and Opus would draw the subscription's limits down faster (Pro has
      // little of it). Set only here, so a model the user picks on the Runner's page in Paperclip is kept.
      runner: 'legacy',
      adapterConfig: { engine: 'cli', cwd, model: 'sonnet', dangerouslySkipPermissions: true },
      // Wakes only for its tasks (each job run), never on a timer.
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: true } },
      instructionsBundle: { entryFile: 'AGENTS.md', files: { 'AGENTS.md': RUNNER_MD } },
    };
    agent = must(await call('POST', `/api/companies/${company.id}/agents`, body), 'creating the Runner agent');
    log(`created the agent "${AGENT}" (Claude Code on the legacy adapter, working folder ${cwd})`);
    signInHint(agent);
    return agent;
  }
  agent = await runnerEngine(agent, company, state);
  // Paperclip checks a new Claude agent with a short test run and pauses it when Claude isn't signed in. Retry that
  // check at each start, so a token added later in Variables, or a sign-in made in Paperclip, takes effect.
  if (agent.lifecycleError) {
    const r = await call('POST', `/api/agents/${agent.id}/lifecycle/retry`, {});
    log(r.ok ? "retried Paperclip's check of the Runner (it runs Claude once)" : `retrying the Runner's check failed (${r.status})`);
    signInHint(agent);
  }
  if (agent.adapterConfig?.cwd !== cwd) {
    must(await call('PATCH', `/api/agents/${agent.id}`, { adapterConfig: { cwd } }), 'moving the Runner to the repo');
    log(`the Runner's working folder is now ${cwd}`);
  }
  if (agent.capabilities !== RUNNER_ABOUT) await call('PATCH', `/api/agents/${agent.id}`, { capabilities: RUNNER_ABOUT });
  await keepInstructions(agent, RUNNER_MD, AGENT);
  return agent;
}

// ---- assistants on people's own computers: Paperclip's MCP server, and the Scheduler agent ----

// Paperclip's MCP server is the experimental instance setting "Assistant connections (MCP)", off by default; it is
// turned on at every start. It needs PAPERCLIP_PUBLIC_URL (https), which the template sets.
async function enableMcp() {
  const cur = await call('GET', '/api/instance/settings/experimental');
  if (!(cur.ok && cur.json?.enablePublicMcp === true)) {
    const r = await call('PATCH', '/api/instance/settings/experimental', { enablePublicMcp: true });
    if (!r.ok) { log(`turning on Paperclip's MCP server failed (${r.status}); retried at the next start`); return; }
  }
  log(`Paperclip's MCP server is on: ${publicUrl}${MCP_PATH} (setup: ${publicUrl}/mcp/setup). For Claude Code: claude mcp add --transport http paperclip ${publicUrl}${MCP_PATH}`);
}

// The Scheduler's scheduled-jobs script needs a board API key (agents' own keys may only manage routines assigned to
// themselves). Kept while it works; a replaced one is revoked.
async function ensureJobsKey() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(JOBS_CONFIG, 'utf8')); } catch {}
  const zone = (() => { try { new Intl.DateTimeFormat('en', { timeZone: process.env.TZ }); return process.env.TZ || 'UTC'; } catch { return 'UTC'; } })();
  // recordedBy: there is no clone here; CloudCLI's watch records the jobs in their repos.
  const base_ = { url: base, publicUrl, timezone: zone, recordedBy: 'cloudcli' };
  let works = false;
  if (saved.token) {
    try { works = (await fetch(`${base}/api/companies`, { headers: { authorization: `Bearer ${saved.token}`, accept: 'application/json' } })).ok; } catch {}
  }
  let next = { ...saved, ...base_ };
  if (!works) {
    const key = must(await call('POST', '/api/board-api-keys', { name: 'Scheduler (scheduled jobs)', expiresAt: null }), "creating the Scheduler's API key");
    if (saved.keyId && saved.keyId !== key.id) await call('DELETE', `/api/board-api-keys/${saved.keyId}`).catch(() => {});
    next = { ...next, keyId: key.id, token: key.token };
  }
  if (JSON.stringify(next) === JSON.stringify(saved)) return;
  fs.mkdirSync(path.dirname(JOBS_CONFIG), { recursive: true });
  fs.writeFileSync(JOBS_CONFIG, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(JOBS_CONFIG, 0o600);
  if (!works) log("stored the Scheduler's board API key (\"Scheduler (scheduled jobs)\")");
}

// The "Scheduler" agent: Paperclip's process adapter running scheduler.mjs (no AI, no cost) when it is given a task.
async function ensureScheduler(company, state) {
  const adapterConfig = {
    command: 'node', args: [SCHEDULER_MJS], cwd: path.join(HOME, 'workspace'),
    env: { SCHEDULED_JOBS_CONFIG: JOBS_CONFIG }, timeoutSec: 660,
  };
  let agent = null;
  if (state.schedulerId) {
    const r = await call('GET', `/api/agents/${state.schedulerId}`);
    if (r.ok && r.json?.status !== 'terminated') agent = r.json;
  }
  if (!agent) {
    const found = list(await call('GET', `/api/companies/${company.id}/agents`))
      .find((a) => a.name === SCHEDULER && a.adapterType === 'process' && a.status !== 'terminated');
    if (found) agent = must(await call('GET', `/api/agents/${found.id}`), 'reading the Scheduler agent');
  }
  if (!agent) {
    agent = must(await call('POST', `/api/companies/${company.id}/agents`, {
      name: SCHEDULER,
      role: 'general',
      title: 'Manages scheduled jobs',
      capabilities: SCHEDULER_ABOUT,
      adapterType: 'process',
      adapterConfig,
      // Wakes only for its tasks, never on a timer.
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: true } },
    }), 'creating the Scheduler agent');
    log(`created the agent "${SCHEDULER}" (manages the jobs for assistants connected through Paperclip's MCP server)`);
  } else {
    const cfg = agent.adapterConfig || {};
    const patch = {};
    if (agent.capabilities !== SCHEDULER_ABOUT) patch.capabilities = SCHEDULER_ABOUT;
    // Paperclip keeps env values as bindings and hides them when read: only the key's presence can be checked. The
    // Scheduler's env is the template's alone, so a change writes it whole.
    if (cfg.command !== adapterConfig.command || JSON.stringify(cfg.args) !== JSON.stringify(adapterConfig.args)
      || cfg.cwd !== adapterConfig.cwd || !cfg.env?.SCHEDULED_JOBS_CONFIG || cfg.timeoutSec !== adapterConfig.timeoutSec) {
      patch.adapterConfig = adapterConfig;
    }
    if (Object.keys(patch).length) {
      must(await call('PATCH', `/api/agents/${agent.id}`, patch), 'updating the Scheduler agent');
      log(`updated the agent "${SCHEDULER}"`);
    }
    if (agent.lifecycleError) await call('POST', `/api/agents/${agent.id}/lifecycle/retry`, {}).catch(() => {});
  }
  state.schedulerId = agent.id;
  return agent;
}

// Which engine runs the Runner. The goal is Paperclip's native runner with the preconfigured home (the repo's own
// settings and skills load), but in the official image Paperclip's check of a native agent fails
// (paperclipai/paperclip#18557: the Claude ACP package resolves outside the provider root it checks), so a Runner
// created there, or converted before passing its check, stays paused and no job runs. So:
// - a native Runner stuck in that check goes back to the legacy adapter (keeping its model, sign-in and instructions);
// - a legacy Runner that passed its check moves to the native runner only once Paperclip's own test of that setup
//   passes, as "Upgrade runner" does plus the preconfigured home. A version whose test doesn't pass isn't asked again.
// - one converted by hand (the isolated home) gets the preconfigured home.
async function runnerEngine(agent, company, state) {
  const native = agent.adapterType === 'paperclip_runner' && agent.adapterConfig?.provider === 'acpx';
  if (native && agent.lifecycleError) {
    const c = agent.adapterConfig;
    const r = await call('PATCH', `/api/agents/${agent.id}`, { adapterType: 'claude_local', runner: 'legacy', adapterConfig: { engine: 'cli', cwd: c.cwd, model: c.model || 'sonnet', dangerouslySkipPermissions: true } });
    if (!r.ok) { log(`moving the Runner back to the legacy adapter failed (${r.status}: ${r.text})`); return agent; }
    log("moved the Runner back to the legacy adapter: Paperclip's check of its native runner fails here (paperclipai/paperclip#18557)");
    return r.json;
  }
  if (agent.adapterType === 'claude_local' && !agent.lifecycleError) {
    const version = (await call('GET', '/api/health')).json?.version || '';
    if (state.nativeRunnerFailed === version) return agent;
    const t = await call('POST', `/api/companies/${company.id}/adapters/claude_local/test-environment`, { adapterConfig: { ...agent.adapterConfig, homeMode: 'preconfigured' }, runner: 'paperclip', agentId: agent.id });
    if (!t.ok || t.json?.status !== 'pass') {
      state.nativeRunnerFailed = version;
      log(`the Runner stays on the legacy adapter: Paperclip ${version}'s test of its native runner doesn't pass (${t.ok ? (t.json?.checks || []).filter((x) => x.level === 'error').map((x) => x.code).join(', ') || t.json?.status : t.status})`);
      return agent;
    }
    const r = await call('PATCH', `/api/agents/${agent.id}`, { runner: 'paperclip', adapterConfig: { homeMode: 'preconfigured' } });
    if (!r.ok) { log(`moving the Runner to Paperclip's native runner failed (${r.status}: ${r.text}); it stays on the legacy adapter`); return agent; }
    delete state.nativeRunnerFailed;
    log("moved the Runner to Paperclip's native runner (the repo's settings and skills load as before)");
    return r.json;
  }
  if (native && agent.adapterConfig?.homeMode !== 'preconfigured') {
    const r = await call('PATCH', `/api/agents/${agent.id}`, { adapterConfig: { homeMode: 'preconfigured' } });
    if (r.ok) { log("the Runner uses the preconfigured home (the repo's settings and skills)"); return r.json; }
    log(`setting the Runner's preconfigured home failed (${r.status}: ${r.text})`);
  }
  return agent;
}

// The native runner's preconfigured home is Paperclip's own (HOME, /paperclip). Its runs are unattended: the runner
// turns down every permission prompt, so a job's Bash or edits would be refused. Claude Code's user settings there
// skip the prompts (permissions.defaultMode "bypassPermissions", honoured by the ACP adapter for a non-root user),
// as the legacy adapter's dangerouslySkipPermissions did. The rest of the file is left as it is.
function unattendedClaude() {
  const file = path.join(process.env.HOME || HOME, '.claude', 'settings.json');
  let cur = {};
  if (fs.existsSync(file)) {
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { log(`${file} is not valid JSON; the Runner's permission prompts are not skipped`); return; }
  }
  if (cur.permissions?.defaultMode === 'bypassPermissions') return;
  cur.permissions = { ...(cur.permissions || {}), defaultMode: 'bypassPermissions' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cur, null, 2) + '\n');
  log(`the Runner's runs skip permission prompts, as before (${file})`);
}

// Rewrites an agent's AGENTS.md when it differs from the template's.
async function keepInstructions(agent, content, name) {
  const cur = await call('GET', `/api/agents/${agent.id}/instructions-bundle/file?path=AGENTS.md`);
  if (cur.json?.content === content) return;
  // Paperclip versions the entry file: an edit names the revision it replaces (or the hash of an unversioned file).
  const base = cur.json?.revision?.id ? { baseRevisionId: cur.json.revision.id }
    : cur.json?.contentHash ? { baseHash: cur.json.contentHash } : { baseRevisionId: null };
  must(await call('PUT', `/api/agents/${agent.id}/instructions-bundle/file`, { path: 'AGENTS.md', content, ...base }), `updating the ${name} agent's instructions`);
  log(`updated the ${name} agent's instructions`);
}

// The optional "Codex" agent (codex_local, the user's ChatGPT account): CloudCLI's /setup page creates it when the user
// connects Codex there (bound to that sign-in, so Paperclip's check of it passes at once); a server whose user never
// does has none, and nothing here creates it. Once it exists, it is kept like the Runner: its working folder, its
// instructions (codex.md) and a retry of Paperclip's check when it failed.
async function keepCodex(company, cwd, state) {
  let agent = null;
  if (state.codexAgentId) {
    const r = await call('GET', `/api/agents/${state.codexAgentId}`);
    if (r.ok && r.json?.status !== 'terminated') agent = r.json;
  }
  if (!agent) {
    const found = list(await call('GET', `/api/companies/${company.id}/agents`))
      .find((a) => a.name === CODEX && a.adapterType === 'codex_local' && a.status !== 'terminated');
    if (found) agent = must(await call('GET', `/api/agents/${found.id}`), 'reading the Codex agent');
  }
  if (!agent) { delete state.codexAgentId; return null; }
  state.codexAgentId = agent.id;
  if (agent.lifecycleError) {
    const r = await call('POST', `/api/agents/${agent.id}/lifecycle/retry`, {});
    log(r.ok ? "retried Paperclip's check of the Codex agent (it runs Codex once)" : `retrying the Codex agent's check failed (${r.status})`);
    if (!agent.runtimeConfig?.aiConnection) log("the Codex agent has no ChatGPT sign-in: connect Codex again on CloudCLI's /setup page (same login).");
  }
  if (agent.adapterConfig?.cwd !== cwd) {
    must(await call('PATCH', `/api/agents/${agent.id}`, { adapterConfig: { cwd } }), 'moving the Codex agent to the repo');
    log(`the Codex agent's working folder is now ${cwd}`);
  }
  await keepInstructions(agent, CODEX_MD, CODEX);
  return agent;
}

async function main() {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}

  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    try { up = (await fetch(`${base}/api/health`)).ok; } catch {}
    if (!up) await sleep(5000);
  }
  if (!up) { log('Paperclip did not answer within 10 minutes; nothing wired. Redeploy to retry.'); return; }

  const tz = process.env.TZ;
  if (tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { log(`TZ "${tz}" is not a time zone name (use one like America/Toronto); clocks stay on UTC.`); } }

  const repo = repoInfo(process.env.REPO_URL);
  if (repo?.error) log(`${repo.error}; no repo cloned. Fix it in Variables and redeploy.`);
  else if (repo) { repo.cloned = cloneRepo(repo); if (repo.cloned) wireMemory(repo); }
  const usable = repo && !repo.error && repo.cloned ? repo : null;
  const cwd = usable ? usable.dir : path.join(HOME, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });

  if (!(await authenticate())) return;

  const company = await ensureCompany(state);
  state.companyId = company.id;
  await ensureSecret(company, state);
  const project = await ensureProject(company, usable, state);
  unattendedClaude();
  const agent = await ensureRunner(company, cwd, state);
  state.agentId = agent.id;
  const codex = await keepCodex(company, cwd, state).catch((e) => { log(`keeping the Codex agent failed (${e.message}); retried at the next start`); return null; });
  await enableMcp().catch((e) => log(`turning on Paperclip's MCP server failed (${e.message}); retried at the next start`));
  const scheduler = await ensureJobsKey().then(() => ensureScheduler(company, state))
    .catch((e) => { log(`setting up the Scheduler agent failed (${e.message}); retried at the next start`); return null; });
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  log(`ready: company "${company.name}", project "${project.name}", agents "${agent.name}"${codex ? `, "${codex.name}"` : ''}${scheduler ? `, "${scheduler.name}"` : ''}; the Runner works in ${cwd}`);
}

main().catch((e) => log(`stopped: ${e.message}`));
