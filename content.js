// Runs on bctnotes.com pages. Finds note/file links (including ones that
// resolve to Cloudflare R2 storage URLs) and reports them to the popup.

const FILE_EXTENSION_RE = /\.(pdf|docx?|pptx?|xlsx?|zip|rar)(\?.*)?$/i;

function isDownloadableLink(href) {
  if (!href) return false;
  try {
    const url = new URL(href, location.href);
    const isR2 = /\.r2\.cloudflarestorage\.com$/.test(url.hostname);
    const isSameSite = /(^|\.)bctnotes\.com$/.test(url.hostname);
    return (isR2 || isSameSite) && FILE_EXTENSION_RE.test(url.pathname);
  } catch {
    return false;
  }
}

// Used to pick a download subfolder. document.title is the only page-identity
// signal stable enough to rely on without guessing at Tailwind/shadcn markup
// that can shift between deploys (see findAttachmentSections() below).
function getCourseName() {
  return document.title?.trim() || "Misc";
}

function scanForFiles() {
  const anchors = Array.from(document.querySelectorAll("a[href]"));
  const seen = new Set();
  const files = [];
  const course = getCourseName();

  for (const a of anchors) {
    const href = a.href;
    if (!isDownloadableLink(href) || seen.has(href)) continue;
    seen.add(href);

    const url = new URL(href);
    const filename = decodeURIComponent(url.pathname.split("/").pop());
    const label = a.textContent.trim() || filename;

    files.push({ url: href, filename, label, course });
  }

  return files;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "BCTND_SCAN_PAGE") {
    sendResponse({ files: scanForFiles() });
  } else if (message.type === "BCTND_REFRESH_ATTACHMENT") {
    // background.js asks for this after a download 403s. There's no DOM-side
    // id to target just the one item that produced `filename` (see module
    // comment above), so the only option is to re-trigger every attachment on
    // the page and let background.js re-check what it captured afterward.
    refreshAllAttachments()
      .then(() => sendResponse({ staticFiles: scanForFiles() }))
      .catch(() => sendResponse({ staticFiles: [] }));
    return true;
  } else if (message.type === "BCTND_PAGE_NAVIGATED") {
    // background.js detected a SPA route change (chrome.tabs.onUpdated saw a
    // new URL without a full page load). The DOM may have already changed by
    // the time this arrives, but resetting + rescanning is cheap and
    // idempotent, so there's no harm doing it unconditionally.
    resetInjectedButtons();
    injectAttachmentButtons();
    // Any in-progress auto-job was tied to the page just left (and
    // background.js already canceled it), so its status banner — which a
    // SPA route change wouldn't otherwise tear down, since it changes
    // content but not the document — would otherwise linger forever.
    removeStatusBanner();
    sendResponse({ ok: true });
  }
  return true;
});

// --- "Attachments (N)" sections -----------------------------------------
// Each note card has its own attachments box. Matched on heading text + DOM
// shape (header row, then an items grid as the next sibling) rather than the
// Tailwind class list, since those utility classes are generated and can
// shift between deploys while the structure itself is stable.
//
// Item rows show a generic "Attachment" label with no filename or URL — the
// real filename only appears in the signed R2 request once an item is
// clicked. So "Download All" has to: trigger every item (click/hover/scroll,
// since lazy-load strategy can vary by section), wait for background.js to
// capture the resulting requests via webRequest, then diff what's newly
// known against a snapshot taken before triggering.

const ATTACHMENT_HEADING_RE = /^Attachments\s*\(\d+\)$/i;
const SECTION_MARKER_ATTR = "data-bctnd-button";
const PER_ITEM_DELAY_MS = 150;
const SETTLE_DELAY_MS = 1200;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseExpectedCount(headingText) {
  const match = headingText.match(/\((\d+)\)/);
  return match ? Number(match[1]) : null;
}

function findAttachmentSections() {
  const headings = Array.from(document.querySelectorAll("span")).filter(
    (el) => el.children.length === 0 && ATTACHMENT_HEADING_RE.test(el.textContent.trim())
  );

  return headings
    .map((heading) => {
      const headerRow = heading.parentElement;
      const itemsContainer = headerRow?.parentElement?.lastElementChild;
      return { heading, headerRow, itemsContainer };
    })
    .filter((s) => s.headerRow && s.itemsContainer && s.itemsContainer !== s.headerRow)
    // There's no note-card title we can reliably select (see the markup
    // caveat above), so sections are just labeled by their order on the page.
    .map((s, index) => ({ ...s, label: `Section ${index + 1}` }));
}

