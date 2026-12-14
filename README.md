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

## Tests
`node --test test/*.test.mjs` (the Test workflow runs it): the rules above, and the real scan step in throwaway git repositories.
