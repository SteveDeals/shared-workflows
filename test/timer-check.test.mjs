// The timer check (.github/workflows/timer-check.yml): what it must always be, and what it refuses.
// Run: node --test test/*.test.mjs   (needs git and python3, as the runner has)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const wf = readFileSync(join(ROOT, ".github/workflows/timer-check.yml"), "utf8");

// The Python the check step runs, as the runner sees it (between the heredoc lines of the step).
function checkScript() {
  const lines = wf.split("\n");
  const start = lines.findIndex((l) => l.trim() === "python3 - <<'PY'");
  const end = lines.findIndex((l, i) => i > start && l.trim() === "PY");
  assert.ok(start > 0 && end > start, "the check step holds one python heredoc");
  return lines.slice(start + 1, end).map((l) => l.slice(10)).join("\n");
}

// A throwaway repository: a base commit, then `change(dir)` committed on top. Returns what the check said.
function run(base, change, { approver = "Robin" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "timer-check-"));
  try {
    const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
    const put = (files) => { for (const [p, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), body); } };
    git("init", "-q", "-b", "main");
    put({ "README.md": "x\n", ...base });
    git("add", "-A"); git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");
    const r = change({ put, git, dir });
    git("add", "-A"); git("commit", "-qm", "change", "--allow-empty");
    const out = join(dir, ".out");
    const p = spawnSync("python3", ["-c", checkScript()], {
      cwd: dir, encoding: "utf8",
      env: { ...process.env, BASE_SHA: baseSha, HEAD_SHA: git("rev-parse", "HEAD"), APPROVER: approver, GITHUB_OUTPUT: out },
    });
    let hold = false;
    try { hold = /^hold=true$/m.test(readFileSync(out, "utf8")); } catch { /* no output file: no hold */ }
    return { code: p.status, text: p.stdout + p.stderr, hold, r };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const APPROVAL = (files, who = "Robin") => `# nightly export\n${who} said: yes, one nightly export\nWhen: 2027-01-01T09:30Z\nFiles: ${files}\n`;

test("it is a gate with the least rights: read the code, label the pull request, nothing else", () => {
  assert.match(wf, /\npermissions:\n  contents: read\n  pull-requests: write\n/);
  assert.match(wf, /runs-on:\n\s+description:[^\n]*\n\s+type: string\n\s+required: true\n/, "runs-on is required, no default");
  assert.match(wf, /approver:\n\s+description:[^\n]*\n\s+type: string\n\s+required: true\n/, "the caller names the approver");
  assert.match(wf, /persist-credentials: false/);
  assert.doesNotMatch(wf, /continue-on-error/, "a gate: nothing is allowed to fail quietly");
});

test("a change with no timer passes and is not held", () => {
  const r = run({}, ({ put }) => put({ "src/a.js": "export const a = 1;\n" }));
  assert.equal(r.code, 0, r.text); assert.equal(r.hold, false);
});

test("a new setInterval is refused, and the pull request is held", () => {
  const r = run({}, ({ put }) => put({ "src/poll.js": "setInterval(tick, 60000);\n" }));
  assert.equal(r.code, 1, r.text); assert.equal(r.hold, true);
  assert.match(r.text, /\+1 timer\(s\): src\/poll\.js\s+NO APPROVAL/);
  assert.match(r.text, /Robin said:/);
});

test("each kind the rule knows is refused", () => {
  const kinds = {
    "src/daemon.js": "async function main() {\n  while (true) {\n    await scan();\n    await sleep(60000);\n  }\n}\n",
    "src/cron.js": "const { schedule } = require('node-cron');\n",
    "deploy/x.timer": "[Timer]\nOnCalendar=hourly\n",
    ".github/workflows/n.yml": "on:\n  schedule:\n    - cron: '0 * * * *'\n",
    "migrations/1.sql": "SELECT cron.schedule('n', '* * * * *', 'select 1');\n",
    "src/q.js": "queue.add('x', {}, { repeat: { every: 60000 } });\n",
    "bin/w.sh": "#!/bin/bash\nwhile true; do\n  check\n  sleep 60\ndone\n",
  };
  for (const [p, body] of Object.entries(kinds)) {
    const r = run({}, ({ put }) => put({ [p]: body }));
    assert.equal(r.code, 1, `${p} should be refused: ${r.text}`);
  }
});

test("one timer out of one file and another into a second file is refused: judged file by file", () => {
  const r = run({ "src/old.js": "setInterval(tick, 1000);\n" }, ({ put, git }) => { git("rm", "-q", "src/old.js"); put({ "src/new.js": "setInterval(other, 1000);\n" }); });
  assert.equal(r.code, 1, r.text);
});

test("a renamed file, an edited timer line, a comment, a string, a test and a wait that ends all pass", () => {
  for (const change of [
    ({ git }) => git("mv", "src/old.js", "src/renamed.js"),
    ({ put }) => put({ "src/old.js": "setInterval(tick, 2000);\n" }),
    ({ put }) => put({ "src/c.js": "const x = 1; // setInterval(tick, 5) was here\nlog('no setInterval() here');\n" }),
    ({ put }) => put({ "tests/a.test.js": "setInterval(x, 1);\n" }),
    ({ put }) => put({ "src/lock.js": "async function take() {\n  for (;;) {\n    if (free()) return;\n    await sleep(2000);\n  }\n}\n" }),
  ]) {
    const r = run({ "src/old.js": "setInterval(tick, 1000);\n" }, change);
    assert.equal(r.code, 0, r.text); assert.equal(r.hold, false);
  }
});

