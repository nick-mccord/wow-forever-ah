# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## What is signed

Only `ForeverAH-Updater.exe`, the optional Windows updater for the ForeverAH addon (source in [`updater/`](updater/)). It is built from this repository's source by the [`release-updater`](.github/workflows/release-updater.yml) GitHub Actions workflow on a GitHub-hosted Windows runner, then submitted to SignPath for signing. Nothing else is signed: no other program, no third-party binary, and no build made outside that workflow.

The build uses only this repository's source and its open-source dependencies listed in `bun.lock`. It needs no secret: the public key the updater trusts for update signatures is committed at [`updater/keys/update-signing.pub`](updater/keys/update-signing.pub).

## Team roles

| Role | Member |
|---|---|
| Author (committer) | [nick-mccord](https://github.com/nick-mccord) |
| Reviewer | [nick-mccord](https://github.com/nick-mccord) |
| Approver | [nick-mccord](https://github.com/nick-mccord) |

All accounts in these roles use multi-factor authentication on GitHub and SignPath.

## Signing process

1. A maintainer pushes a release tag `updater-v<version>` (it must match `VERSION` in `updater/run.ts`, or the build fails).
2. The workflow runs the tests, builds the exe and submits it to SignPath.
3. The approver reviews the request, the source commit it was built from and the workflow run, then approves or rejects it by hand. **Every signing request is manually approved;** nothing is signed automatically.
4. The signed exe and its SHA-256 are published with the matching GitHub release.

## Privacy

The updater contacts only the guild site address the user enters in its setup window, to download the addon's price data and check for updates (whose `version.json` must carry a valid Ed25519 signature). It sends no telemetry or analytics, and transfers no information to any other networked system unless the user asks for it. It stores its settings locally on the user's computer. See [docs/addon.md](docs/addon.md) for what it reads and writes.
