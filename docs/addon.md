# ForeverAH addon

ForeverAH is a WoW addon for WoW: Forever that shows this app's prices in item tooltips and helps price auctions when posting. The prices are built into the addon (`Data.lua`), exported from the same `loadPricing()` the website uses, so the tooltip's market value is the website's value to the copper. Players don't need to scan the auction house in game.

## Install

1. Download the zip: the **ForeverAH addon** link in the site footer (`/addon/ForeverAH.zip`, rebuilt at most hourly), or the CurseForge copy (prices from the day it was packaged).
2. Unzip into the Forever client's `Interface/AddOns` folder, so you end up with `Interface/AddOns/ForeverAH/ForeverAH.toc`.
3. In game, `/reload` (or log in). `/fah` prints the commands and how old the prices are.

To refresh prices, download the zip again and overwrite the folder, or let the [desktop updater](#desktop-updater-windows) do it every hour. Settings are kept, since they live in `WTF/.../SavedVariables/ForeverAH.lua`. That file holds three on/off settings and nothing else: the addon caches no scans or per-item data in SavedVariables, so it can't grow (live Rescan results live in memory and are dropped when the AH closes).

## Desktop updater (Windows)

WoW addons have no network access, so the prices in Data.lua are frozen at download time. **ForeverAH for Windows** (`ForeverAH-Updater.exe`) refreshes `Interface\AddOns\ForeverAH\` from the guild site every hour in the background, and adds a desktop icon that updates and then starts the game. New prices show up at the next `/reload` or login (WoW reads Data.lua only when the UI loads, and the tooltip's "prices Xh old" line comes from the `updated` field inside it, so it is right after every swap). No terminal is ever needed: the exe has no console window, and setup is a normal Windows dialog.

### Install (download, double-click, done)

1. Download **ForeverAH for Windows** from the site footer (`/addon/ForeverAH-Updater.exe`, behind the passphrase on the guild copy).
2. Double-click it. **SmartScreen warning:** the exe is not code-signed, so Windows shows "Windows protected your PC / Unknown publisher". Click **More info → Run anyway**. (Signing needs a paid certificate; until then this warning is expected. If you'd rather not, keep using the zip.)
3. The **ForeverAH setup** dialog opens:
   - **Guild site**: prefilled with your guild site's address when the exe was built with one (`bun updater/build.ts` reads env `FOREVER_AH_SITE_URL`, else config `publicUrl`); otherwise type it in, e.g. `https://ah.example.com`.
   - **Guild passphrase**: from Discord (masked).
   - **WoW folder**: filled in when a likely install is found under the usual World of Warcraft paths; otherwise **Browse…** to the folder that holds `Interface\` (picking `Interface` or `Interface\AddOns` itself also works).
   - **Game to start**: leave blank to detect it, or **Browse…** to pick the program the icon should start.
   - Four boxes, all ticked: **Keep prices fresh every hour**, **Create desktop icon**, **Update when I start WoW from the ForeverAH icon**, **Run an update now**.
4. Press **Save**. It logs in with the passphrase first; a wrong passphrase, an unreachable site or a folder that isn't a WoW folder shows a red message in the same dialog. Then, with no further steps, it copies itself to `%LOCALAPPDATA%\ForeverAH\`, registers the hourly task, creates the **ForeverAH** desktop icon and runs the first update. A message box says how it went, e.g. "ForeverAH is set up. Prices updated, from 12 min ago."
5. You can delete the downloaded file now: the task and the icon use the copy in `%LOCALAPPDATA%\ForeverAH\`.

**Settings later:** double-click the exe again (the downloaded one, or `%LOCALAPPDATA%\ForeverAH\ForeverAH-Updater.exe`). The same dialog opens prefilled, as **ForeverAH settings**, with the last update's result. Leave the passphrase blank to keep the saved one. Unticking a box removes what it added (the task, or the icon).

### The desktop icon

`ForeverAH.lnk` on your Desktop (the real one, found with `[Environment]::GetFolderPath('Desktop')`, so OneDrive's redirected Desktop works) runs `ForeverAH-Updater.exe --launch`, with the exe's own icon (an original gold "F" emblem, `updater/icon/forever-f.svg`). It updates first, but waits at most 15 seconds, then starts the game whether the update worked, failed or is still running. A slow update finishes in the background (every write is an atomic swap, so the game never reads a half-written file); failures go in the log. The launch itself is logged too: `launch: started <path> (pid N)`, or `launch: failed: <reason>`. The icon watches the game for 3 seconds after starting it, so a program that dies at once is logged as failed (with its exit code) and a message box says so. One that closes at once with code 0 (a launcher handing off) counts as started, but the log line says it closed. With **Update when I start WoW** unticked, the icon just starts the game (`--launch --no-update`).

**Which program it starts:** the chosen **Game to start** if one was picked. Otherwise, each time, the newest `Wow*.exe` or `*Forever*.exe` in the WoW folder (next to `Interface\`), skipping launchers, crash reporters, uninstallers and Battle.net helpers. Forever's client exe name isn't confirmed, hence the pattern. If none is found, Battle.net (`Battle.net Launcher.exe` or `Battle.net.exe` under Program Files (x86) or Program Files). If nothing is found at all, Save says so and asks you to Browse.

### Uninstall

Double-click the exe, then **Uninstall** (with a Yes/No confirmation). It removes the hourly task, the desktop icon, `%APPDATA%\ForeverAH\` and `%LOCALAPPDATA%\ForeverAH\`. When it is run from the copy in `%LOCALAPPDATA%`, which Windows won't let a running program delete, a hidden PowerShell waits for ForeverAH to close (including the "uninstalled" message box), then removes that folder. It is started as a grandchild process, because Bun can't start a PowerShell that outlives it: a `detached` PowerShell has no console and exits at once, and a normal child is killed with Bun's job object (both seen on a Windows test machine). The addon stays in `AddOns\ForeverAH\`; delete that folder by hand if you want it gone (or `uninstall --purge`).

### A protected game folder (Program Files)

If the WoW folder is under `Program Files` and Windows doesn't let your user write there, ForeverAH can't update the addon. **Save** checks for this: it creates `AddOns\ForeverAH\` if it is missing and writes and deletes one test file in it. If Windows refuses, it asks once: *"Windows protects this folder. Allow ForeverAH to fix the permissions? (needs admin)"*.

- **Yes:** Windows shows its UAC prompt. After you allow it, one elevated PowerShell creates `AddOns\ForeverAH\` if needed and gives **your own Windows account only** (its SID, read before elevating, so it stays right when an admin approves the prompt for you) **Modify** on that one folder (inherited by its files). No other local user gets access. Nothing else in the game folder changes. Setup checks the folder again and runs the first update.
- **No**, UAC declined, or the fix failed: settings are still saved, the first update is skipped (it could only fail), and the message box gives the steps to do it by hand (create the folder, then Properties > Security > Edit > Add your own user name > Modify). Running the exe again offers the fix again.
- **Hourly updates** into a protected folder log `AddOns folder is write-protected (<path>); open ForeverAH settings to fix`, not a raw `EPERM`.

The elevated script is a constant too. An elevated process gets a fresh environment and no stdin, so its one input, the folder path, goes in as base64 inside the CLIXML argument list of `powershell.exe -EncodedArguments` (the mechanism PowerShell's own `Start-Job` uses) and is read only as `$args[0]`; the caller's SID crosses the same way as `$args[1]` and must be a user-account SID (`S-1-5-21-...` or `S-1-12-1-...`), never a group. It refuses anything that isn't an existing `...\Interface\AddOns` folder's `ForeverAH` child, refuses a `ForeverAH` that is a file, and refuses when the target or any parent folder is a link (junction or symlink). Its exit code says what happened; the non-elevated side checks by writing again.

All temp files live inside `AddOns\ForeverAH\`, so write access to that folder alone is enough.

### What is stored where

| Path | What |
|------|------|
| `%APPDATA%\ForeverAH\config.json` | Site URL, WoW and AddOns folders, chosen game program, the four boxes, where the exe copy and the icon are, and the passphrase encrypted with Windows DPAPI (readable only by your Windows user on this PC). If DPAPI fails, it is stored plainly, and setup's closing message (and `%TEMP%\ForeverAH-setup.log`) says so. |
| `%APPDATA%\ForeverAH\state.json` | Last run and result, installed version and file list, and the site session cookie (DPAPI-encrypted, 30 days). |
| `%APPDATA%\ForeverAH\updater.log` | One line per run, capped at 64 KB (oldest lines trimmed). |
| `%LOCALAPPDATA%\ForeverAH\ForeverAH-Updater.exe` | The one installed copy of the program (~82 MB, a full Bun runtime), replaced in place (temp file and rename) when a newer download is set up. Machine-local, so it isn't roamed. |
| `Desktop\ForeverAH.lnk` | The icon (if ticked). |
| `Interface\AddOns\ForeverAH\` | The addon itself. |
| Task Scheduler → `ForeverAH-Updater` | Hourly, runs `"<%LOCALAPPDATA%\ForeverAH\ForeverAH-Updater.exe>" --once` (no window: the exe is a GUI-subsystem program). |

Nothing else: no installer, no registry keys, no caches, no second copy of the exe once the download is deleted.

### No-bloat guarantees, and how they're enforced

- **At most 3 files in `%APPDATA%\ForeverAH\`** (the three above) and **one in `%LOCALAPPDATA%\ForeverAH\`** (the exe). Config and state are rewritten in place through a temp file and a rename. The exe copy goes through a temp file and a rename too, and the temp file is deleted if the copy fails.
- **No piling-up downloads.** Downloads are held in memory (Data.lua ~500 KB, the zip ~200 KB). Each target file is written to one temp file named `.ForeverAH-tmp-*` in `AddOns\ForeverAH\` (same folder tree, so the rename is atomic, and the only folder ForeverAH needs to write to), its sha256 is checked against the signed version.json, and it is renamed over the old file. Every temp file a run creates is deleted in a `finally`, on success and on error, and each run also deletes any `.ForeverAH-tmp-*` straggler older than an hour (a run killed mid-write). `updater/core.ts`, tested in `test/updater.test.ts`.
- **No backups or old versions.** The rename replaces the file in place.
- **No redundant downloads.** Each hour the updater fetches `/addon/version.json` (a few hundred bytes) and compares hashes with the local files. Same hashes: no download at all. Only prices changed: just Data.lua (about 175 KB gzipped), sent with `If-None-Match`, so a stale version.json still gets a 304. Addon code changed (TOC version or any shipped file's hash): the zip.
- **Only its own files.** A zip update writes only the files inside the zip's `ForeverAH/` folder, and removes only files the previous version shipped (or top-level `.lua`/`.toc`/`.xml` files) that the new version doesn't. Other addons and anything outside `AddOns\ForeverAH\` are never touched (zip entries with `..`, other folders or backslashes are refused).
- **Gentle on the server.** Every request has a 30s timeout. A failed hourly run logs one line and retries once after 5 minutes, then waits for the next hour. A refused login is not retried for 6 hours. The icon's update and the setup's first update never retry.

### Signed updates

The updater installs only what the site's signing key signed. `version.json` carries an Ed25519 `signature` over every field it holds (version, market time, the sha256 and size of `ForeverAH.zip` and `Data.lua`, and each shipped file's sha256), and every download must match those signed hashes and sizes. A server, tunnel or CDN that is tampered with can withhold updates, but it can't make players install code or prices the key holder didn't sign. The updater refuses, and logs why, when the signature is missing or wrong, when a download doesn't match, when the build has no trusted key, when `version.json` names a file outside `ForeverAH\` (`..`, absolute paths, drive letters), when a download is larger than its signed size (20 MB hard cap), or when the zip would unpack past its declared sizes (20 MB total). It also refuses a site URL that isn't `https://` (plain `http://` only for `127.0.0.1`/`localhost`, for testing), and a `version.json` over 64 KB. Code: `lib/addon-sign.ts`, `updater/run.ts`; tests: `test/updater-trust.test.ts`.

- **Replay:** each PC records the newest signed `version` and `dataUpdated` it has installed, and refuses a validly signed `version.json` that is older on either (an archived signature replayed to roll back the addon code or the prices). So never ship a lower version number on purpose: bump it instead. A signed feed that stops moving (the current file replayed forever) is not refused, but every run logs a warning once the signed price data is more than 48 hours old.
- **What the signature does and doesn't cover:** it protects players against a tampered tunnel, CDN or proxy. The key lives on the machine that serves and signs hourly, readable by any process running as that user, so it does not protect against a compromised serving host. The exe itself is not covered by any signature (it isn't Authenticode-signed); the download page shows its sha256 so players can compare it with the one posted in the guild Discord.
- **Changing the site URL:** setup sends the saved passphrase and session cookie only to the site they were saved for. A different site (scheme, host or port) needs the passphrase typed again, and the old cookie is dropped.

