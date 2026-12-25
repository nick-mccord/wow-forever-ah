// ⓘ tooltips for explanations too long to sit on the page.
// info(text) -> HTML for a small ⓘ that shows `text` in the shared #tip on hover or keyboard focus.
// Call initInfoTips() once (main.js) — it uses event delegation, so re-rendered pages just work.
import { esc, tip } from "./dom.js";

export const info = (text) => `<span class="info" tabindex="0" role="note" aria-label="${esc(text)}" data-info="${esc(text)}">ⓘ</span>`;

/** Any element with data-info="..." gets the hover/focus tooltip, not just ⓘ icons. */
export function initInfoTips() {
  const show = (el, x, y) => {
    tip.innerHTML = `<div style="max-width:320px">${esc(el.dataset.info)}</div>`;
    tip.hidden = false;
    tip.style.left = Math.min(x + 12, window.innerWidth - tip.offsetWidth - 8) + "px";
    tip.style.top = (y + 14) + "px";
  };
  document.addEventListener("mouseover", (e) => { const el = e.target.closest?.("[data-info]"); if (el) show(el, e.clientX, e.clientY); });
  document.addEventListener("mouseout", (e) => { if (e.target.closest?.("[data-info]")) tip.hidden = true; });
  document.addEventListener("focusin", (e) => { const el = e.target.closest?.("[data-info]"); if (el) { const r = el.getBoundingClientRect(); show(el, r.right, r.bottom); } });
  document.addEventListener("focusout", (e) => { if (e.target.closest?.("[data-info]")) tip.hidden = true; });
}
