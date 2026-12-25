// Item icons load only when they come within ~200px of the viewport. icon() (core/links.js) renders
// <img data-src> with no src; one MutationObserver hands every such img, wherever it was inserted
// (tables, chips, search results, hover cards), to one IntersectionObserver. Native loading="lazy"
// was too eager: Chrome's threshold is thousands of px, so a page fetched 50-70 icons at once.
const SEL = "img[data-src]";
let io = null;

function load(img) {
  img.src = img.dataset.src;
  img.removeAttribute("data-src");
}

function watch(root) {
  if (root.nodeType !== 1) return;
  if (root.matches(SEL)) io ? io.observe(root) : load(root);
  for (const img of root.querySelectorAll(SEL)) io ? io.observe(img) : load(img);
}

export function initLazyIcons() {
  if ("IntersectionObserver" in window) {
    io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        if (e.target.dataset.src) load(e.target);
      }
    }, { rootMargin: "200px 0px" });
  }
  new MutationObserver((muts) => { for (const m of muts) m.addedNodes.forEach(watch); }).observe(document.body, { childList: true, subtree: true });
  watch(document.body);
}
