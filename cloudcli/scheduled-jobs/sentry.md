# Sentry alerts that open fix pull requests

Read this when the user wants a repo's Sentry alerts handled by a job: a pull request for what is code, a comment on each Sentry issue for what isn't. It sets up a repo in one pass, without working the flow out again.

## How it works

A Sentry alert on the repo's project → the repo's Sentry internal integration (its alert action) → a POST to the webhook trigger of the repo's "Fix Sentry alerts" job in Paperclip → a task for the Runner: "Run the fix-sentry-alert skill." → the skill, in the repo, reads the open Sentry issues itself, triages each, opens a **pull request** for a code fix (never pushes the main branch), comments on each issue, re-checks Sentry and closes the task.

Measured on a real setup (2026-11-26): the webhook fired about 20 seconds after the event; a run with a fix took about 1.5 minutes and $0.21 on Sonnet; a run with nothing to do, about 7 seconds and $0.06.

What it takes:
- **Per repo:** the skill (`.claude/skills/fix-sentry-alert/`: `SKILL.md`, `sentry.mjs`, `sentry.json`), one job, one Sentry integration (its webhook starts that repo's job).
- **Per Sentry org:** one token, an Organization secret on the Runner. It serves every repo of that org. A second org needs its own variable name: `--token-var SENTRY_AUTH_TOKEN_<ORG>`.

## Rules

- **No secret passes through you.** The trigger's secret goes from Paperclip's page straight into Sentry's form, and the integration's token from Sentry straight into Paperclip, both by the user's hand. Never ask for them, and never write them in a file or a command. If the user pastes one anyway, don't repeat or use it. Tell them to replace it: a new token in Sentry (New Token, then delete the old one), or a new key on the trigger ("Edit webhook", "Replace key").
- **The DSN is not a secret.** It's a public key that only lets an app send events (Sentry's own docs), so the user may paste it for `sentry test`.
- **The token, not the credentials.** The integration's page shows Credentials (Client ID, Client Secret) and a Tokens section. Only the token works; the Client Secret gives `401 Invalid token`. When it's masked, the user presses New Token and copies it at once.
- The script prints the user's steps with their links: pass them on as they are, one step at a time if the user prefers.

## 1. Setup, from the repo's folder in CloudCLI, on its main branch

Ask the user for the Sentry org's slug (the `<slug>` of `https://<slug>.sentry.io`) and the project's slug (Settings, Projects; several: `a,b`), unless the repo already says them. Then:

```
node ~/.claude/skills/scheduled-jobs/jobs.mjs sentry setup --org <org> --project <project>
```

The first pass writes the skill and its settings, then stops: nothing is committed yet. It lists what the repo shows (its commands, CI, conventions files, the variables it reads that the Runner's machine also sets, deploy configs).

## 2. Fill in "This repo", then run setup again

At the end of `.claude/skills/fix-sentry-alert/SKILL.md`, replace every `FILL IN` line from the repo itself. Read its README, package or build files, CI workflows and `CLAUDE.md`. Keep it short and exact: the Runner follows it word for word.
- **What it deploys:** what a push to the main branch deploys. When a push deploys, setup's warning matters: every job change commits `.claude/jobs.json` to the main branch, so `.claude/**` must stay out of what triggers a deploy (Railway: watch patterns; Vercel: Ignored Build Step; Netlify: `[build] ignore`; a GitHub workflow: `paths-ignore`). Tell the user, and offer the change as a pull request; don't push it to the main branch yourself.
- **Install, build and test:** the exact commands CI runs.
- **Test environment:** the Runner runs the tests with Paperclip's own environment. It has `DATABASE_URL` (Paperclip's database), `PORT`, `NODE_ENV`, `TZ`, `RAILWAY_*` and `PAPERCLIP_*`, plus the Runner's own variables. A repo whose config reads one of them can fail its tests on an untouched main branch. Write the command with `env -u NAME` (for example `env -u DATABASE_URL npm test`), or note that the tests clear what their config reads. Better still, suggest that fix to the tests as a pull request.
- **Conventions, outside services, this repo's cases, Never:** the files a fix must follow, and the services the code calls and how their failures look. Then the error types or messages specific to this repo, with what to do (fix, or comment what the user does). Last, what a fix must never do here (call a production API, run a migration). The generic table already covers bugs, bad input, changed APIs, blips, setup problems, noise and the setup test.

