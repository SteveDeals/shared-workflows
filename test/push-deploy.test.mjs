// The push deploy (.github/workflows/push-deploy.yml): what it must always be, and what its steps do.
// Run: node --test test/*.test.mjs   (needs bash, jq and curl, as the runner does)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WF = join(ROOT, ".github/workflows/push-deploy.yml");
const wf = existsSync(WF) ? readFileSync(WF, "utf8") : "";

// One step's shell script, as the runner sees it: the `run: |` block under `- name: <name>`.
function stepScript(name) {
  const lines = wf.split("\n");
  const at = lines.findIndex((l) => l === `      - name: ${name}`);
  assert.ok(at >= 0, `no step named "${name}"`);
  let i = at + 1;
  while (i < lines.length && !/^ {8}run: \|$/.test(lines[i])) {
    assert.ok(!/^ {6}- /.test(lines[i]), `step "${name}" has no run: | block`);
    i++;
  }
  const out = [];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() && !l.startsWith("          ")) break;
    out.push(l.slice(10));
  }
  return out.join("\n");
}
// Every `run: |` body in the file.
function allRunBodies() {
  const lines = wf.split("\n");
  const bodies = [];
  lines.forEach((l, i) => {
    if (!/^ {8}run: \|$/.test(l)) return;
    const out = [];
    for (const m of lines.slice(i + 1)) {
      if (m.trim() && !m.startsWith("          ")) break;
      out.push(m);
    }
    bodies.push(out.join("\n"));
  });
  return bodies;
}

