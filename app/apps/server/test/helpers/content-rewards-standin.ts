/**
 * A local stand-in for Content Rewards' pages, built from the owner's recording and the read-only
 * map of 2026-11-26 (docs/spec/content-rewards-site.md): the campaign page with its submit window,
 * the Submissions page with its cards and "Payout details", and a sign-in page. Used by the steps
 * test, the submit job's test and cloudy-push's cr-map test.
 *
 * What a pasted link does in the window (by a word in the link):
 * - `FRESH`: every check passes, and Submit clip can be pressed once the box is ticked;
 * - `HERE`: "This clip is already in <this campaign>. A clip can only earn once.";
 * - `ELSEWHERE`: "This clip is already in Another Campaign. A clip can only earn once.";
 * - anything else: "Posted yesterday. Clips can be submitted for 30 minutes after posting."
 *
 * The window's send button counts its presses in `window.sent` and with a POST to `/__sent`
 * carrying the link, so a test can prove what was sent, and how often.
 *
 * The submit window comes in kinds (`StandinWindow`, ADR 0016), the same links doing the same in each:
 * - `paste-a-link`: the window of 2026-11-26 (the default; the page is exactly as before);
 * - `clip-link`: the window Content Rewards showed on 2026-11-27 (the owner's screenshot): a
 *   campaign card, "Submit clip link", a field whose hint is "https://www.tiktok.com/@username/video...",
 *   the checks shown before anything is pasted ("Not already submitted to any campaign"), Cancel and
 *   Submit clip. A `FRESH` link also shows a line about the post above the checks;
 * - `slow`: as `clip-link`, but Submit clip becomes pressable only 3 s after the box is ticked;
 * - `bare`: a made-up later window: the page's button says "Submit a clip", the field is named
 *   "Video URL", and the send button says "Submit";
 * - `plain`: a made-up later window: a field with no name and no hint, and a send button that says
 *   "Send it in" (a submit-type button);
 * - `broken`: a window with no field at all ("Something went wrong");
 * - `greyed`: the campaign page's own "Submit clip" button is greyed out, so it cannot be pressed
 *   (a campaign paused or full; the gta-bendadonnn tries of 2026-12-02/03 timed out on such a click).
 */

export const STANDIN_CAMPAIGN_ID = '40046522-56d9-45ad-9198-faea8eca90c6';
export const STANDIN_CAMPAIGN_NAME = 'GTA 6 Clipping Campaign - Tokyo Girl';

/** The stand-in's own address for "a clip was sent". */
export const STANDIN_SENT_PATH = '/__sent';

/** A submission the stand-in's Submissions page shows. */
export interface StandinSubmission {
  link: string;
  id: string;
}

/** What the Submissions page shows before anything is sent: one reel submitted by hand. */
export const STANDIN_EXISTING: readonly StandinSubmission[] = [{ link: 'https://www.instagram.com/reel/DRabc123/', id: 'bd5d069d-538d-4fc8-836f-2f778153ee93' }];

