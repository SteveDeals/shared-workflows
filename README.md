# shared-workflows

Shared GitHub Actions workflows. Public, so that public and private repositories can both call them. It holds no secret.

## Secret scan: `.github/workflows/secret-scan.yml`

[gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 (checksum checked) over the new commits, **values redacted**. It **reports only**: the check stays green whatever it finds, until a caller passes `fail-on-finding: true`.

| event | what it scans |
|---|---|
| pull request | the pull request's own commits (merge base → head) |
| push | the pushed commits; a new branch: what is not on the default branch yet; a force push to the default branch or a repo's first push: everything the new head can reach |
| Run workflow (manual) | the whole history of every branch |

The rules come from the repo's `.gitleaks.toml` on the BASE (gitleaks' defaults when there is none), and so does `.gitleaksignore`. An inline `gitleaks:allow` is not obeyed. A pull request cannot loosen the rules that judge it or hide its own finding.

A finding is listed in the job summary (rule, file, line, commit) and in the `gitleaks-report` artifact. A real key: rotate it, then take it out of the code. A fake one: an allowlist entry in `.gitleaks.toml` with its reason, or its fingerprint in `.gitleaksignore`.

### Add it to a repository
One file, `.github/workflows/secret-scan.yml`. Pin this repo by commit SHA:

```yaml
name: Secret scan
on:
  pull_request: {}
  push:
    branches: [main]        # the repo's default branch
  workflow_dispatch: {}
permissions:
  contents: read
jobs:
  secret-scan:
    uses: SteveDeals/shared-workflows/.github/workflows/secret-scan.yml@<commit sha>
    with:
      runs-on: '"ubuntu-latest"'          # a public repository
      # runs-on: '["self-hosted","<label>"]'   # a private repository, on its own runner
```

Inputs: `runs-on` (JSON, **required** — there is no default, so each caller states its runner), `fail-on-finding` (default `false`). The check is named `secret-scan / Secret scan (report only)`.

**Runner.** A public repository must use GitHub's own runner (the default). Never pass a self-hosted runner from a public repository: a pull request from a fork would run on that machine. A private repository may pass its own (`'["self-hosted","<label>"]'`).

## Push deploy: `.github/workflows/push-deploy.yml`

Builds an app's image, pushes it to ghcr.io, and tells the app's host to run it. It runs **only on a push to the caller's default branch**: on anything else both jobs are skipped, so a caller that forgets its own `if:` cannot deploy a pull request.

1. **publish**: checks every input first, then `docker build` with `--build-arg APP_REVISION=<sha>` and the OCI labels `source` and `revision`; tags `<image>:<sha>` and `<image>:<branch>`; logs in to ghcr.io with the caller's `GITHUB_TOKEN` (on stdin); pushes both tags; then always logs out and removes the local tags. Docker's config lives in the job's own temp folder.
2. **deploy**: runs `deploy-command` as an argv array with `<app> <sha>` on the end (no shell reads the words, nothing is `eval`ed). If the command fails, the job fails. Then, when `health-url` is set, it asks that URL up to 24 times, 5 s apart, each try with a 5 s limit (two to four minutes in all): it must answer 2xx, and if the answer is JSON with a `revision` field, that must be the deployed sha.

**Rollback is the deploy command's job.** The command on the host must check the app, put the previous version back by itself when the deploy fails, and exit non-zero. This workflow does not roll back.

### Add it to a repository
In the app's CI workflow, after its tests. Pin this repo by commit SHA:

```yaml
concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}   # a deploy is never cut off half way

jobs:
  # … lint, test, a gate job …
  deploy:
    needs: [ci-gate]
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'   # optional: the workflow checks this too
    permissions:
      contents: read
      packages: write          # to push the image to ghcr.io
    uses: SteveDeals/shared-workflows/.github/workflows/push-deploy.yml@<commit sha>
    with:
      runs-on: '["self-hosted","<label>"]'
      app: <app>
      image: ghcr.io/<owner>/<name>
      deploy-command: '["sudo","-n","-u","<user>","/usr/local/bin/<deploy-script>"]'
      health-url: https://<app host>/healthz
```