// Item rows show a size next to the generic "Attachment" label and an
// "Internal" badge (no markup verified beyond that, see module comment), so
// this just hunts for a byte-size-looking substring in the row's text.
const ITEM_SIZE_RE = /\d+(?:\.\d+)?\s?(?:B|KB|MB|GB|TB)\b/i;
function extractItemSize(item) {
  const match = item.textContent.match(ITEM_SIZE_RE);
  return match ? match[0] : null;
}

function setAttachmentContext(section, size) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "BCTND_SET_ATTACHMENT_CONTEXT", section, size }, () => resolve());
  });
}

function createDownloadAllButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Download All";
  button.dataset.bctndInjectedButton = "true";
  button.style.cssText =
    "margin-left:8px;padding:1px 8px;font-size:11px;line-height:1.6;" +
    "border-radius:6px;border:1px solid rgba(0,0,0,0.2);background:rgba(0,0,0,0.05);" +
    "cursor:pointer;color:inherit;";
  return button;
}

// Called on SPA route changes (BCTND_PAGE_NAVIGATED below): removes injected
// buttons and their header-row markers, so a header row React reuses across
// routes doesn't stay "permanently marked" (and therefore skipped) forever.
function resetInjectedButtons() {
  document.querySelectorAll("[data-bctnd-injected-button]").forEach((btn) => btn.remove());
  document.querySelectorAll(`[${SECTION_MARKER_ATTR}]`).forEach((el) => el.removeAttribute(SECTION_MARKER_ATTR));
}

function injectAttachmentButtons() {
  for (const section of findAttachmentSections()) {
    if (section.headerRow.hasAttribute(SECTION_MARKER_ATTR)) continue;
    section.headerRow.setAttribute(SECTION_MARKER_ATTR, "true");

    const button = createDownloadAllButton();
    section.headerRow.appendChild(button);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleDownloadAllClick(section, button);
    });
  }
}

// Fires a scroll-into-view + hover + click sequence on an item so it's
// caught regardless of whether a given section lazy-loads on click,
// on hover, or only once scrolled into the viewport.
//
// Confirmed live: a real mouse click works on *any* item on a fresh page
// load, but the synthetic sequence below only succeeded for the one item
// already in the initial viewport (no scroll needed) — every item that
// needed scrollIntoView() first came back "NOT captured" in the auto-job's
// per-item log. A human naturally pauses well over 50ms between scrolling
// to a row and clicking it; these waits were too tight for whatever the
// site does right after a row scrolls into view (most likely swapping a
// lazy-rendered placeholder for the real interactive row, since the items
// grid is long enough that some sections of it may not be mounted yet).
async function triggerAttachmentLoad(item) {
  item.scrollIntoView({ block: "center", behavior: "instant" });
  await wait(600);

  const opts = { bubbles: true, cancelable: true, view: window, relatedTarget: document.body };
  item.dispatchEvent(new MouseEvent("mouseover", opts));
  item.dispatchEvent(new MouseEvent("mouseenter", opts));
  await wait(400);
  item.dispatchEvent(new MouseEvent("click", opts));
}

// Blunt-force refresh used by the 403-retry path: re-fires the same
// trigger sequence handleDownloadAllClick() uses, but across every section
// on the page rather than just one, since we don't know in advance which
// section originally produced the expired filename.
async function refreshAllAttachments() {
  const items = findAttachmentSections().flatMap((section) =>
    Array.from(section.itemsContainer.children)
  );
  for (const item of items) {
    await triggerAttachmentLoad(item);
    await wait(PER_ITEM_DELAY_MS);
  }
  await wait(SETTLE_DELAY_MS);
}

function getKnownAttachments() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "BCTND_GET_ATTACHMENTS" }, (res) => {
      resolve(res?.attachments ?? []);
    });
  });
}

