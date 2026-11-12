/**
 * The two pages of the test app, as plain strings: a public placeholder, and the checks page.
 * The checks page holds no secrets. It asks for the access key, keeps it in this browser tab
 * only (sessionStorage), and sends it in the Authorization header.
 */

export const HOME_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Cloudy</title>
<link rel="stylesheet" href="/spike/app.css">
</head>
<body>
<main>
<h1>Cloudy</h1>
<p>This address is being set up. A hosting test is running here for now.</p>
</main>
</body>
</html>`;

export const SPIKE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Cloudy hosting test</title>
<link rel="stylesheet" href="/spike/app.css">
</head>
<body>
<main>
<h1>Cloudy hosting test</h1>
<p>Each button runs one check on this server and shows the raw result. The upload, download and
timeout tests run from your PC instead: <code>npm run probe -- https://this-site</code>.</p>
<label for="key">Access key (SPIKE_KEY)</label>
<input id="key" type="password" autocomplete="off" spellcheck="false">
<div class="buttons">
<button data-path="report">Server, folders and cron</button>
<button data-path="db">Database</button>
<button data-path="images">Images (sharp)</button>
<button data-path="ffmpeg?bench=1">Video (FFmpeg)</button>
<button data-path="network">Network</button>
<button data-path="mail">Mail sign-in</button>
<button data-path="mail/send" data-method="POST">Send a test email</button>
<button data-path="cleanup" data-method="POST" class="danger">Remove test data</button>
</div>
<p id="status" role="status"></p>
<pre id="out" tabindex="0"></pre>
</main>
<script src="/spike/app.js"></script>
</body>
</html>`;

export const SPIKE_CSS = `:root { color-scheme: light dark; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 60rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
label { display: block; margin-top: 1rem; font-weight: 600; }
input { width: 100%; max-width: 32rem; padding: 0.5rem; font: inherit; box-sizing: border-box; }
.buttons { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 1rem 0; }
button { font: inherit; padding: 0.5rem 0.75rem; cursor: pointer; }
button.danger { margin-left: auto; }
#status { min-height: 1.5rem; margin: 0.5rem 0; }
pre { margin: 0; padding: 1rem; overflow: auto; max-height: 70vh; font: 13px/1.45 ui-monospace, Consolas, monospace;
  border: 1px solid color-mix(in srgb, currentColor 25%, transparent); border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
`;

export const SPIKE_JS = `(function () {
  var keyInput = document.getElementById('key');
  var out = document.getElementById('out');
  var status = document.getElementById('status');
  try { keyInput.value = sessionStorage.getItem('spikeKey') || ''; } catch (e) {}
  keyInput.addEventListener('input', function () {
    try { sessionStorage.setItem('spikeKey', keyInput.value); } catch (e) {}
  });
  document.querySelectorAll('button[data-path]').forEach(function (button) {
    button.addEventListener('click', function () {
      var method = button.getAttribute('data-method') || 'GET';
      if (button.classList.contains('danger') && !confirm('Remove the test tables and log files from the server?')) return;
      if (!keyInput.value) { status.textContent = 'Enter the access key first.'; keyInput.focus(); return; }
      var started = Date.now();
      status.textContent = 'Running: ' + button.textContent + ' ...';
      out.textContent = '';
      fetch('/spike/api/' + button.getAttribute('data-path'), { method: method, headers: { Authorization: 'Bearer ' + keyInput.value } })
        .then(function (res) { return res.text().then(function (text) { return { res: res, text: text }; }); })
        .then(function (r) {
          var shown = r.text;
          try { shown = JSON.stringify(JSON.parse(r.text), null, 2); } catch (e) {}
          out.textContent = shown;
          status.textContent = button.textContent + ': HTTP ' + r.res.status + ' in ' + (Date.now() - started) + ' ms';
        })
        .catch(function (err) { status.textContent = button.textContent + ' failed: ' + err.message; });
    });
  });
})();
`;