export const STANDIN_CAMPAIGN_PAGE = `<!doctype html>
<html><head><title>${STANDIN_CAMPAIGN_NAME} | Content Rewards</title></head>
<body>
<main>
  <h1>${STANDIN_CAMPAIGN_NAME}</h1>
  <button id="open" type="button">Submit clip</button>
</main>
<div id="dlg" role="dialog" aria-modal="true" aria-label="Submit clip" hidden>
  <div id="form">
    <h2>No new clips yet</h2>
    <p>Post your clip, then come back. You have 30 minutes to submit it.</p>
    <a href="https://www.instagram.com/">Open Instagram</a>
    <button id="cant" type="button">42 posts can't be submitted ›</button>
    <div id="cantlist" hidden><p>Posted more than 30 minutes ago</p></div>
    <input id="link" type="text" placeholder="Paste a link" aria-label="Clip link">
    <p id="reason" hidden></p>
    <ul id="checks" hidden>
      <li>Posted from one of your linked accounts <span id="c1"></span></li>
      <li>Not already submitted to a campaign <span id="c2"></span></li>
      <li>Posted within the last 30 minutes <span id="c3"></span></li>
    </ul>
    <label><input id="agree" type="checkbox"> I've read the requirements and accept that non-compliant clips may be auto-rejected.</label>
    <button id="send" type="button" disabled>Submit clip</button>
  </div>
  <div id="thanks" hidden><h2>Clip submitted</h2><p>We will review it soon.</p></div>
</div>
<script>
  window.sent = 0;
  const $ = (id) => document.getElementById(id);
  let fresh = false;
  $('open').addEventListener('click', () => { $('dlg').hidden = false; });
  $('cant').addEventListener('click', () => { $('cantlist').hidden = false; });
  $('link').addEventListener('input', () => {
    const v = $('link').value;
    fresh = v.includes('FRESH');
    const reason = fresh ? ''
      : v.includes('ELSEWHERE') ? 'This clip is already in Another Campaign. A clip can only earn once.'
      : v.includes('HERE') ? 'This clip is already in ${STANDIN_CAMPAIGN_NAME}. A clip can only earn once.'
      : 'Posted yesterday. Clips can be submitted for 30 minutes after posting.';
    $('reason').textContent = reason;
    $('reason').hidden = v === '' || reason === '';
    $('checks').hidden = v === '';
    // As on the site, a check shows passed or failed by its icon only, never in words.
    $('c1').dataset.ok = 'yes';
    $('c2').dataset.ok = v.includes('HERE') ? 'no' : 'yes';
    $('c3').dataset.ok = fresh ? 'yes' : 'no';
    fetch('/api/check-link', { method: 'POST' }).catch(() => {});
    update();
  });
  $('agree').addEventListener('change', update);
  function update() { $('send').disabled = !(fresh && $('agree').checked); }
  $('send').addEventListener('click', () => {
    window.sent += 1;
    fetch('${STANDIN_SENT_PATH}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ link: $('link').value }) })
      .catch(() => {})
      .finally(() => { $('form').hidden = true; $('thanks').hidden = false; });
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('dlg').hidden = true; });
</script>
</body></html>`;

/** The kinds of submit window the stand-in can show (see the top of this file). */
export type StandinWindow = 'paste-a-link' | 'clip-link' | 'slow' | 'bare' | 'plain' | 'broken' | 'greyed';

const CHECK_ITEMS_ANY = `<li>Posted from one of your <a href="#linked">linked accounts</a> <span id="c1"></span></li>
      <li><b>Not already</b> submitted to any campaign <span id="c2"></span></li>
      <li>Posted within the last <b>30 minutes</b> <span id="c3"></span></li>`;
const CHECK_ITEMS_A = `<li>Posted from one of your linked accounts <span id="c1"></span></li>
      <li>Not already submitted to a campaign <span id="c2"></span></li>
      <li>Posted within the last 30 minutes <span id="c3"></span></li>`;
const AGREEMENT = `<label><input id="agree" type="checkbox"> I've read the requirements and accept that non-compliant clips may be auto-rejected.</label>`;

function windowParts(kind: Exclude<StandinWindow, 'paste-a-link'>): { opener: string; form: string; openerDisabled?: boolean } {
  switch (kind) {
    case 'clip-link':
    case 'slow':
      return {
        opener: 'Submit clip',
        form: `<section>
      <h2>${STANDIN_CAMPAIGN_NAME}</h2>
      <p>$3.00 per 1K views</p>
      <p>Max $300 per clip</p>
      <p>$1.3K/$20.8K</p>
    </section>
    <p>Submit clip link</p>
    <input id="link" type="text" placeholder="https://www.tiktok.com/@username/video...">
    <p id="preview" hidden></p>
    <p id="reason" hidden></p>
    <ul id="checks" data-always="yes">
      ${CHECK_ITEMS_ANY}
    </ul>
    ${AGREEMENT}
    <button id="cancel" type="button">Cancel</button>
    <button id="send" type="button" disabled>Submit clip</button>`,
      };
    case 'bare':
      return {
        opener: 'Submit a clip',
        form: `<h2>New submission</h2>
    <label for="link">Video URL</label>
    <input id="link" type="url">
    <p id="reason" hidden></p>
    <ul id="checks" hidden>
      ${CHECK_ITEMS_A}
    </ul>
    ${AGREEMENT}
    <button id="cancel" type="button">Back</button>
    <button id="send" type="submit" disabled>Submit</button>`,
      };
    case 'plain':
      return {
        opener: 'Submit clip',
        form: `<h2>Share your clip</h2>
    <input id="link" type="text">
    <p id="reason" hidden></p>
    <ul id="checks" hidden>
      ${CHECK_ITEMS_A}
    </ul>
    ${AGREEMENT}
    <button id="send" type="submit" disabled>Send it in</button>`,
      };
    case 'broken':
      return { opener: 'Submit clip', form: `<h2>Something went wrong</h2>\n    <p>Please try again later.</p>\n    <button id="cancel" type="button">Close</button>` };
    case 'greyed':
      return { opener: 'Submit clip', openerDisabled: true, form: `<h2>Submit clip</h2>\n    <button id="cancel" type="button">Close</button>` };
  }
}