| input | | what |
|---|---|---|
| `runs-on` | **required**, JSON, no default | the runner that builds and may run the deploy command, e.g. `'["self-hosted","<label>"]'` |
| `app` | **required** | the app name given to the deploy command: `^[a-z0-9][a-z0-9-]{0,62}$` |
| `image` | **required** | `ghcr.io/<owner>/<name>`, lowercase, no tag, no digest |
| `deploy-command` | **required** | a JSON array of words; `<app> <sha>` are added on the end |
| `health-url` | default empty | an `https://` URL checked after the deploy; empty = no check. Leave it empty when the runner cannot reach the app's public address (a runner on the same host behind a network wall, say): the deploy command's own health check, and its rollback, then decide. |
| `context` | default `.` | the build context, inside the repository |
| `dockerfile` | default `Dockerfile` | the Dockerfile, from the repository root |
| `build-args` | default empty | extra `NAME=value` lines. Never a secret: build args stay in the image |
| `build-secret-id` | default empty | the id the Dockerfile reads the build secret by (`RUN --mount=type=secret,id=<id>`); `^[a-z0-9_]{1,64}$` |

Secret (optional): `build-secret`, for a build that needs one (a read token for a private package, say). docker gets it as a file by `build-secret-id` (a 600 file in the job's temp folder, removed when the step ends), never as a build arg, so it stays out of the image and its history. Set both or neither. Only the build step sees it; the deploy job sees no secret. The caller passes it as:

```yaml
    secrets:
      build-secret: ${{ secrets.<YOUR_SECRET> }}
    with:
      build-secret-id: <id>
```

The Dockerfile reads it in the one `RUN` that needs it, and leaves nothing of it in the layer:

```dockerfile
RUN --mount=type=secret,id=<id> <command that reads /run/secrets/<id>>
```

**Permissions.** The calling job must grant `contents: read` and `packages: write` (the workflow can only use what the caller grants). The deploy job itself gets no token rights. The runner needs `docker`, `jq` and `curl`.

**Runner.** Use your own runner, on a private repository only: a deploy command runs on it.

## Timer check: `.github/workflows/timer-check.yml`

A gate: a pull request may not add a timer. It reads the pull request's own diff and counts, file by file, the timers the change adds and removes (`setInterval`, a cron library or cron line, a systemd timer unit, a repeating queue job, a database cron, an endless loop that sleeps). A file whose count rises fails the check. Comments, text inside quotes, tests and docs do not count, and a timer taken out of one file does not pay for a new one in another.

The way through: the same pull request adds `docs/timer-approvals/<name>.md` with three lines:

```
<approver> said: <their words>
When: 2027-01-01T09:30Z
Files: src/jobs/export.js
```

An approval merged earlier does not count, and one that does not name the file does not count. Whenever a count rises, approved or not, the pull request gets the `hold` label, so a person checks the quoted words before it merges.

### Add it to a repository

```yaml
name: Timer check
on:
  pull_request: {}
permissions:
  contents: read
  pull-requests: write
jobs:
  timer-check:
    uses: SteveDeals/shared-workflows/.github/workflows/timer-check.yml@<commit sha>
    with:
      runs-on: '["self-hosted","<label>"]'   # a private repository, on its own runner
      approver: '<first name of the person who may approve a timer>'
```

Inputs: `runs-on` (JSON, **required**), `approver` (**required**), `hold-label` (default `hold`). The check is named `timer-check / No new timer`. It does not see a timer hidden behind a helper function.

## Tests
`node --test test/*.test.mjs` (the Test workflow runs it): the rules above, the real scan step in throwaway git repositories, and the real push-deploy steps (the input check, the deploy step with a fake command, the health check against a local server). Only the tests set `PUSH_DEPLOY_TEST=1`: it lets the health check use `http://127.0.0.1` and a short wait.
