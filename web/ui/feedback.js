// Header "Feedback" button: a small dialog that posts to /api/feedback (works on the guild copy too).
// The site owner gets new feedback via feedback-notify.ts, run on a schedule.
import { apiSend } from "../core/dom.js";

export function initFeedback() {
  const btn = document.getElementById("fb-open");
  if (!btn) return;
  const dlg = document.createElement("dialog");
  dlg.id = "fb";
  dlg.innerHTML = `<form method="dialog" class="fb-form">
      <h2>Feedback</h2>
      <p class="muted">Bug, wrong price, idea? It goes straight to the site owner.</p>
      <textarea id="fb-text" rows="6" maxlength="2000" required placeholder="What's on your mind?"></textarea>
      <input id="fb-name" type="text" maxlength="40" placeholder="Your name (optional)" autocomplete="nickname">
      <div class="fb-row"><span id="fb-msg" class="muted" role="status"></span>
        <button type="button" id="fb-cancel">Cancel</button><button type="submit" id="fb-send" class="on">Send</button></div>
    </form>`;
  document.body.append(dlg);
  const text = dlg.querySelector("#fb-text"), name = dlg.querySelector("#fb-name"), msg = dlg.querySelector("#fb-msg"), send = dlg.querySelector("#fb-send");
  btn.addEventListener("click", () => { msg.textContent = ""; msg.className = "muted"; send.disabled = false; dlg.showModal(); text.focus(); });
  dlg.querySelector("#fb-cancel").addEventListener("click", () => dlg.close());
  dlg.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (text.value.trim().length < 3) { msg.textContent = "Write a few words first."; return; }
    send.disabled = true; msg.className = "muted"; msg.textContent = "Sending…";
    try {
      await apiSend("POST", "/api/feedback", { text: text.value, name: name.value, page: location.hash || "#/" });
      text.value = "";
      msg.className = "up"; msg.textContent = "Thanks, sent.";
      setTimeout(() => dlg.close(), 1200);
    } catch (err) {
      msg.className = "down"; msg.textContent = String(err.message ?? err).slice(0, 120);
      send.disabled = false;
    }
  });
}
