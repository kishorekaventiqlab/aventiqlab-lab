// Minimal PoC launcher page. Replaced by the AventiqLab UI at integration time.
export const startPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AventiqLab workspace (PoC)</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 34rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; }
  label, input, button { font: inherit; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { padding: .5rem 1rem; margin: 1rem .5rem 0 0; cursor: pointer; }
  #status { margin-top: 1.5rem; min-height: 3rem; }
  .muted { opacity: .7; font-size: .9rem; }
</style>
</head>
<body>
<h1>VS Code workspace</h1>
<p class="muted">Proof of concept: each start launches a fresh container with the sample Python challenge.</p>
<label for="key">API key</label>
<input id="key" type="password" autocomplete="off">
<button id="start">Start workspace</button>
<button id="stop" hidden>Stop workspace</button>
<div id="status" role="status" aria-live="polite"></div>
<script>
const $ = (id) => document.getElementById(id);
const key = $("key"), status = $("status"), stopBtn = $("stop"), startBtn = $("start");
key.value = localStorage.getItem("aq_key") || "";
let current = localStorage.getItem("aq_session");
if (current) stopBtn.hidden = false;

async function call(method, path) {
  localStorage.setItem("aq_key", key.value);
  const r = await fetch(path, { method, headers: { "x-api-key": key.value } });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || r.status);
  return body;
}

startBtn.onclick = async () => {
  startBtn.disabled = true;
  const t0 = Date.now();
  try {
    let s = await call("POST", "/api/sessions");
    current = s.id; localStorage.setItem("aq_session", s.id); stopBtn.hidden = false;
    while (s.status === "STARTING") {
      status.textContent = "Starting your workspace… " + Math.round((Date.now() - t0) / 1000) + "s";
      await new Promise((r) => setTimeout(r, 2000));
      s = await call("GET", "/api/sessions/" + s.id);
    }
    if (s.status !== "RUNNING") throw new Error("Workspace " + s.status.toLowerCase() + ": " + (s.reason || ""));
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log("workspace ready in", secs, "s");
    status.textContent = "Ready in " + secs + "s, opening…";
    location.href = s.url;
  } catch (e) {
    status.textContent = "Error: " + e.message;
  } finally {
    startBtn.disabled = false;
  }
};

stopBtn.onclick = async () => {
  if (!current) return;
  try {
    await call("DELETE", "/api/sessions/" + current);
    status.textContent = "Workspace stopped.";
  } catch (e) {
    status.textContent = "Error: " + e.message;
  }
  localStorage.removeItem("aq_session"); current = null; stopBtn.hidden = true;
};
</script>
</body>
</html>`;

export const endedPage = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Workspace ended</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem}</style></head>
<body><h1>This workspace has ended</h1>
<p>It was stopped, timed out after inactivity, or is still starting.</p>
<p><a href="/">Start a new workspace</a></p></body></html>`;