// --- Cross-reload "Download All" auto-job -------------------------------
// Confirmed against the live site: bctnotes.com only reacts to one
// attachment click per page load — even a real, trusted mouse click on a
// second item does nothing until the page is reloaded. So "Download All"
// can only get one item per load; getting all N means reloading the page
// once per item. Module-level JS state doesn't survive a reload, so
// progress (which item we're on, what was already captured before the job
// started) is persisted via background.js (chrome.storage.session, keyed by
// tab) and read back by resumeAutoJobIfAny() on each fresh load.

function getAutoJob() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "BCTND_GET_AUTO_JOB" }, (res) => resolve(res?.job ?? null));
  });
}

function setAutoJob(job) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "BCTND_SET_AUTO_JOB", job }, () => resolve());
  });
}

const STATUS_BANNER_ATTR = "data-bctnd-status-banner";

function showStatusBanner(text) {
  let banner = document.querySelector(`[${STATUS_BANNER_ATTR}]`);
  if (!banner) {
    banner = document.createElement("div");
    banner.setAttribute(STATUS_BANNER_ATTR, "true");
    banner.style.cssText =
      "position:fixed;top:8px;right:8px;z-index:2147483647;background:#111;color:#fff;" +
      "padding:6px 12px;border-radius:6px;font:12px sans-serif;box-shadow:0 2px 6px rgba(0,0,0,0.3);";
    document.body.appendChild(banner);
  }
  banner.textContent = text;
}

function removeStatusBanner() {
  document.querySelector(`[${STATUS_BANNER_ATTR}]`)?.remove();
}

// Right after a reload, React hasn't necessarily hydrated the note's
// content yet (it's client-rendered — see the module comment up top), so
// the target section/item may not exist in the DOM the instant this script
// runs even though run_at is document_idle. Poll briefly instead of
// checking once.
async function waitForItem(sectionIndex, itemIndex, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const section = findAttachmentSections()[sectionIndex];
    const item = section?.itemsContainer.children[itemIndex];
    if (section && item) return { section, item };
    await wait(200);
  }
  return null;
}

// How long the site takes to actually issue the R2 request after a click
// varies item to item (e.g. if the click handler round-trips to the site's
// own backend for a signed URL before fetching it) — a fixed wait risked
// checking too early for slower items (confirmed live: a fixed 1.2s wait
// captured some items but not others with no clear pattern). Polling for
// up to `timeoutMs` and returning as soon as something new shows up is both
// more reliable and, for fast items, faster than a flat wait.
async function waitForCapture(beforeFilenames, timeoutMs = 6000, pollMs = 300) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const known = await getKnownAttachments();
    const newOnes = known.filter((a) => !beforeFilenames.includes(a.filename));
    if (newOnes.length > 0) return newOnes;
    await wait(pollMs);
  }
  return [];
}

// Runs once per page load (alongside injectAttachmentButtons()). If a job is
// in progress for this exact URL, drives it one step further: trigger the
// next not-yet-captured item and queue it for download immediately if it was
// captured, then either navigate back to the note page to continue, or, if
// that was the last item, finish.
//
// Queuing happens per-item rather than in one batch at the end deliberately:
// signed R2 URLs expire 15 minutes after being issued, and a 13-item job can
// take several minutes of reload/hydrate/settle cycles — queuing immediately
// uses each URL right away instead of letting early items sit unused for the
// rest of the job's duration, which was causing some of them to expire (403)
// before the download queue ever got to them.
async function resumeAutoJobIfAny() {
  const job = await getAutoJob();
  if (!job || job.url !== location.href) return;

  showStatusBanner(`BCT Notes Downloader: fetching attachment ${job.nextItemIndex + 1} of ${job.expectedCount}…`);

  const found = await waitForItem(job.sectionIndex, job.nextItemIndex);
  if (!found) {
    // The section (or this item index within it) never showed up — the
    // page shape changed since the job started. Bail out rather than
    // reload forever.
    await finishAutoJob(job);
    return;
  }
  const { section, item } = found;

  const beforeThisItem = await getKnownAttachments();
  const beforeThisItemFilenames = beforeThisItem.map((a) => a.filename);

  await setAttachmentContext(section.label, extractItemSize(item));
  await triggerAttachmentLoad(item);
  const newForThisItem = await waitForCapture(beforeThisItemFilenames);

  chrome.runtime.sendMessage({
    type: "BCTND_AUTO_JOB_LOG",
    text: `item ${job.nextItemIndex + 1}/${job.expectedCount}: ${
      newForThisItem.length > 0 ? `captured ${newForThisItem.map((a) => a.filename).join(", ")}` : "NOT captured"
    }`,
  });

  if (newForThisItem.length > 0) {
    chrome.runtime.sendMessage({
      type: "BCTND_START_DOWNLOADS",
      files: newForThisItem.map((a) => ({ url: a.url, filename: a.filename, course: job.course })),
    });
  }

  const capturedCount = (job.capturedCount ?? 0) + newForThisItem.length;
  const nextItemIndex = job.nextItemIndex + 1;
  if (nextItemIndex >= job.expectedCount) {
    await finishAutoJob({ ...job, nextItemIndex, capturedCount });
    return;
  }

  await setAutoJob({ ...job, nextItemIndex, capturedCount });
  // Not location.reload(): triggering an item navigates the tab to that
  // attachment's own page (a same-tab SPA route change — confirmed live),
  // so by this point location.href may no longer be job.url. Navigating
  // back to job.url explicitly returns to the note page either way —
  // reload() would instead just reload whatever page the click left us on.
  location.href = job.url;
}

