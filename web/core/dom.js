// DOM handles, escaping, API fetch helpers and hash-param helpers shared by every page.
import { esc } from "./esc.js";

export const $ = (s, el = document) => el.querySelector(s);
export const app = $("#app");
export const tip = $("#tip");

export { esc };

export const api = async (path) => {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};

export const apiSend = async (method, path, body) => {
  const r = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
  return d;
};

// The search box and the run form share one copy of the name index; a failed fetch is retried next time.
let indexReq = null;
export const apiIndex = () => (indexReq ??= api("/api/index").catch((e) => { indexReq = null; throw e; }));

// True on the read-only guild copy (/api/status `public`): pages leave out their write controls.
export let readOnly = false;
export const setReadOnly = (v) => { readOnly = !!v; };

export function hashParams() {
  const i = location.hash.indexOf("?");
  return new URLSearchParams(i >= 0 ? location.hash.slice(i + 1) : "");
}
export function setHashParams(base, p) {
  const s = p.toString();
  history.replaceState(null, "", base + (s ? "?" + s : ""));
}

// Inline error with a retry link, for table loaders that would otherwise sit on "Loading…" forever.
export function showLoadError(el, err, retry) {
  console.error(err);
  el.innerHTML = `<p class="down">Couldn't load: ${esc(err?.message ?? err)}. <a href="#" data-retry>Retry</a></p>`;
  el.querySelector("[data-retry]").addEventListener("click", (e) => {
    e.preventDefault();
    el.innerHTML = `<p class="muted">Loading…</p>`;
    retry();
  });
}
