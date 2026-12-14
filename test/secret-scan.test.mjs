// The secret scan (.github/workflows/secret-scan.yml): what it must always be, and what it finds.
// Run: node --test test/*.test.mjs   (downloads gitleaks 8.30.1 once, checksum checked, as the workflow does)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const wf = readFileSync(join(ROOT, ".github/workflows/secret-scan.yml"), "utf8");

// The scan step's shell script, as the runner sees it (the `run: |` block of the gitleaks step).
function scanScript() {
  const lines = wf.split("\n");
  const start = lines.findIndex((l) => /^ {8}run: \|$/.test(l));
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && !l.startsWith("          ")) break;
    out.push(l.slice(10));
  }
  return out.join("\n");
}

test("runs-on is required and has no default: a caller states its runner, or fails loudly", () => {
  // A default cannot tell a public repository (GitHub's runner, free) from a private one (billed),
  // so a default silently chose the billed runner for every caller that said nothing. Required makes
  // a caller that forgets fail at once instead of quietly spending minutes.
  const block = /runs-on:\n(?:\s+#.*\n)*\s+description:[^\n]*\n\s+type: string\n\s+required: true\n/;
  assert.match(wf, block, "runs-on must be `required: true` with no `default:` after it");
  const runsOnInput = wf.slice(wf.indexOf("      runs-on:"), wf.indexOf("      fail-on-finding:"));
  assert.doesNotMatch(runsOnInput, /default:/, "runs-on must carry no default");
});

test("it reports only by default: continue-on-error on the steps, a gate only when a caller asks", () => {
  assert.match(wf, /fail-on-finding:[\s\S]*?default: false/);
  assert.match(wf, /^ {8}continue-on-error: \$\{\{ !inputs\.fail-on-finding \}\}$/m);
  assert.match(wf, /^ {8}continue-on-error: true$/m);
  assert.doesNotMatch(wf, /^ {4}continue-on-error/m);
  assert.match(wf, /--exit-code 0 "\$src"/);
});

test("read-only: workflow_call only, contents read, no stored credentials, no secrets", () => {
  assert.match(wf, /^on:\n {2}workflow_call:/m);
  assert.doesNotMatch(wf, /pull_request_target/);
  assert.match(wf, /permissions:\n\s+contents: read/);
  assert.match(wf, /persist-credentials: false/);
  assert.doesNotMatch(wf, /secrets\./);
});

test("pinned: every action by commit SHA, gitleaks by version and SHA-256; values redacted", () => {
  for (const u of wf.match(/^\s+(?:- )?uses: \S+/gm) || []) assert.match(u, /@[0-9a-f]{40}$/, u);
  assert.match(wf, /VERSION=8\.30\.1$/m);
  assert.match(wf, /SHA256=[0-9a-f]{64}\b/m);
  assert.match(wf, /sha256sum -c/);
  assert.match(wf, /"\$G" git --no-banner --redact /);
});

test("a pull request cannot weaken or hide: rules + ignore list from the base, inline allow not obeyed, empty folder", () => {
  assert.match(wf, /git show "\$base:\.gitleaks\.toml"/);
  assert.match(wf, /git show "\$base:\.gitleaksignore"/);
  assert.match(wf, /--ignore-gitleaks-allow/);
  assert.match(wf, /echo "gitdir: \$\(git rev-parse --absolute-git-dir\)" > "\$src\/\.git"/);
});

// ---- the real step, in throwaway repos ----
const FAKE = "ghp_" + "Zx9Qw3Er5Ty7Ui1Op4As6Df8Gh0Jk2Lz8Xc"; // a GitHub-token-shaped fake (36 after the prefix)
function repo() {
  const d = mkdtempSync(join(tmpdir(), "ss-"));
  const g = (...a) => execFileSync("git", a, { cwd: d, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  const commit = (file, text) => { writeFileSync(join(d, file), text); g("add", "-A"); g("commit", "-qm", file); return g("rev-parse", "HEAD"); };
  return { d, g, commit };
}
function run(d, env) {
  const tmp = mkdtempSync(join(tmpdir(), "ss-run-"));
  const summary = join(tmp, "summary.md");
  writeFileSync(summary, "");
  const r = spawnSync("bash", ["-c", scanScript()], {
    cwd: d, encoding: "utf8",
    env: { ...process.env, RUNNER_TEMP: tmp, GITHUB_STEP_SUMMARY: summary, DEFAULT_BRANCH: "main", FAIL_ON_FINDING: "false", ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  const n = Number((r.stdout.match(/secret scan: (\d+) finding/) || [])[1]);
  // Everything a reader can see: the log (stdout and stderr), the job summary and the uploaded report.
  const seen = [r.stdout, r.stderr, readFileSync(summary, "utf8"), readFileSync(join(tmp, "gitleaks-report.json"), "utf8")];
  rmSync(tmp, { recursive: true, force: true });
  for (const x of seen) assert.ok(!x.includes(FAKE.slice(4)), "the value must never appear");
  return { n };
}

test("a repository's first push scans every commit, not the last one only", () => {
  const { d, commit } = repo();
  commit("a.txt", `token = "${FAKE}"\n`); // the key is in the FIRST commit
  const after = commit("b.txt", "nothing here\n");
  assert.equal(run(d, { EVENT: "push", PUSH_BEFORE: "0".repeat(40), PUSH_AFTER: after }).n, 1);
  rmSync(d, { recursive: true, force: true });
});

test("a force push to the default branch (the old head is gone) scans everything the new head can reach", () => {
  const { d, commit } = repo();
  commit("a.txt", `token = "${FAKE}"\n`);
  const after = commit("b.txt", "rewritten\n");
  const gone = "1234567890abcdef1234567890abcdef12345678"; // the old head: not in the checkout any more
  assert.equal(run(d, { EVENT: "push", PUSH_BEFORE: gone, PUSH_AFTER: after }).n, 1);
  rmSync(d, { recursive: true, force: true });
});

test("a normal push scans before..after; a pull request its own commits; a manual run the whole history", () => {
  const { d, g, commit } = repo();
  const old = commit("a.txt", `token = "${FAKE}"\n`);
  const before = commit("b.txt", "x\n");
  const after = commit("c.txt", "y\n");
  assert.equal(run(d, { EVENT: "push", PUSH_BEFORE: before, PUSH_AFTER: after }).n, 0); // the old key is not in this push
  assert.equal(run(d, { EVENT: "pull_request", PR_BASE: before, PR_HEAD: after }).n, 0);
  assert.equal(run(d, { EVENT: "pull_request", PR_BASE: old + "~0", PR_HEAD: after }).n, 0);
  assert.equal(run(d, { EVENT: "workflow_dispatch" }).n, 1);
  g("checkout", "-qb", "side");
  const side = commit("d.txt", `token = "${FAKE}"\n`);
  assert.equal(run(d, { EVENT: "pull_request", PR_BASE: after, PR_HEAD: side }).n, 1);
  rmSync(d, { recursive: true, force: true });
});