async function finishAutoJob(job) {
  await setAutoJob(null);
  removeStatusBanner();

  chrome.runtime.sendMessage({
    type: "BCTND_AUTO_JOB_LOG",
    text: `finished: expected ${job.expectedCount}, captured ${job.capturedCount ?? 0} total (queued incrementally as each was captured)`,
  });

  // Triggering the last item may have navigated the tab to that
  // attachment's own page (see the comment in resumeAutoJobIfAny), so leave
  // the user back on the note page rather than wherever that click landed.
  if (location.href !== job.url) {
    location.href = job.url;
  }
}

async function handleDownloadAllClick(section, button) {
  // Disable immediately (before any awaits) so a fast double-click can't
  // start two jobs before the first setAutoJob() call below lands.
  button.disabled = true;

  const existingJob = await getAutoJob();
  if (existingJob && existingJob.url === location.href) {
    return; // A job is already in progress for this page; resumeAutoJobIfAny() drives it.
  }

  const expectedCount = parseExpectedCount(section.heading.textContent);
  if (!expectedCount) {
    button.textContent = "Error";
    setTimeout(() => {
      button.textContent = "Download All";
      button.disabled = false;
    }, 2500);
    return;
  }

  // Re-derive the section's index fresh rather than trusting a closed-over
  // index from whenever injectAttachmentButtons() last ran, since sections
  // above this one in the DOM could have appeared/disappeared since then.
  const sectionIndex = findAttachmentSections().findIndex((s) => s.heading === section.heading);
  if (sectionIndex === -1) {
    button.textContent = "Error";
    setTimeout(() => {
      button.textContent = "Download All";
      button.disabled = false;
    }, 2500);
    return;
  }

  button.textContent = `Fetching 1 of ${expectedCount}…`;

  await setAutoJob({
    url: location.href,
    course: getCourseName(),
    sectionIndex,
    expectedCount,
    nextItemIndex: 0,
    capturedCount: 0,
  });

  await resumeAutoJobIfAny();
}

// The feed loads more note cards as the user scrolls, and some sections may
// re-render (wiping a previously injected button), so re-scan on DOM
// mutations rather than only once at page load.
let injectScheduled = false;
function scheduleInjectAttachmentButtons() {
  if (injectScheduled) return;
  injectScheduled = true;
  requestAnimationFrame(() => {
    injectScheduled = false;
    injectAttachmentButtons();
  });
}

new MutationObserver(scheduleInjectAttachmentButtons).observe(document.body, {
  childList: true,
  subtree: true,
});

injectAttachmentButtons();

// Resumes an in-progress "Download All" auto-job after a reload (see
// resumeAutoJobIfAny() above). Fire-and-forget: this is a classic script
// (no top-level await), and there's nothing useful to do with the result
// here — the function drives its own reload/finish.
resumeAutoJobIfAny().catch((err) => {
  console.error("[BCT Notes Downloader] Resuming Download All failed:", err);
});