- **Private key:** only on the build machine, in the macOS Keychain (generic password, service `forever-ah-signing-key`, account `wow-forever-ah`). `bun updater/keygen.ts` creates it if absent and prints only the public key; it never touches the repo or `dist/`. `addon-package.ts` (run by the server) reads it to sign each `version.json`; with no key it writes an unsigned one and warns, and updaters refuse it. On a non-macOS host, `FOREVER_AH_SIGNING_KEY` (base64 PKCS#8) supplies it instead.
- **Public key:** `bun run build:updater` derives it from the private key and embeds it in the exe (`--define`); the build refuses to run without one. The build log prints the key(s) the exe trusts. The same public key is committed at `updater/keys/update-signing.pub` (public by design), which is the only key source for the CI build (`--ci`); a local build warns when its signing key isn't listed there.
- **Rotating the key** (planned, or after a leak):
  1. Note the current public key (`bun updater/keygen.ts`).
  2. Move the old Keychain item aside (`security delete-generic-password -s forever-ah-signing-key -a wow-forever-ah`, after exporting it if you want a transition), then run `bun updater/keygen.ts` to make the new one.
  3. Update `updater/keys/update-signing.pub` (for a planned rotation list both keys), then rebuild the exe. For a planned rotation of a local build, set `FOREVER_AH_EXTRA_PUBKEYS=<old public key>` so the new exe trusts both. After a leak, don't: the old key must stop working.
  4. Restart the server so the next `version.json` is signed with the new key, and ask players to download the new exe and run it once (it replaces its installed copy). Old exes refuse updates signed by the new key, by design; they keep their last good install.

### How it authenticates

The same way a browser does: `POST /login` with the guild passphrase, keep the `__Host-fah_session` cookie (30 days), send it as a `Cookie` header. On a 401 it logs in again. No second secret, nothing in any URL. Setup checks the passphrase by actually logging in before it saves anything. The trade-off: the passphrase sits on each player's PC (DPAPI-encrypted), so rotating it (which logs every browser out) also stops every updater until its owner opens settings and types the new one; the log and the settings dialog say so. `/addon/version.json` and `/addon/Data.lua` answer an expired session with a 401 instead of the login page, so the updater can tell.

### No shell, no injection

The dialogs and the shortcut are PowerShell scripts (`updater/gui.ts`) run as `C:\Windows\System32\conhost.exe --headless C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -Command <constant script>`. Every value (passphrase, paths, URL) goes in as base64 JSON in the `FAH_IN` environment variable and comes back as base64 JSON in a temp file named by `FAH_OUT`, which is deleted at once. DPAPI (`updater/platform.ts`) uses stdin/stdout the same way. Tests assert the scripts contain no `${`, no backtick, and read only their data variables. The only elevated script (the protected-folder fix above) and the delayed delete are the only ones allowed `Start-Process`, and tests pin exactly how. The shortcut's paths are set as WScript.Shell properties, its arguments are constant flags. The game is started with an argument array (`Bun.spawn([exe], { detached: true })`), the task with `schtasks.exe` and an argument array; its `/TR` quotes the exe path, and a path containing `"` or `%` (which Task Scheduler would expand) is refused rather than escaped. Why `conhost --headless` and not a hidden window: Windows applies "start hidden" to the first window a program shows, which was the setup form (the "double-click does nothing" bug). Every Windows program the updater starts (conhost, PowerShell, schtasks) is named by its full System32 path from `%SystemRoot%`, with System32 as the working folder, so an exe of the same name dropped next to the download (usually in Downloads) can't run in its place.

### Command line (power users, tests)

`--once` (one update; what the task runs) · `--launch [--no-update]` (the icon) · `settings` (the dialog) · `status` · `setup --url URL --addons DIR` (non-interactive; passphrase from `FOREVERAH_PASSPHRASE`) · `install` / `uninstall [--purge]`. The exe has no console, so on Windows their output only shows when redirected (`ForeverAH-Updater.exe status | more`); the log has every run. `bun updater/main.ts ...` runs the same code on macOS for testing (config in `~/Library/Application Support/ForeverAH`, or `FOREVERAH_HOME`; exe home `FOREVERAH_EXE_HOME`).

### Server side

`addon-package.ts --out data/addon/ForeverAH.zip --no-tree` (run by serve.ts at most hourly) also writes `data/addon/Data.lua` and `data/addon/version.json` (`{ version, dataUpdated, zipSha256, zipBytes, dataSha256, dataBytes, files }`; `files` maps each shipped file except Data.lua to its sha256; `signature` is the Ed25519 signature described under [Signed updates](#signed-updates)). The zip's timestamps are the market time, so the same prices give the same zip bytes. `/addon/ForeverAH.zip`, `/addon/Data.lua` (gzip when accepted), `/addon/version.json` and `/addon/ForeverAH-Updater.exe` all send a strong ETag (the file's sha256, with `-gz` on a gzipped body) and answer a matching `If-None-Match` with 304 (`lib/addon-serve.ts`).

### Building the exe

`bun run build:updater` (`updater/build.ts`): `bun build --compile --target=bun-windows-x64 --windows-hide-console` into `dist/ForeverAH-Updater.exe` (~82 MB) plus `dist/ForeverAH-Updater.exe.gz` (~38 MB), which the server sends to browsers that accept gzip. It is rebuilt when the updater code changes, not per request or per hour. It needs the signing key (see [Signed updates](#signed-updates)) to embed the public key.

`bun updater/build.ts --ci` is the release build, run only by [`.github/workflows/release-updater.yml`](../.github/workflows/release-updater.yml) on a GitHub-hosted Windows runner for SignPath signing ([CODE_SIGNING_POLICY.md](../CODE_SIGNING_POLICY.md)). It uses Bun's native `--windows-*` flags (no PE patching), embeds only the keys in `updater/keys/update-signing.pub`, sets no default guild site (the setup window asks), writes no `.gz`, and fails if a `updater-v*` tag doesn't match `VERSION` in `updater/run.ts`. Both paths share `updater/build-config.ts` (tested in `test/updater-build.test.ts`).

Icon and metadata: on Windows the build passes Bun's `--windows-icon=updater/icon/forever-f.ico --windows-title=ForeverAH --windows-publisher=ForeverAH --windows-description=... --windows-version=...`. Bun refuses those flags when cross-compiling (bun 1.4.2: "only available when compiling on Windows"), so on macOS `updater/pe-resources.ts` writes the same icon group and VS_VERSIONINFO into the exe's existing `.rsrc` section in place (Bun's own ~270 KB icon makes room; no other section moves) and fixes the PE checksum. The build then checks the result: GUI subsystem, all 7 icon images present byte for byte, product and company name. Checked independently with Python's `pefile` once (resources, version strings, checksum).

The icon is an original design, not any game's logo: a round emblem with a beveled gold rim on dark blue stone and a gold serif **F**. Its source is `updater/icon/forever-f.svg`. `bun updater/icon/build-icon.ts` renders it with resvg at 16, 24, 32, 48, 64, 128 and 256 px (the rim studs and inner ring are dropped at 16 and 24 px so the F stays legible), then packs `updater/icon/forever-f.ico` (PNG entries; `updater/icon/ico.ts`) and the site's `web/favicon.ico` (16 to 48 px).

## Tooltip lines

| Line | Meaning |
|------|---------|
| **Market value** | What you'd receive per unit after the 5% AH cut. It follows the current price, except a fresh spike or a thin market, which are held at the 7-day median. It never goes below vendor price. With a stack (bag items), the stack total is shown in brackets. Labels: *(vendor)* means vendoring pays more, or the item has fewer than 3 listings. *(slow seller)* means nothing sold in 7 days, so the value is halved. *(vendor; odd listings)* means the listings look like gold-seller posts, so the value falls back to vendor. |
| **AH now** | The latest p20 asking price per unit, before the cut, and its % against the 7-day median p20. |
| **Listings now** | Listings in the latest scan, with estimated units sold per day over the last 7 days. |
| Anomaly warning | Spike (well above the 7-day median, valued at the median), Dip (well below it), Thin market (few listings, valued at the median), Buyout in progress (listings vanishing while the price rises), or New price level (high for 2h+, valued at it). The rules are in `lib/anomaly.ts`. |
| **Vendor** | Vendor sell price. Turn it off with `/fah vendor` if your client already shows it. |
| *ForeverAH: prices 2h old* | Age of the built-in data: the market time of the newest scan in it. |

## Posting helper

Open the AH and put an item in the Auctions tab's sell slot. A panel appears to the right of the AH window showing:

- **Suggested** price per unit, and the reason for it.
- **Lowest**: the cheapest listing per unit from the built-in data (with its age), or from a live rescan. Also the 7-day median.
- **Use suggested** fills Blizzard's bid and buyout boxes. Bid and buyout are set to the same price, and the price is multiplied by the stack size when the AH is set to price per stack. **It does not post.** You click Blizzard's **Create Auction** yourself. ForeverAH never posts, bids, buys or chains actions.

The rule (`lib/addon-suggest.ts`, mirrored line for line in `addon/ForeverAH/Suggest.lua`):

1. Undercut the lowest current buyout per unit by 1 copper.
2. If that lowest listing is a dip (under 0.7 × the 7-day median, the same threshold as the site's Dip flag), hold at the median instead.
3. If nothing is listed: the 7-day median, else the last p20.
4. Never go below vendor. The floor is `ceil(vendor / 0.95)`, the price that nets the vendor price after the 5% cut. Below that you'd do better at a vendor, and the reason says so.

Both implementations are checked against one case table, `addon/ForeverAH/SuggestCases.lua`. `bun test` (test/addon.test.ts) runs the TypeScript side on it, and `/fah selftest` runs the Lua side in game.

### Rescan button

**Rescan** sends one AH search for exactly this item's name (first page, cheapest per unit first where the client supports sorting). It then replaces "Lowest" with the cheapest live buyout per unit from other players; your own listings are skipped. It runs only when clicked. It is greyed out while the AH's search throttle (`CanSendAuctionQuery`) is on, and it never searches by itself. Live results are forgotten when the AH closes.

## Commands

`/fah` (or `/foreverah`): help and data age · `/fah age` · `/fah tooltip` · `/fah panel` · `/fah vendor` · `/fah selftest`.

## Checking the Interface number

The TOC says `## Interface: 16001`. That is a best guess: Forever reports client build **1.60.1**, and WoW encodes x.y.z as x·10000 + y·100 + z (Classic Era 1.15.7 is 11507). In game, run:

```
/dump select(4, GetBuildInfo())
```

If it prints a different number, put it on the TOC's `## Interface:` line (and in `addon/ForeverAH/ForeverAH.toc` here, so the next build has it). Until then, players can tick **Load out of date AddOns** on the character-select AddOns screen.

## Building

- `bun addon-export.ts` writes `addon/ForeverAH/Data.lua` from the live database (read-only). It takes about 0.5s for ~17.5k items and ~470 KB. Data.lua is gitignored because it changes hourly.
- `bun addon-package.ts` is the **CurseForge build**. It exports fresh prices, refreshes `addon/ForeverAH/Data.lua`, and writes `dist/ForeverAH-<version>.zip` (version from the TOC's `## Version:`). The zip root holds `ForeverAH/` with the TOC, the Lua files, Data.lua, LICENSE.txt and README.md.
- **Guild-site build**: `serve.ts` serves `GET /addon/ForeverAH.zip` on both copies (behind the passphrase gate on the guild copy). It caches the zip at `data/addon/ForeverAH.zip`. When the cached zip is over 60 minutes old, the next request runs `addon-package.ts --no-tree` in a subprocess, so the server never blocks. The request waits up to 5s for the rebuild, then gets the stale zip while the rebuild finishes in the background.

Data.lua layout is documented at the top of `lib/addon-export.ts`. Rows are positional, `{value, how, min, p20, median7, listings, soldPerDay, anomaly, vendor}`, and vendor-only items are a bare number. Rows are grouped into local functions of 2,000, which keeps each function well under Lua 5.1's constant limit.

## Publishing to CurseForge (manual)

The maintainer uploads by hand. Nothing here publishes anything.

1. Bump `## Version:` in `addon/ForeverAH/ForeverAH.toc`.
2. `bun addon-package.ts`, then `unzip -l dist/ForeverAH-<version>.zip` to check the layout (`ForeverAH/` at the root).
3. On CurseForge: **Create Project** (first time), game *World of Warcraft*, category *Auction & Economy*, licence MIT, with the description from `addon/README.md`. Then go to **Files → Upload File**.
4. Upload the zip. Pick the game version that matches Forever's client, if CurseForge lists one; otherwise the closest Classic Era version, and say "WoW: Forever" in the changelog. Release type *Release* (or *Beta* for a trial).
5. Say in the file description that the guild site's download has fresher prices.

`addon/.pkgmeta` exists for the CurseForge/BigWigs packager. It only applies if `addon/` is ever pushed as its own repository with packager hooks.

## Known unknowns (untestable without the game client)

- **The client AH API.** The addon targets the Classic Era API (`GetAuctionSellItemInfo`, `CanSendAuctionQuery`, `QueryAuctionItems`, `GetAuctionItemInfo`, `AUCTION_ITEM_LIST_UPDATE`, `NEW_AUCTION_UPDATE`, frames `AuctionFrame`/`AuctionFrameAuctions`/`StartPrice`/`BuyoutPrice`). All of it lives in `addon/ForeverAH/AHAdapter.lua`: if Forever differs, fix that one file.
- **The tooltip hook.** The addon uses `OnTooltipSetItem` when the client has it, else `TooltipDataProcessor`. Stack counts come only from bag slots (`ContainerFrameNItemM` buttons).
- **Price per stack.** The adapter reads `AuctionFrameAuctions.priceType == 2` to multiply by the stack size. Check that a filled buyout matches the panel's "each" price × stack.
- **Rescan sort.** The `"unitprice"` sort is applied through `pcall`. If the client ignores it, Rescan reads only the first page in server order, and the panel shows "N of M listings".
- **The Lua itself.** No Lua interpreter was available when this was built. `bun test` lints the addon's Lua for block, bracket and operator slips only, so the first load in game is the real syntax check. Run `/fah selftest` once after install.
- **The AH cut** is assumed to be 5% (Classic). It's unverified for Forever, the same assumption the site makes (`lib/signals.ts` `ahCut`).
