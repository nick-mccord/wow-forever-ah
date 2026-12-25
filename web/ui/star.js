// Watchlist star next to item names in list tables. The watched set is loaded once (main.js awaits
// loadWatched before the first render) so starBtn can render the right state synchronously; one
// delegated click handler toggles it via /api/watch, the same calls the item page's star makes.
import { api, apiSend, readOnly } from "../core/dom.js";

const watched = new Set();
let loaded = null;

export function loadWatched(force = false) {
  if (!loaded || force) {
    loaded = api("/api/watch")
      .then((d) => { watched.clear(); for (const r of d.rows ?? []) watched.add(Number(r.item_id)); })
      .catch(() => {}); // watchlist unavailable: stars just render empty
  }
  return loaded;
}

/** ☆/★ button for an item id; "" for coin or bad ids. */
export const starBtn = (id) => {
  const n = Number(id);
  if (readOnly || !Number.isInteger(n) || n <= 0) return "";
  const on = watched.has(n);
  return `<button type="button" class="wstar${on ? " on" : ""}" data-star="${n}" aria-pressed="${on}" title="${on ? "Remove from watchlist" : "Add to watchlist"}">${on ? "★" : "☆"}</button>`;
};

function paint(id) {
  const on = watched.has(id);
  for (const b of document.querySelectorAll(`.wstar[data-star="${id}"]`)) {
    b.classList.toggle("on", on); b.textContent = on ? "★" : "☆";
    b.setAttribute("aria-pressed", on); b.title = on ? "Remove from watchlist" : "Add to watchlist";
  }
}

export function initStars() {
  document.addEventListener("click", async (e) => {
    const b = e.target.closest?.(".wstar");
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    const id = Number(b.dataset.star);
    b.disabled = true;
    try {
      if (watched.has(id)) { await apiSend("DELETE", `/api/watch/${id}`); watched.delete(id); }
      else { await apiSend("POST", "/api/watch", { item_id: id }); watched.add(id); }
      paint(id);
      window.dispatchEvent(new Event("watch-changed"));
    } catch (err) { b.title = err.message; }
    b.disabled = false;
  });
  // The item page's own star changes the list too.
  window.addEventListener("watch-changed", () => loadWatched(true));
}