test("a timer with an approval added in the SAME pull request passes, and is still held for a person to check", () => {
  const r = run({}, ({ put }) => put({ "src/poll.js": "setInterval(tick, 60000);\n", "docs/timer-approvals/nightly.md": APPROVAL("src/poll.js") }));
  assert.equal(r.code, 0, r.text); assert.equal(r.hold, true);
  assert.match(r.text, /approval: docs\/timer-approvals\/nightly\.md/);
});

test("an approval merged earlier does not pay for a later timer", () => {
  const r = run({ "docs/timer-approvals/nightly.md": APPROVAL("src/poll.js") }, ({ put }) => put({ "src/poll.js": "setInterval(tick, 60000);\n" }));
  assert.equal(r.code, 1, r.text);
});

test("an approval that does not name the file, lacks the words, lacks the time, or quotes someone else is refused", () => {
  for (const approval of [
    APPROVAL("src/other.js"),
    "When: 2027-01-01T09:30Z\nFiles: src/poll.js\n",
    "Robin said: yes\nFiles: src/poll.js\n",
    "Robin said: yes\nWhen: yesterday\nFiles: src/poll.js\n",
    APPROVAL("src/poll.js", "Someone"),
  ]) {
    const r = run({}, ({ put }) => put({ "src/poll.js": "setInterval(tick, 60000);\n", "docs/timer-approvals/n.md": approval }));
    assert.equal(r.code, 1, approval + "\n" + r.text); assert.equal(r.hold, true);
  }
});

test("two timers, one approved: refused, and it says which one has none", () => {
  const r = run({}, ({ put }) => put({ "src/a.js": "setInterval(a, 1);\n", "src/b.js": "setInterval(b, 1);\n", "docs/timer-approvals/a.md": APPROVAL("src/a.js") }));
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /src\/b\.js\s+NO APPROVAL/); assert.match(r.text, /src\/a\.js\s+approval:/);
});

// The label step's shell script, as the runner sees it.
function holdScript() {
  const lines = wf.split("\n");
  const name = lines.findIndex((l) => l.includes("name: Hold a pull request whose timer count rises"));
  const start = lines.findIndex((l, i) => i > name && /^ {8}run: \|$/.test(l));
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && !l.startsWith("          ")) break;
    out.push(l.slice(10));
  }
  return out.join("\n");
}
function hold(httpCode) {
  const dir = mkdtempSync(join(tmpdir(), "timer-hold-"));
  try {
    // a stand-in for curl: prints the HTTP code the step asks for with -w, and records that it was called
    writeFileSync(join(dir, "curl"), `#!/bin/sh\necho called >> "${dir}/calls"\nprintf '%s' '${httpCode}'\n`, { mode: 0o755 });
    return spawnSync("bash", ["-c", holdScript()], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "t", REPO: "o/r", PR: "5", LABEL: "hold" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the hold label fails CLOSED: when it cannot be put on, the step fails, so an approved timer is never green without its hold", () => {
  const ok = hold("200");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /label 'hold' is on pull request #5/);
  for (const code of ["403", "404", "000", ""]) {
    const r = hold(code);
    assert.equal(r.status, 1, `HTTP ${code} must fail: ${r.stdout}`);
    assert.match(r.stdout, /::error::could not put the label/);
  }
  assert.match(wf, /if: always\(\) && steps\.check\.outputs\.hold == 'true'/, "it runs when the check passed AND when it failed");
});

test("the token reaches git through a helper that reads the environment: never a header, a command line or git's configuration", () => {
  assert.doesNotMatch(wf, /extraheader|base64|AUTHORIZATION: basic/i);
  assert.match(wf, /GIT_ASKPASS="\$askpass" GIT_TERMINAL_PROMPT=0 git fetch -q origin "\$sha"/);
  assert.match(wf, /rm -f "\$\{askpass:\?\}"/, "and the helper is removed");
  // the helper itself: asked for a user name it says x-access-token, asked for a password it prints the token
  const line = wf.split("\n").find((l) => l.includes("Username*"));
  const body = line.match(/printf '%s\\n' '(#!\/bin\/sh)' '(.*)' > "\$askpass"/);
  assert.ok(body, "the helper is written by one printf");
  const dir = mkdtempSync(join(tmpdir(), "timer-askpass-"));
  try {
    writeFileSync(join(dir, "a"), `${body[1]}\n${body[2]}\n`, { mode: 0o700 });
    const ask = (q) => spawnSync(join(dir, "a"), [q], { encoding: "utf8", env: { ...process.env, GH_TOKEN: "tok-123" } }).stdout.trim();
    assert.equal(ask("Username for 'https://github.com': "), "x-access-token");
    assert.equal(ask("Password for 'https://x-access-token@github.com': "), "tok-123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

