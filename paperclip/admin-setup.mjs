// AvgSoft's Railway template for Paperclip: first admin from the deploy form.
//
// Runs before Paperclip starts. Paperclip itself has no variable for a first admin:
// in authenticated/private mode the first signed-in user claims the instance. So on an
// instance with no admin yet, this starts Paperclip once on 127.0.0.1 (the public domain
// can't reach it) with sign-ups open, signs ADMIN_EMAIL up through Paperclip's own API,
// claims the instance for that account, and stops it. The real start that follows keeps
// PAPERCLIP_AUTH_DISABLE_SIGN_UP=true, so nobody can sign up or claim from outside.
// Never prints the password. Never fails the deploy: on a problem it logs why and lets
// Paperclip start; fix the variable and redeploy to try again.
//
// Also checks the service's memory first. Paperclip needs about 1 GB: with Railway's Free plan
// (0.5 GB per service) Node runs out of heap seconds after Paperclip starts, it restarts in a loop,
// and the deploy fails its health check five minutes later with nothing on screen saying why.
// On a container that small this answers every request on PORT with a page saying what to change
// instead, and never starts Paperclip; the deploy stays up, and Paperclip starts at the next
// deploy with enough memory (first admin included).
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const log = (message) => console.log(`[admin-setup] ${message}`);
const home = process.env.PAPERCLIP_HOME || "/paperclip";
const marker = path.join(home, ".admin-created");
const port = 3199;
const base = `http://127.0.0.1:${port}`;

// Railway's Free plan (0.5 GB) is caught; Trial (1 GB) isn't. Paperclip 2026.1106.0's first start crash-looped
// at 0.5 GB and passed at 0.75 GB (right at the limit) and 1 GB (2026-11-17).
const minMemory = 750 * 1000 * 1000;
function memoryLimit() {
  try {
    const raw = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    return raw === "max" ? 0 : Number(raw) || 0;
  } catch {
    return 0;
  }
}
const memory = memoryLimit();
if (memory && memory < minMemory) {
  const gb = (memory / 1e9).toFixed(memory < 1e9 ? 2 : 1).replace(/0$/, "");
  const page = [
    "Paperclip needs about 1 GB of memory, and this service has " + gb + " GB, so Paperclip was not started.",
    "",
    "Railway's Free plan allows 0.5 GB per service. Move the workspace to the Hobby plan, then redeploy the Paperclip service.",
    "On Hobby or Pro, raise the service's memory limit instead (Paperclip service, Settings, Resource Limits), then redeploy.",
    "",
    fs.existsSync(marker)
      ? "Your data is kept: Paperclip starts with it again once it has enough memory."
      : "Nothing is lost: the admin from the deploy form is created at the first start with enough memory.",
  ].join("\n");
  log(`This service has ${gb} GB of memory; Paperclip needs about 1 GB (Railway's Free plan allows 0.5 GB per service). Not starting Paperclip: every page says so until you redeploy with more memory, on Hobby or above.`);
  http
    .createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(page + "\n");
    })
    .listen(Number(process.env.PORT) || 3100, "0.0.0.0");
  process.on("SIGTERM", () => process.exit(0));
  await new Promise(() => {}); // serves until the container stops; the start command's Paperclip start never runs
}

if (fs.existsSync(marker)) process.exit(0);

const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD || "";
const publicUrl = (process.env.PAPERCLIP_PUBLIC_URL || "").trim().replace(/\/+$/, "");

function stop(reason) {
  log(`${reason} No admin created; Paperclip starts with sign-ups closed. Fix it in Variables and redeploy.`);
  process.exit(0);
}
if (!email || !email.includes("@")) stop("ADMIN_EMAIL is empty or not an email address.");
// The password is needed only here, at the first start. An instance whose admin exists (the marker above) never gets
// this far, so an empty one there is quiet.
if (!password) {
  log("ADMIN_PASSWORD is empty. It is needed at the first start, to create the admin: if this instance has no admin yet, set it in Variables and redeploy.");
  process.exit(0);
}
if (password.length < 8 || password.length > 128) stop("ADMIN_PASSWORD must be 8 to 128 characters.");
if (!publicUrl.startsWith("https://")) stop("PAPERCLIP_PUBLIC_URL is not an https URL (does the service have a public domain?).");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const origin = new URL(publicUrl).origin;

log("No admin yet: starting Paperclip once on 127.0.0.1 to create it.");
const child = spawn(
  process.execPath,
  // The image's own start: Paperclip 2026.1106 and later boot from a precompiled bundle, older ones from the tsx build.
  fs.existsSync("/app/server/dist-runtime/index.mjs")
    ? ["server/dist-runtime/index.mjs"]
    : ["--import", "./server/node_modules/tsx/dist/loader.mjs", "server/dist/index.js"],
  {
    cwd: "/app",
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PAPERCLIP_BIND: "loopback",
      PORT: String(port),
      PAPERCLIP_AUTH_DISABLE_SIGN_UP: "false",
    },
  },
);
let exited = false;
child.on("exit", () => { exited = true; });

async function stopChild() {
  if (exited) return;
  child.kill("SIGTERM");
  for (let i = 0; i < 60 && !exited; i++) await sleep(500);
  if (!exited) child.kill("SIGKILL");
}

async function post(pathname, body, cookie) {
  const headers = { "content-type": "application/json", origin };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + pathname, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
  return { status: res.status, text, cookies };
}

async function main() {
  let health = null;
  for (let i = 0; i < 120 && !exited; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) { health = await res.json(); break; }
    } catch {}
    await sleep(2000);
  }
  if (!health) {
    log(exited
      ? "Paperclip stopped before it answered on 127.0.0.1 (out of memory?); no admin created. Redeploy to try again."
      : "Paperclip didn't answer on 127.0.0.1 within 4 minutes; skipping.");
    return;
  }
  if (health.bootstrapStatus === "ready") {
    log("This instance already has an admin.");
    fs.writeFileSync(marker, new Date().toISOString() + "\n");
    return;
  }

  const name = email.split("@")[0];
  let session = await post("/api/auth/sign-up/email", { email, password, name });
  if (session.status !== 200) {
    // The account may exist from an earlier attempt: sign in instead.
    const signIn = await post("/api/auth/sign-in/email", { email, password });
    if (signIn.status !== 200) {
      log(`Sign-up failed (${session.status}: ${session.text.slice(0, 200)}) and sign-in failed (${signIn.status}).`);
      return;
    }
    session = signIn;
  }
  if (!session.cookies) { log("Sign-up returned no session cookie."); return; }

  const claim = await post("/api/bootstrap/claim", {}, session.cookies);
  if (claim.status === 200 || claim.status === 409) {
    log(claim.status === 200 ? `Admin created: ${email}` : "This instance already has an admin.");
    fs.writeFileSync(marker, new Date().toISOString() + "\n");
    return;
  }
  log(`Claiming the instance failed (${claim.status}: ${claim.text.slice(0, 200)}).`);
}

try {
  await main();
} catch (error) {
  log(`Unexpected error: ${error?.message || error}`);
} finally {
  await stopChild();
  log("Starting Paperclip.");
  process.exit(0);
}
