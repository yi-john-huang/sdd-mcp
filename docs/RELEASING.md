# Releasing

A merge from `develop` to `master` releases a new version. GitHub Actions bumps the version, tags it, creates a GitHub Release, and publishes the package to npm. Nobody needs to edit version numbers by hand.

## How a release flows

```mermaid
flowchart LR
    PR["PR: develop → master"] --> Prep["release-prepare.yml<br/>plans the version<br/>commits the bump to develop"]
    Prep --> Merge["Merge the PR"]
    Merge --> Pub["release-publish.yml<br/>npm publish<br/>tag + GitHub Release"]
```

1. You open a pull request from `develop` to `master`.
2. `release-prepare.yml` plans the next version. It commits `chore(release): prepare X.Y.Z` to `develop`. The pull request then contains the bump.
3. You review and merge the pull request.
4. `release-publish.yml` runs on `master`. It builds and tests the package. Then it publishes `X.Y.Z` to npm and creates the `vX.Y.Z` tag and GitHub Release.

`ci.yml` builds and tests every pull request to `develop` or `master`, and every push to `develop`. It runs two jobs on self-hosted runners with the label `sdd-mcp`:

| Job | Runner | How it runs |
|---|---|---|
| `test-macos` | The maintainer's macOS host | Directly, with Node.js 24 from `actions/setup-node` |
| `test-linux` | A Lima Linux VM (ARM64) on that host | `docker run --init` in the `js-ci-runner` image, as the runner's non-root user |

- The Linux job does not use a job-level `container:`. GitHub JavaScript actions such as `actions/checkout` cannot run in an Alpine container on an ARM64 runner.
- `--init` gives the container a process that reaps orphans. Without it, a killed grandchild stays a zombie and the process-tree test fails.
- The repository is public. A workflow run from any outside contributor needs maintainer approval before it can start on these machines. Read the diff before you approve.
- `release-prepare.yml` and `release-publish.yml` stay on GitHub-hosted runners, because npm trusted publishing needs a GitHub-hosted runner.

## How the version is chosen

The planner starts from the highest `vX.Y.Z` tag. It reads the Conventional Commit messages since that tag:

| Commits since the last tag | Bump |
|---|---|
| Any `type!:` subject or `BREAKING CHANGE:` footer | major |
| Any `feat:` or `feat(scope):` subject | minor |
| Anything else | patch |

To override the result, add one label to the pull request: `release:patch`, `release:minor`, or `release:major`. The planner fails when the pull request has more than one release label. A label change reruns the planner, and it replaces the earlier bump.

The planner always counts from the released tag. So a rerun gives the same target, and the job commits nothing when `develop` already holds that version and `[Unreleased]` is empty.

## What the bump changes

`scripts/release.mjs apply` writes the new version into these files:

- `package.json` and `package-lock.json` (root entries only)
- `.claude-plugin/plugin.json`
- `src/shared/version.ts`
- The `Current version:` line in `.spec/steering/tech.md`
- The `**Version**` line at the top of `ARCHITECTURE.md`
- Any `sdd-mcp-server@X.Y.Z` pin and `sdd-mcp-server-X.Y.Z.tgz` name in `README.md` and `docs/INSTALL-GUIDE.md` that names the previous version
- `CHANGELOG.md`: the `[Unreleased]` entries move into a dated `[X.Y.Z]` section, and an empty `[Unreleased]` section stays on top

The script does not write release prose. Update these parts by hand when a release needs them:

- The `> **vX.Y.Z** —` highlight line at the top of `README.md`
- The `Behavior changes by version` table in `docs/INSTALL-GUIDE.md`
- The `**Last Updated**` line at the top of `ARCHITECTURE.md`
- `INSTALL_RENDERER_VERSION` in `src/shared/version.ts`, when the rendered Skills, agents, or runtime entries change

Write changelog entries under `[Unreleased]` as you merge work to `develop`. The GitHub Release uses that section as its notes.

## Credentials

| Credential | Service | Used for | Setup |
|---|---|---|---|
| `RELEASE_TOKEN` secret | GitHub | `release-prepare.yml` pushes the bump commit to the protected `develop` branch. Nothing else uses it. | You create it once (step 1) |
| `GITHUB_TOKEN` | GitHub | `release-publish.yml` creates the tag and the GitHub Release | None. Actions provides it on each run |
| None | npm | `release-publish.yml` publishes the package | None. Trusted publishing uses a short-lived OIDC credential (step 2) |

No npm token exists anywhere in this pipeline.

## One-time setup

Do these steps once. Without them, the release jobs fail with an error that names the missing part.

The script `scripts/setup-release.sh` guides you through steps 1 to 3. It checks that you are a repository admin. It reads the token from a hidden prompt, checks it, and stores it as the secret. It creates the labels. Then it prints the values for step 2.

```bash
scripts/setup-release.sh
```

### 1. Release token for the bump commit

`develop` is protected, so the default Actions token cannot push to it. Branch protection does not apply to admins today (`enforce_admins` is off). So a token from an admin account should be able to push. The first release pull request confirms it. If you later turn on "Do not allow bypassing the above settings", this push stops working.

1. Create a fine-grained personal access token from an admin account of this repository.
2. Limit it to the `yi-john-huang/sdd-mcp` repository.
3. Give it the **Contents: Read and write** permission. It needs no other permission.
4. Store it as the Actions secret `RELEASE_TOKEN` (Settings → Secrets and variables → Actions).
5. Set a calendar reminder to rotate it before it expires.

Pushes made with this token start the CI workflow for the pull request. The prepare job runs again too, but it commits nothing because the version already matches.

### 2. npm trusted publishing

Trusted publishing uses a short-lived OIDC credential instead of a stored npm token. It also adds provenance to each published version.

1. Sign in to npmjs.com as a maintainer of `sdd-mcp-server`.
2. Open the package settings and add a trusted publisher of type GitHub Actions.
3. Enter the organization or user `yi-john-huang`, the repository `sdd-mcp`, and the workflow file name `release-publish.yml`. Leave the environment empty.

### 3. Labels

Create the labels `release:patch`, `release:minor`, and `release:major` in the repository. You only need them when you want to override the planned bump.

## When something fails

| Symptom | Cause | Fix |
|---|---|---|
| Prepare fails with "Add the RELEASE_TOKEN secret" | The secret is missing | Do setup step 1 |
| Prepare fails on `git push` with an authentication error | The token is expired or revoked | Create a new token and run `scripts/setup-release.sh` again |
| Prepare fails on `git push` with a protected-branch error | The token's account is not an admin, the token lacks Contents: Read and write, or admins can no longer bypass protection on `develop` | Use an admin account's token with Contents: Read and write. Check that "Do not allow bypassing the above settings" is off for `develop` |
| Publish fails with a 404 or an OIDC error | Trusted publishing is not configured for `release-publish.yml` | Do setup step 2, then rerun the job |
| Publish says "Nothing to release" | `package.json` holds a version that is already tagged and published | Open the release pull request from `develop` so that the prepare job runs |

The publish job checks npm and the tag separately. When one part already exists, the job skips it. So you can rerun a failed publish job safely.