/** The campaign page with another kind of submit window than the one of 2026-11-26 (ADR 0016). */
export function standinCampaignPageWith(kind: Exclude<StandinWindow, 'paste-a-link'>): string {
  const { opener, form, openerDisabled } = windowParts(kind);
  return `<!doctype html>
<html><head><title>${STANDIN_CAMPAIGN_NAME} | Content Rewards</title></head>
<body>
<main>
  <h1>${STANDIN_CAMPAIGN_NAME}</h1>
  <button id="open" type="button"${openerDisabled ? ' disabled' : ''}>${opener}</button>
</main>
<div id="dlg" role="dialog" aria-modal="true" hidden>
  <form id="form" onsubmit="return false">
    ${form}
  </form>
  <div id="thanks" hidden><h2>Clip submitted</h2><p>We will review it soon.</p></div>
</div>
<script>
  window.sent = 0;
  const SLOW = ${kind === 'slow' ? 3000 : 0};
  const $ = (id) => document.getElementById(id);
  let fresh = false;
  $('open').addEventListener('click', () => { $('dlg').hidden = false; });
  if ($('cancel')) $('cancel').addEventListener('click', () => { $('dlg').hidden = true; });
  if ($('link')) $('link').addEventListener('input', () => {
    const v = $('link').value;
    fresh = v.includes('FRESH');
    const reason = fresh ? ''
      : v.includes('ELSEWHERE') ? 'This clip is already in Another Campaign. A clip can only earn once.'
      : v.includes('HERE') ? 'This clip is already in ${STANDIN_CAMPAIGN_NAME}. A clip can only earn once.'
      : 'Posted yesterday. Clips can be submitted for 30 minutes after posting.';
    $('reason').textContent = reason;
    $('reason').hidden = v === '' || reason === '';
    if ($('preview')) { $('preview').textContent = fresh ? '@brand.ig · Instagram reel · 2 minutes ago' : ''; $('preview').hidden = !fresh; }
    if ($('checks').dataset.always !== 'yes') $('checks').hidden = v === '';
    $('c1').dataset.ok = 'yes';
    $('c2').dataset.ok = v.includes('HERE') ? 'no' : 'yes';
    $('c3').dataset.ok = fresh ? 'yes' : 'no';
    fetch('/api/check-link', { method: 'POST' }).catch(() => {});
    update();
  });
  if ($('agree')) $('agree').addEventListener('change', () => { if (SLOW) { $('send').disabled = true; setTimeout(update, SLOW); } else update(); });
  function update() { if ($('send')) $('send').disabled = !(fresh && $('agree').checked); }
  if ($('send')) $('send').addEventListener('click', () => {
    window.sent += 1;
    fetch('${STANDIN_SENT_PATH}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ link: $('link').value }) })
      .catch(() => {})
      .finally(() => { $('form').hidden = true; $('thanks').hidden = false; });
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('dlg').hidden = true; });
</script>
</body></html>`;
}

function card(s: StandinSubmission, i: number): string {
  return `<article data-i="${i}"><h3>${STANDIN_CAMPAIGN_NAME.slice(0, 25)}... CPM</h3><a href="${s.link}">Open on Instagram</a><p>136 views</p><button type="button" class="details" data-id="${s.id}">View details</button></article>`;
}

/** The Submissions page, newest first. */
export function standinSubmissionsPage(submitted: readonly StandinSubmission[] = STANDIN_EXISTING): string {
  return `<!doctype html>
<html><head><title>Submissions | Content Rewards</title></head>
<body>
<h1>Your submissions</h1>
<button id="filter" type="button">All campaigns</button>
<div id="options" role="listbox" aria-label="Campaigns" hidden><div role="option">${STANDIN_CAMPAIGN_NAME}</div></div>
${[...submitted].reverse().map(card).join('\n')}
<div id="sheet" role="dialog" aria-label="Payout details" hidden><h2>Payout details</h2><button id="copy" type="button"></button><p>Post: <span id="post"></span></p></div>
<script>
  const $ = (id) => document.getElementById(id);
  $('filter').addEventListener('click', () => { $('options').hidden = false; });
  for (const b of document.querySelectorAll('.details')) {
    b.addEventListener('click', () => {
      const id = b.getAttribute('data-id');
      $('copy').setAttribute('aria-label', 'Copy Submission ID ' + id);
      $('copy').textContent = id.slice(0, 8);
      $('post').textContent = b.parentElement.querySelector('a').getAttribute('href');
      $('sheet').hidden = false;
    });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('sheet').hidden = true; $('options').hidden = true; } });
</script>
</body></html>`;
}

