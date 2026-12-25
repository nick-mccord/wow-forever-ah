// Time helpers. Market time is Blizzard's Last-Modified header, stored as ISO UTC (`market_at`).
// Hour-of-week buckets and event dates use the configured display zone (config `timeZone`, default UTC).
// Every zone-dependent helper takes the zone as its last argument and defaults to zone().
import { loadConfig } from "./config";

let current: string | null = null;
/** IANA zone in use: the one given to setZone(), else config `timeZone`, else "UTC". */
export const zone = (): string => (current ??= loadConfig().timeZone ?? "UTC");
/** Override the zone (tests); null goes back to the configured one. */
export const setZone = (tz: string | null): void => { current = tz; };

/** RFC 1123 Last-Modified ("Tue, 8 Dec 2026 23:23:16 GMT") -> ISO UTC, or null if unparseable. */
export function parseLastModified(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const formats = new Map<string, Intl.DateTimeFormat>();
function format(tz: string): Intl.DateTimeFormat {
  let f = formats.get(tz);
  if (!f) formats.set(tz, (f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  })));
  return f;
}
const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function parts(ms: number, tz: string) {
  const p = Object.fromEntries(format(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, dow: DOW[p.weekday], name: p.timeZoneName };
}

/** The zone's short name at `ms` ("UTC", "EST", "EDT"). */
export const zoneName = (ms = Date.now(), tz = zone()): string => parts(ms, tz).name;

/** Local calendar date, "YYYY-MM-DD". */
export function localDate(iso: string, tz = zone()): string {
  const p = parts(Date.parse(iso), tz);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

/** Local hour of week: dow*24 + hour, dow 0 = Sunday. 0..167. */
export function hourOfWeek(iso: string, tz = zone()): number {
  const p = parts(Date.parse(iso), tz);
  return p.dow * 24 + p.h;
}

/** Local wall-clock time ("2026-12-09" or "2026-12-09T19:00") -> ISO UTC. DST-safe. */
export function localToUtc(local: string, tz = zone()): string {
  const m = local.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/);
  if (!m) throw new Error(`expected YYYY-MM-DD or YYYY-MM-DDTHH:MM, got "${local}"`);
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0));
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const p = parts(guess, tz);
    const shown = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
    guess += wall - shown;
  }
  return new Date(guess).toISOString();
}

/** Accepts an ISO string with a zone (Z or +hh:mm) as-is; anything without one is local time. */
export function parseWhen(s: string, tz = zone()): string {
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) && s.includes("T")) {
    const t = Date.parse(s);
    if (Number.isNaN(t)) throw new Error(`bad time "${s}"`);
    return new Date(t).toISOString();
  }
  return localToUtc(s, tz);
}

export const HOUR = 3.6e6;
export const DAY = 24 * HOUR;

const pad = (n: number) => String(n).padStart(2, "0");

/** Start (ms) of the local wall-clock bucket of `hours` (a divisor of 24) holding `ms`. */
export function localBucketStart(ms: number, hours: number, tz = zone()): number {
  const p = parts(ms, tz);
  return Date.parse(localToUtc(`${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h - (p.h % hours))}:00`, tz));
}

/** Start (ms) of the local calendar day holding `ms`. */
export function localDayStart(ms: number, tz = zone()): number {
  const p = parts(ms, tz);
  return Date.parse(localToUtc(`${p.y}-${pad(p.mo)}-${pad(p.d)}`, tz));
}