function run(script, env, { cwd } = {}) {
  return new Promise((resolve) => {
    const tmp = mkdtempSync(join(tmpdir(), "pd-run-"));
    const p = spawn("bash", ["-c", script], { cwd: cwd || tmp, env: { PATH: process.env.PATH, RUNNER_TEMP: tmp, ...env } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => { rmSync(tmp, { recursive: true, force: true }); resolve({ status, stdout, stderr }); });
  });
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

// ---- shape ----
test("it is a reusable workflow only", () => {
  assert.ok(wf, "the workflow file exists");
  assert.match(wf, /^on:\n {2}workflow_call:\n/m);
  assert.doesNotMatch(wf, /^ {2}(push|pull_request|pull_request_target|workflow_dispatch|schedule):/m);
});

test("runs-on is required and has no default: a caller states its runner, or fails loudly", () => {
  const block = /runs-on:\n(?:\s+#.*\n)*\s+description:[^\n]*\n\s+type: string\n\s+required: true\n/;
  assert.match(wf, block, "runs-on must be `required: true` with no `default:` after it");
  const runsOnInput = wf.slice(wf.indexOf("      runs-on:"), wf.indexOf("      app:"));
  assert.doesNotMatch(runsOnInput, /default:/, "runs-on must carry no default");
  for (const name of ["app", "image", "deploy-command"]) {
    assert.match(wf, new RegExp(`\\n {6}${name}:\\n(?: {8}#.*\\n)*(?: {8}\\S.*\\n)*? {8}required: true\\n`), `${name} is required`);
  }
});

test("pinned: every action by commit SHA; checkout keeps no credentials", () => {
  const uses = wf.match(/^\s+(?:- )?uses: \S+/gm) || [];
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u);
  assert.match(wf, /persist-credentials: false/);
});

test("least privilege: contents read at the top, packages write on publish only, nothing on deploy", () => {
  assert.match(wf, /^permissions:\n {2}contents: read\n/m);
  const publish = wf.slice(wf.indexOf("\n  publish:"), wf.indexOf("\n  deploy:"));
  const deploy = wf.slice(wf.indexOf("\n  deploy:"));
  assert.match(publish, /\n {4}permissions:\n {6}contents: read\n {6}packages: write\n/);
  assert.match(deploy, /\n {4}permissions: \{\}\n/);
  assert.equal((wf.match(/: write/g) || []).length, 1, "packages: write is the only write");
  assert.doesNotMatch(wf, /secrets\.(?!GITHUB_TOKEN\b|build-secret\b)/, "no secret but GITHUB_TOKEN and the optional build secret");
  assert.doesNotMatch(deploy, /secrets\./, "the deploy job sees no secret");
});

test("both jobs run only on a push to the default branch; deploy needs publish", () => {
  const guard = "if: github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
  assert.equal(wf.split(guard).length - 1, 2, "the guard is on both jobs");
  assert.match(wf, /\n {2}deploy:\n(?: {4}.*\n)*? {4}needs: \[?publish\]?\n/);
});

test("no input or context is interpolated into a script; no eval", () => {
  const bodies = allRunBodies();
  assert.ok(bodies.length >= 5, "one run: | block per step");
  for (const b of bodies) {
    assert.doesNotMatch(b, /\$\{\{/, "a run: body takes every value through env:\n" + b);
    assert.doesNotMatch(b, /\beval\b/, "no eval");
  }
  assert.doesNotMatch(wf, /^\s+run: [^|\n]/m, "every run is a `run: |` block");
});

test("nothing host-specific: no address, home path, URL, sudo or runner label in what the workflow runs", () => {
  // Checked by SHAPE, never by listing any caller's own names (this repository is public).
  const bodies = allRunBodies();
  for (const b of bodies) {
    assert.doesNotMatch(b, /\b\d{1,3}(?:\.\d{1,3}){3}\b/, "no IPv4 literal in a run: body\n" + b);
    assert.doesNotMatch(b, /\/home\//, "no home path in a run: body");
    // A real host name after the scheme (a pattern like https://[A-Za-z0-9.-]+ or a <host> placeholder is not one).
    assert.doesNotMatch(b, /https?:\/\/(?!127\.0\.0\.1\b)[a-z0-9-]+(?:\.[a-z0-9-]+)+/i, "no host name in a run: body");
    assert.doesNotMatch(b, /\bsudo\b/, "no sudo in a run: body: the caller's deploy-command brings its own");
  }
  // No runner label is chosen here: runs-on comes only from the caller.
  for (const m of wf.match(/^\s+runs-on: .*$/gm) || []) assert.match(m, /fromJSON\(inputs\.runs-on\)/, m);
  for (const b of bodies) assert.doesNotMatch(b, /self-hosted/, "no runner label in a run: body");
});

test("publish: build arg + labels, tags :<sha> and :<branch>, login with the token on stdin, logout and prune always", () => {
  const build = stepScript("Build");
  assert.match(build, /--build-arg "APP_REVISION=\$SHA"/);
  assert.match(build, /org\.opencontainers\.image\.source=\$SOURCE_URL/);
  assert.match(build, /org\.opencontainers\.image\.revision=\$SHA/);
  assert.match(build, /-t "\$IMAGE:\$SHA" -t "\$IMAGE:\$BRANCH"/);
  assert.match(stepScript("Log in to ghcr.io"), /--password-stdin/);
  const push = stepScript("Push");
  assert.match(push, /docker push "\$IMAGE:\$SHA"/);
  assert.match(push, /docker push "\$IMAGE:\$BRANCH"/);
  assert.match(wf, /- name: Log out and prune\n {8}if: always\(\)\n/);
  assert.match(stepScript("Isolate Docker config"), /DOCKER_CONFIG=\$RUNNER_TEMP\/docker/);
});

// ---- the input check (publish, before anything is built) ----
const GOOD = {
  APP: "my-app", IMAGE: "ghcr.io/owner/repo", DEPLOY_COMMAND: '["/bin/true"]', BRANCH: "main",
  HEALTH_URL: "", CONTEXT: ".", DOCKERFILE: "Dockerfile", BUILD_ARGS: "",
};
async function checkInputs(over) {
  const d = mkdtempSync(join(tmpdir(), "pd-ctx-"));
  writeFileSync(join(d, "Dockerfile"), "FROM scratch\n");
  const r = await run(stepScript("Check inputs"), { ...GOOD, ...over }, { cwd: d });
  rmSync(d, { recursive: true, force: true });
  return r;
}

test("check inputs: good inputs pass", async () => {
  const r = await checkInputs({});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal((await checkInputs({ HEALTH_URL: "https://app.example.com/healthz", BUILD_ARGS: "A=1\nB_2=two words\n" })).status, 0);
  assert.equal((await checkInputs({ IMAGE: "ghcr.io/my-org/sub.path/my_app" })).status, 0);
});

test("check inputs: a bad app, image, deploy command, health url, path or build arg is refused", async () => {
  const bad = [
    { BRANCH: "" }, { APP: "" }, { APP: "My-App" }, { APP: "-app" }, { APP: "a b" }, { APP: "a/b" }, { APP: "a".repeat(64) },
    { IMAGE: "ghcr.io/owner/repo:latest" }, { IMAGE: "ghcr.io/owner/repo@sha256:abc" }, { IMAGE: "ghcr.io/Owner/repo" },
    { IMAGE: "docker.io/owner/repo" }, { IMAGE: "ghcr.io/repo" }, { IMAGE: "ghcr.io/owner/repo " },
    { DEPLOY_COMMAND: "/bin/true" }, { DEPLOY_COMMAND: '{"a":1}' }, { DEPLOY_COMMAND: "[]" },
    { DEPLOY_COMMAND: '["ok", 3]' }, { DEPLOY_COMMAND: '["ok", ""]' }, { DEPLOY_COMMAND: "[" },
    { HEALTH_URL: "http://app.example.com/healthz" }, { HEALTH_URL: "https://" }, { HEALTH_URL: "https://a b/" },
    { CONTEXT: "/abs" }, { CONTEXT: "../up" }, { DOCKERFILE: "nope/Dockerfile" }, { DOCKERFILE: "a/../Dockerfile" },
    { BUILD_ARGS: "not an arg" }, { BUILD_ARGS: "APP_REVISION=x" }, { BUILD_ARGS: "1A=x" },
  ];
  for (const over of bad) {
    const r = await checkInputs(over);
    assert.notEqual(r.status, 0, `refused: ${JSON.stringify(over)}`);
    assert.match(r.stdout + r.stderr, /::error::/, `says why: ${JSON.stringify(over)}`);
  }
});

// ---- the deploy step, with a fake deploy command ----
function fakeCommand(exitCode) {
  const d = mkdtempSync(join(tmpdir(), "pd-cmd-"));
  const rec = join(d, "argv.json");
  const bin = join(d, "fake-deploy");
  writeFileSync(bin, `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(rec)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(${exitCode});\n`);
  chmodSync(bin, 0o755);
  return { d, bin, argv: () => (existsSync(rec) ? JSON.parse(readFileSync(rec, "utf8")) : null) };
}
const deploy = (env) => run(stepScript("Deploy"), { APP: "my-app", SHA, ...env });

test("deploy: runs the JSON array as argv, then <app> <sha>; a word with spaces stays one word", async () => {
  const f = fakeCommand(0);
  const r = await deploy({ DEPLOY_COMMAND: JSON.stringify([f.bin, "-n", "two words", "$HOME", "a'b\"c", "*"]) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(f.argv(), ["-n", "two words", "$HOME", "a'b\"c", "*", "my-app", SHA]);
  rmSync(f.d, { recursive: true, force: true });
});

test("deploy: a failing deploy command fails the step", async () => {
  const f = fakeCommand(1);
  const r = await deploy({ DEPLOY_COMMAND: JSON.stringify([f.bin]) });
  assert.notEqual(r.status, 0);
  assert.deepEqual(f.argv(), ["my-app", SHA], "it did run");
  rmSync(f.d, { recursive: true, force: true });
});

test("deploy: a bad app, sha, JSON or non-array command is refused before anything runs", async () => {
  const f = fakeCommand(0);
  const cmd = JSON.stringify([f.bin]);
  for (const env of [
    { APP: "Bad App", DEPLOY_COMMAND: cmd }, { APP: "-x", DEPLOY_COMMAND: cmd }, { SHA: "abc", DEPLOY_COMMAND: cmd },
    { DEPLOY_COMMAND: f.bin }, { DEPLOY_COMMAND: "[" }, { DEPLOY_COMMAND: JSON.stringify({ cmd: f.bin }) },
    { DEPLOY_COMMAND: "[]" }, { DEPLOY_COMMAND: JSON.stringify([f.bin, 1]) }, { DEPLOY_COMMAND: JSON.stringify([f.bin, "a\u0000b"]) },
  ]) {
    const r = await deploy(env);
    assert.notEqual(r.status, 0, JSON.stringify(env));
    assert.match(r.stdout + r.stderr, /::error::/, JSON.stringify(env));
    assert.equal(f.argv(), null, `nothing ran: ${JSON.stringify(env)}`);
  }
  rmSync(f.d, { recursive: true, force: true });
});

// ---- the health check, against a local server ----
// The step takes https only. PUSH_DEPLOY_TEST=1 (set by this test only) also lets it take http://127.0.0.1
// and shortens the wait between tries; a caller of the workflow cannot set a step's env.
async function withServer(answers, fn) {
  let n = 0;
  const srv = createServer((req, res) => {
    const a = answers[Math.min(n++, answers.length - 1)];
    res.writeHead(a.status, { "content-type": "application/json" });
    res.end(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}/healthz`, () => n); }
  finally { srv.close(); }
}
const health = (url, extra = {}) =>
  run(stepScript("Health check"), { HEALTH_URL: url, SHA, PUSH_DEPLOY_TEST: "1", PUSH_DEPLOY_TEST_WAIT: "0.1", PUSH_DEPLOY_TEST_TRIES: "5", ...extra });

test("health: 200 with the deployed revision passes", async () => {
  await withServer([{ status: 200, body: { ok: true, revision: SHA } }], async (url) => {
    const r = await health(url);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});

test("health: 200 with no revision field (or not JSON) passes", async () => {
  await withServer([{ status: 200, body: { ok: true } }], async (url) => assert.equal((await health(url)).status, 0));
  await withServer([{ status: 200, body: "ok" }], async (url) => assert.equal((await health(url)).status, 0));
});

test("health: 200 with another revision fails, and says which", async () => {
  await withServer([{ status: 200, body: { revision: OTHER } }], async (url) => {
    const r = await health(url);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, new RegExp(`::error::.*${OTHER}.*${SHA}`));
  });
});

test("health: 5xx, then 200, passes within the retry", async () => {
  await withServer([{ status: 503 }, { status: 502 }, { status: 200, body: { revision: SHA } }], async (url, count) => {
    const r = await health(url);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(count(), 3);
  });
});

test("health: never 2xx fails after the bounded tries", async () => {
  await withServer([{ status: 500 }], async (url, count) => {
    const r = await health(url);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /::error::/);
    assert.equal(count(), 5);
  });
});

test("health: no url = nothing to check; http is refused outside test mode, and in test mode off loopback", async () => {
  assert.equal((await health("")).status, 0);
  await withServer([{ status: 200, body: { revision: SHA } }], async (url) => {
    const r = await health(url, { PUSH_DEPLOY_TEST: "" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /::error::.*https/);
  });
  assert.notEqual((await health("http://example.com/healthz")).status, 0);
});

test("health: the real wait is bounded at about two minutes", () => {
  const s = stepScript("Health check");
  assert.match(s, /tries=24\b/);
  assert.match(s, /wait=5\b/);
  assert.match(s, /--max-time 5\b/);
});

// ---- the build secret: a file the build reads, never an argument, never left behind ----
function fakeDocker() {
  const d = mkdtempSync(join(tmpdir(), "pd-docker-"));
  const log = join(d, "calls");
  // Records each call's words, and the content and mode of any --secret src= file while the build runs.
  writeFileSync(join(d, "docker"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
for a in "$@"; do case "$a" in id=*,src=*) f="\${a#*,src=}"; printf 'SECRET=%s MODE=%s\\n' "$(cat "$f")" "$(stat -c %a "$f")" >> "${log}"; echo "$f" > "${log}.path";; esac; done
`, { mode: 0o755 });
  return { dir: d, log };
}
const BUILD_ENV = { SHA, IMAGE: "ghcr.io/owner/repo", BRANCH: "main", SOURCE_URL: "https://github.com/o/r", CONTEXT: ".", DOCKERFILE: "Dockerfile", BUILD_ARGS: "" };

test("build: with a build secret, docker gets it as a 600 file by id, never as an argument, and the file is gone after", async () => {
  const f = fakeDocker();
  const r = await run(stepScript("Build"), { ...BUILD_ENV, PATH: `${f.dir}:${process.env.PATH}`, BUILD_SECRET: "s3cr3t-value", BUILD_SECRET_ID: "app_kit_read_token" });
  assert.equal(r.status, 0, r.stderr);
  const calls = readFileSync(f.log, "utf8");
  assert.match(calls, /--secret id=app_kit_read_token,src=\S+/);
  assert.match(calls, /SECRET=s3cr3t-value MODE=600/);
  const firstLine = calls.split("\n")[0];
  assert.doesNotMatch(firstLine, /s3cr3t-value/, "the secret is never a docker argument");
  assert.doesNotMatch(r.stdout + r.stderr, /s3cr3t-value/, "the secret is never printed");
  assert.equal(existsSync(readFileSync(f.log + ".path", "utf8").trim()), false, "the secret file is removed after the build");
});

test("build: with no build secret, no --secret is passed", async () => {
  const f = fakeDocker();
  const r = await run(stepScript("Build"), { ...BUILD_ENV, PATH: `${f.dir}:${process.env.PATH}`, BUILD_SECRET: "", BUILD_SECRET_ID: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /--secret/);
});

test("check inputs: a bad build-secret-id is refused", async () => {
  for (const id of ["Bad-Id", "a b", "x,src=/etc/passwd", "a".repeat(65)]) {
    assert.notEqual((await checkInputs({ BUILD_SECRET_ID: id })).status, 0, id);
  }
  assert.equal((await checkInputs({ BUILD_SECRET_ID: "app_kit_read_token" })).status, 0);
});

test("the build secret is a workflow_call secret, optional, and reaches only the Build step", () => {
  assert.match(wf, /\n {4}secrets:\n {6}build-secret:\n(?: {8}.*\n)*? {8}required: false\n/);
  assert.equal(wf.split("secrets.build-secret").length - 1, 1, "used once");
  assert.match(wf, /- name: Build\n {8}env:\n(?: {10}.*\n)*? {10}BUILD_SECRET: \$\{\{ secrets\.build-secret \}\}\n/);
});