Then run the same `sentry setup` command again. It then:
- adds `attribution` to the repo's `.claude/settings.json`, so the Runner's commits and PRs carry no Claude trailer or footer;
- commits and pushes the skill and settings alone;
- creates the job, with no schedule, recorded in `.claude/jobs.json` with the token's variable name;
- prints the user's steps A to E with their links, and what is already done.

## 3. The user's steps (printed by setup)

- **A. Paperclip:** the job's page. Add a trigger: "When another app sends a webhook", then "Another app or script". Paperclip shows the Webhook URL and the secret key only then; the page stays open for B.
- **B. Sentry:** Settings, Developer Settings, Create New Integration, Internal Integration. Name it after the repo, then fill in:
  - Webhook URL: the trigger's.
  - Webhook Headers: one line, `Authorization: Bearer <secret key>`.
  - Alert Action: on.
  - Permissions: Project Read, Issue & Event Read & Write.
  - Webhooks: every box unchecked. A Comments subscription would make the job's own comments start new runs.
  - Save Changes. Then "Finish setup" on the trigger in Paperclip.
- **C. The token:** from the integration's Tokens section. On the Runner's Harness / Runtime page, add the variable as "Organization secret", "Create new secret...", version "latest". Skipped when the Runner already has the org's token. Not as "Text value", which also shadows a secret of the same name.
- **D. Sentry's alert rule** for the project (by default "Send a notification for high priority issues"): add the integration's action and keep the email action. Error-level events are high priority, so this rule fires on them.
- **E.** The user tells you it's done.

## 4. Check, then test

```
node ~/.claude/skills/scheduled-jobs/jobs.mjs sentry check
node ~/.claude/skills/scheduled-jobs/jobs.mjs sentry test --dsn <DSN>
```

Run each with a 10-minute timeout.

- **`check`** first says what is set up: the skill on the main branch, the webhook trigger (on, still in setup, or refused calls), and the token's binding (missing, a text value, a pinned version, or a secret at "latest"). It reads no secret value. Then it runs the job once and gives the verdict. This run also brings the new settings to the Runner's checkout, so later fixes carry no attribution.
  - Token accepted: done.
  - Sentry answered 401: the secret holds something other than the integration's token, most often the Client Secret. The user replaces the value (Company Settings, Secrets, the secret, "Update value"); the Runner reads the latest value.
  - Not on the Runner: step C.
- **`test`** sends a labelled event (`FixSentryAlertTest`, tag `fix_sentry_alert_test=yes`, a new issue each time) to the project's DSN, then follows it, up to 9 minutes:
  - Sentry accepts the event.
  - Sentry calls Paperclip. If not: a refused header, a trigger still in setup, or no call at all (the alert rule's action, or the integration's Alert Action or URL).
  - The webhook starts a run.
  - The Runner comments on the test issue ("test event received", no code) and closes its task.

  `--environment <env>` when the alert rule only fires for one environment. Afterwards the user resolves or deletes the test issue in Sentry.

## Later

- **Another repo:** the same steps from that repo's folder. C is skipped when it's the same Sentry org. B is always needed: one integration per repo, since its webhook URL is that repo's job.
- **A newer template:** `sentry setup --refresh` replaces the skill's generic part and the helper with the newer version. It keeps "This repo", then commits.
- **A new server:** `restore` recreates the job without its webhook (a new address and secret). The user adds the trigger again (A) and updates the Sentry integration's URL and header (B); then `sentry check`.
- **An alert while a run is working** is skipped (no overlap), so the skill re-checks Sentry before it closes. A task left blocked doesn't stop the next alert.
- **What the Runner may touch:** pull requests only. It never pushes the main branch, merges, resolves issues or changes Sentry. The user reviews and merges.
- **Codex** doesn't run this job: Paperclip keeps variables named `*TOKEN*` out of its commands.

## From the user's computer (Paperclip's MCP)

An assistant there gives the Scheduler the same commands with `--repo owner/name`. The Scheduler has no clone to write to, so `sentry setup` creates the job and prints the repo's part for the assistant to do in its own clone:
- fetch the two files from the template's public repo;
- fill in "This repo";
- write `sentry.json` and the settings;
- add the secret's name to `.claude/jobs.json`;
- commit and push.

The user's steps follow, then `sentry check` and `sentry test` through the Scheduler as here.
