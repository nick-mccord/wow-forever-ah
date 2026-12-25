# Configuration

Configuration comes from three places, later ones overriding earlier ones:

1. `config.json` (committed): shared defaults such as the ruleset and auction house.
2. `config.local.json` (gitignored): your personal values, such as the shared copy's public hostname, the backup target host and path, and Keychain item names. Copy the keys you need from `config.json` and override them here.
3. Environment variables: secrets and per-run overrides.

## Auction house

| Key | Meaning |
|---|---|
| `rulesetId`, `rulesetName` | Forever ruleset (1 PvP, 2 Normal, 3 Roleplay, 15 Roleplay PvP) |
| `faction` | Faction label shown in the UI |
| `houseIds` | Auction house IDs to snapshot; `bun identify.ts` helps find yours |
| `houseConfirmed`, `note` | Whether you've checked the house against in-game prices, and how |

## Local settings (`config.local.json`)

All keys are optional. Paths may start with `~/`.

| Key | Meaning | Default when unset |
|---|---|---|
| `timeZone` | IANA zone (for example `America/New_York`) for displayed times, event input without a zone, and the hour-of-week and 2-hour history buckets. Set it before collecting data: buckets already stored are not converted | `UTC` |
| `pollMinutes` | Minutes past each hour your scheduler runs `snapshot.ts` (0-59). Only used for the "next update" estimate in the header and `/api/status` | `[35, 55]` |
| `publicUrl` | Public URL of the shared copy, used by `abuse-watch.ts` for its liveness check and by `updater/build.ts` as the setup dialog's pre-filled guild site (env `FOREVER_AH_SITE_URL` wins) | liveness check skipped; the dialog starts empty |
| `publicHost` | Public hostname of the shared copy: the `Host` it accepts besides `127.0.0.1:<port>` and `localhost:<port>`, and the one non-local Origin allowed for its feedback write (env `WOW_AH_PUBLIC_HOST` wins) | host of `publicUrl`, else local names only |
| `allowedHosts` | Extra `Host` values (`host` or `host:port`, exactly as the browser sends them) that either copy accepts, and allows as a write Origin. Use it for a local reverse proxy that keeps the browser's `Host`, for example one adding HTTPS on another port. Any other `Host` gets 421 | local names only (plus `publicHost` on the shared copy) |
| `publicServices` | launchd labels of the shared-copy server and tunnel that `abuse-watch.ts` checks are running | service check skipped |
| `keychain.bnetAccount` | Keychain account holding the Battle.net client ID and secret | `wow-forever-ah` |
| `keychain.guildPassphrase`, `keychain.cookieSecret` | Keychain item names for the shared copy's passphrase and cookie secret | `wow-forever-ah-guild-passphrase`, `wow-forever-ah-cookie-secret` |
| `judgeCommand` | Command (argv array, no shell) that judges patch-note impact; it gets the prompt and section text as its last two arguments and prints JSON | sections are saved unjudged |
| `snapshotKillSwitch` | File whose presence makes `snapshot.ts` skip its run | `data/.snapshot-disabled` |
| `backupTarget` | `host:/path` that `deploy/backup.ts` copies backups to over ssh/rsync | backup fails with a clear message |
| `archiveTarget` | `host:/path` (or a local `/path`) where `retention.ts` archives raw history before deleting it (env `ARCHIVE_TARGET` wins) | `backupTarget` with its last path segment replaced by `archive` |
| `wcl.region`, `wcl.serverSlug` | Region and server slug the candidate page uses for Warcraft Logs lookups | `us`; the character's ruleset name, slugged (for example `pvp`) |

Example:

```json
{
  "publicUrl": "https://ah.example.com",
  "judgeCommand": ["my-llm-cli", "--json"],
  "backupTarget": "backup-host:/backups/wow-forever-ah"
}
```

## Battle.net credentials

Create a client at [develop.battle.net](https://develop.battle.net/access/clients) and supply:

- `BNET_CLIENT_ID` and `BNET_CLIENT_SECRET` as environment variables (a `.env` file in the project root is loaded by Bun and is gitignored), or
- on macOS, generic passwords in the Keychain. The item names and account are configurable; environment variables win when both are set.

## Shared copy secrets

The guest passphrase, cookie-signing secret and tunnel token are read from the macOS Keychain (item names configurable); there is no environment-variable path for the passphrase and cookie secret, so the shared copy currently needs macOS. Never commit them. See [shared-copy.md](shared-copy.md).

## Useful environment variables

| Variable | Effect |
|---|---|
| `AH_DB` | Point a CLI at another database (tests) |
| `SNAPSHOT_FORCE_FAIL=1` | Exercise snapshot's alert path without calling the API |
| `SNAPSHOT_STALE_HOURS` | Hours without fresh data before snapshot reports staleness (default 3) |
| `AH_BACKUP_SRC` | Back up another data directory read-only (testing) |
| `BACKUP_TARGET` | Overrides `backupTarget` |
| `ARCHIVE_TARGET` | Overrides `archiveTarget` |
| `WOW_AH_PUBLIC_HOST` | Overrides `publicHost` |
| `WFA_TEST_PASSPHRASE`, `WFA_TEST_COOKIE_SECRET` | Test suite only: replace the Keychain secrets for `serve.ts --public`, honoured only with an explicit `--db` that is not the live database |
| `PATCH_JUDGE_CMD` | Overrides `judgeCommand` (a JSON array) |
| `BNET_KEYCHAIN_ACCOUNT` | Overrides `keychain.bnetAccount` |
| `TUNNEL_KEYCHAIN_ITEM`, `CLOUDFLARED` | Tunnel token Keychain item and `cloudflared` path for `deploy/tunnel.sh` |
