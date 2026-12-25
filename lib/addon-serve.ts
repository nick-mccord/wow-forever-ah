// Serving the addon files (/addon/ForeverAH.zip, /addon/Data.lua, /addon/version.json, /addon/ForeverAH-Updater.exe)
// with strong ETags and 304s, so the desktop updater's hourly check of an unchanged hour costs a few hundred bytes.
// The ETag of a file is its sha256 in quotes, the same value version.json names; a gzipped Data.lua gets a "-gz"
// suffix (a different representation needs a different strong tag), and If-None-Match matches either form.
// Files are read once per change (keyed by size + mtime) and kept in memory: the zip is ~200 KB, Data.lua ~500 KB.
import { readFileSync, statSync } from "node:fs";
import { sha256Hex } from "./addon-package";

/** `bytes` for small files kept in memory; `file` for big ones streamed from disk (the ~100 MB updater exe), with an
 *  optional pre-gzipped twin on disk (`gzFile`, written by updater/build.ts). */
export type Cached = { sha: string; size: number; bytes?: Uint8Array; gz?: Uint8Array; file?: Blob; gzFile?: Blob };

/** One file on disk, re-read and re-hashed only when its size or mtime moves. null while it doesn't exist.
 *  `stream`: don't keep the bytes, serve from disk (and from `<path>.gz` when it exists, is newer, and unpacks to the
 *  same sha256). The size and mtime are re-checked on every call, so a rebuild is picked up by the next request; a
 *  rebuild landing inside one request's stream is the remaining window (updater/build.ts writes through a rename). */
export function fileCache(path: string, opts: { stream?: boolean } = {}): () => Cached | null {
  let stamp = "", hit: Cached | null = null;
  return () => {
    let st;
    try { st = statSync(path); } catch { stamp = ""; hit = null; return null; }
    let gzSt = null;
    if (opts.stream) try { gzSt = statSync(`${path}.gz`); if (gzSt.mtimeMs < st.mtimeMs) gzSt = null; } catch { /* none */ }
    const s = `${st.size}:${st.mtimeMs}:${gzSt ? `${gzSt.size}:${gzSt.mtimeMs}` : ""}`;
    if (s !== stamp) {
      const bytes = new Uint8Array(readFileSync(path));
      const sha = sha256Hex(bytes);
      // The gzip twin is served under the "-gz" form of the same strong ETag, so it must hold exactly these bytes:
      // checked once per change by unpacking it, and ignored (plain bytes served) when it doesn't match.
      let gzOk = false;
      if (opts.stream && gzSt) try { gzOk = sha256Hex(Bun.gunzipSync(new Uint8Array(readFileSync(`${path}.gz`)))) === sha; } catch { /* corrupt */ }
      hit = opts.stream
        ? { sha, size: bytes.length, file: Bun.file(path), gzFile: gzOk ? Bun.file(`${path}.gz`) : undefined }
        : { sha, size: bytes.length, bytes };
      stamp = s;
    }
    return hit;
  };
}

/** True when If-None-Match names this sha (as "sha", "sha-gz", W/ forms, or *). */
export function etagMatches(req: Request, sha: string): boolean {
  const inm = req.headers.get("if-none-match");
  if (!inm) return false;
  return inm.split(",").some((t) => {
    const v = t.trim().replace(/^W\//, "");
    return v === "*" || v === `"${sha}"` || v === `"${sha}-gz"`;
  });
}

const acceptsGzip = (req: Request) => /\bgzip\b/.test(req.headers.get("accept-encoding") ?? "");

/** 200 with the bytes (gzipped when `gzip` and the client accepts it), or 304 when the client already has them. */
export function sendCached(req: Request, f: Cached, headers: Record<string, string>, opts: { gzip?: boolean } = {}): Response {
  const canGz = f.bytes ? !!opts.gzip : !!f.gzFile;
  const gz = canGz && acceptsGzip(req);
  const h: Record<string, string> = { ...headers, ETag: `"${f.sha}${gz ? "-gz" : ""}"`, "Cache-Control": "no-cache" };
  if (canGz) h.Vary = "Accept-Encoding";
  if (etagMatches(req, f.sha)) return new Response(null, { status: 304, headers: h });
  if (gz) h["Content-Encoding"] = "gzip";
  const body: Uint8Array | Blob = f.bytes ? (gz ? (f.gz ??= Bun.gzipSync(f.bytes as Uint8Array<ArrayBuffer>)) : f.bytes) : (gz ? f.gzFile! : f.file!);
  if (req.method === "HEAD") return new Response(null, { headers: { ...h, "Content-Length": String(body instanceof Blob ? body.size : body.length) } });
  return new Response(body, { headers: h });
}