/** The Submissions page as it is before anything is sent. */
export const STANDIN_SUBMISSIONS_PAGE = standinSubmissionsPage();

export const STANDIN_SIGN_IN_PAGE = `<!doctype html><html><head><title>Log in | Content Rewards</title></head>
<body><h1>Log in</h1><form><input type="email" placeholder="Email"><input type="password" placeholder="Password"><button>Log in</button></form></body></html>`;

export interface StandinOptions {
  signedIn?: boolean;
  submitted?: readonly StandinSubmission[];
  /** The kind of submit window the campaign page shows (default: the one of 2026-11-26). */
  window?: StandinWindow;
}

/** The stand-in page for a path of contentrewards.com, or null. Signed out, every account page is the sign-in page. */
export function standinPage(path: string, opts: StandinOptions = {}): string | null {
  const signedIn = opts.signedIn ?? true;
  const p = path.split('?')[0] ?? '';
  if (p === '/login') return STANDIN_SIGN_IN_PAGE;
  if (p === `/c/campaigns/${STANDIN_CAMPAIGN_ID}`) {
    if (!signedIn) return STANDIN_SIGN_IN_PAGE;
    return !opts.window || opts.window === 'paste-a-link' ? STANDIN_CAMPAIGN_PAGE : standinCampaignPageWith(opts.window);
  }
  if (p === '/c/submissions') return signedIn ? standinSubmissionsPage(opts.submitted ?? STANDIN_EXISTING) : STANDIN_SIGN_IN_PAGE;
  return null;
}

/** The smallest shape of a Playwright route this needs (no Playwright types in a helper both apps import). */
export interface StandinRoute {
  request(): { url(): string; method(): string; postData(): string | null };
  fulfill(response: { status: number; contentType?: string; body?: string }): Promise<void>;
}

/**
 * A stand-in site with a memory: what was sent, and the Submissions page that then shows it.
 * `handle` answers every request to https://contentrewards.com/** (context.route).
 */
export class StandinSite {
  submitted: StandinSubmission[] = [...STANDIN_EXISTING];
  /** Every link the window's send button sent, in order. */
  readonly sends: string[] = [];
  signedIn = true;
  /** When true, sending records the press but the post never shows on Submissions. */
  hideNewSubmissions = false;
  /**
   * The kind of submit window each load of the campaign page shows, in turn; the last one stays.
   * `['broken', 'paste-a-link']`: the first load shows a window Cloudy cannot use, later ones the usual one.
   */
  windows: StandinWindow[] = ['paste-a-link'];
  /** How often the campaign page was loaded. */
  campaignLoads = 0;

  private nextWindow(): StandinWindow {
    this.campaignLoads++;
    const kind = this.windows.length > 1 ? this.windows.shift() : this.windows[0];
    return kind ?? 'paste-a-link';
  }

  async handle(route: StandinRoute): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === STANDIN_SENT_PATH && req.method() === 'POST') {
      let link = '';
      try {
        const body: unknown = JSON.parse(req.postData() ?? '{}');
        link = typeof body === 'object' && body !== null && typeof (body as { link?: unknown }).link === 'string' ? (body as { link: string }).link : '';
      } catch {
        link = '';
      }
      this.sends.push(link);
      if (!this.hideNewSubmissions) this.submitted.push({ link, id: `0000${String(this.sends.length).padStart(4, '0')}-1111-4222-8333-444455556666` });
      await route.fulfill({ status: 204 });
      return;
    }
    if (req.method() !== 'GET') {
      await route.fulfill({ status: 204 });
      return;
    }
    const campaignPage = url.pathname === `/c/campaigns/${STANDIN_CAMPAIGN_ID}` && this.signedIn;
    const body = standinPage(url.pathname + url.search, { signedIn: this.signedIn, submitted: this.submitted, window: campaignPage ? this.nextWindow() : undefined });
    await route.fulfill({ status: body ? 200 : 404, contentType: 'text/html; charset=utf-8', body: body ?? 'not found' });
  }
}

/** A Chromium browser on this computer for the tests, if any: Chrome, Edge, or a Linux Chrome. */
export const STANDIN_CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];
