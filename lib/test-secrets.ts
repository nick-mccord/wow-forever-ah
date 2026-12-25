// serve.ts test mode: WFA_TEST_PASSPHRASE + WFA_TEST_COOKIE_SECRET replace the Keychain secrets, but only with an
// explicit --db that is not the live database, so a stray env var can't change the real guild gate. Pure (apart from
// realpath), so the refusal is unit-tested without ever pointing a server at the live database.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const realOrResolved = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

/** True when `dbArg` is the live database: the same file after resolving relative paths and symlinks. */
export const isLiveDb = (dbArg: string, livePath: string) => realOrResolved(dbArg) === realOrResolved(livePath);
