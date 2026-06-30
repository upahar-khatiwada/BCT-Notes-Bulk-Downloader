// Service worker: owns the actual download queue so it survives popup/tab closes.

const STATE_KEY = "bctnd_queue_state";
const SETTINGS_KEY = "bctnd_settings";
const MAX_RETRIES = 1;
const MAX_CONCURRENT_LIMIT = 5; // Hard upper bound regardless of what's stored — R2 rate-limits aggressively.
const DEFAULT_SETTINGS = { folderPattern: "BCT Notes/{course}/{filename}", maxConcurrent: 2 };
const RESERVED_WINDOWS_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const AUTH_INTERRUPT_REASONS = new Set(["SERVER_FORBIDDEN", "SERVER_UNAUTHORIZED"]);

let queue = [];
let active = 0;
let stats = { total: 0, done: 0, failed: 0 };
let batchNotified = true; // No batch in progress at service-worker startup.
let settings = { ...DEFAULT_SETTINGS }; // Overwritten by restoreSettings() / the options page at runtime.

// downloadId -> queue item, so chrome.downloads.onChanged can resolve completions/failures
// back to the item that started them (the download() callback only gives us the id).
const inFlight = new Map();

async function persistState() {
  await chrome.storage.local.set({ [STATE_KEY]: { queue, stats } });
}

async function restoreState() {
  const data = await chrome.storage.local.get(STATE_KEY);
  if (data[STATE_KEY]) {
    queue = data[STATE_KEY].queue ?? [];
    stats = data[STATE_KEY].stats ?? stats;
  }
}

function clampMaxConcurrent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.maxConcurrent;
  return Math.min(MAX_CONCURRENT_LIMIT, Math.max(1, Math.round(n)));
}

function normalizeSettings(stored) {
  return {
    folderPattern: stored?.folderPattern || DEFAULT_SETTINGS.folderPattern,
    maxConcurrent: clampMaxConcurrent(stored?.maxConcurrent ?? DEFAULT_SETTINGS.maxConcurrent),
  };
}

async function restoreSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  settings = normalizeSettings(data[SETTINGS_KEY]);
}

// Lets the options page take effect immediately without restarting the
// service worker (and without options.js needing to know background.js's
// internals beyond the storage key).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && SETTINGS_KEY in changes) {
    settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
    pump(); // A raised concurrency limit should let queued items start right away.
  }
});

function broadcastProgress() {
  chrome.runtime.sendMessage({ type: "BCTND_PROGRESS", stats }).catch(() => {
    // No popup listening right now; ignore.
  });
}

function notifyBatchComplete() {
  if (batchNotified) return;
  batchNotified = true;
  const { done, failed, total } = stats;
  chrome.notifications.create({
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: "BCT Notes Bulk Downloader",
    message: `Finished: ${done} succeeded, ${failed} failed (of ${total}).`,
  });
}

function maybeFinishBatch() {
  if (active === 0 && queue.length === 0) notifyBatchComplete();
}

// chrome.downloads.download() only accepts a single relative path, so the
// "subfolder" structure is just slashes baked into that filename string.
// Each segment is sanitized independently so a course name (or a pattern
// segment from the options page) containing "/" can't accidentally create
// extra nesting or escape the configured folder structure.
function sanitizePathSegment(value, fallback) {
  let s = (value ?? "").toString().trim();
  s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/[. ]+$/, "");
  if (!s || RESERVED_WINDOWS_NAMES.test(s)) s = fallback;
  return s.slice(0, 80);
}

// `settings.folderPattern` is a user-editable template (set on the options
// page) like "BCT Notes/{course}/{filename}". Placeholders are substituted
// first, then each "/"-separated segment is sanitized independently, so a
// substituted value can't be used to traverse outside the pattern's shape.
function buildDownloadPath(pattern, course, filename) {
  const replaced = pattern.replace(/\{(course|filename)\}/g, (_, key) =>
    key === "course" ? course ?? "" : filename ?? ""
  );
  const segments = replaced.split("/");
  return segments
    .map((segment, i) => sanitizePathSegment(segment, i === segments.length - 1 ? "file" : "Misc"))
    .join("/");
}

function startDownload(item) {
  active++;
  chrome.downloads.download(
    {
      url: item.url,
      filename: buildDownloadPath(settings.folderPattern, item.course, item.filename),
      conflictAction: "uniquify",
      saveAs: false,
    },
    (downloadId) => {
      if (chrome.runtime.lastError || downloadId === undefined) {
        console.error(
          `[BCT Notes Downloader] Failed to start download for "${item.filename}":`,
          chrome.runtime.lastError?.message
        );
        finishItem(false);
        return;
      }
      inFlight.set(downloadId, item);
    }
  );
}

function finishItem(success) {
  active--;
  if (success) stats.done++;
  else stats.failed++;
  broadcastProgress();
  persistState();
  maybeFinishBatch();
  pump();
}

function pump() {
  while (active < settings.maxConcurrent && queue.length > 0) {
    startDownload(queue.shift());
  }
}

// Signed R2 URLs expire after 15 minutes (X-Amz-Expires=900) and the site only
// issues fresh ones in response to a real DOM interaction, so a 403 can't be
// retried with a plain re-request — we have to ask content.js to re-trigger
// the page's attachment loading, then read back whatever fresh URL that
// produced for this filename.
async function refetchUrl(item) {
  if (item.tabId == null) return null;

  let response;
  try {
    response = await chrome.tabs.sendMessage(item.tabId, {
      type: "BCTND_REFRESH_ATTACHMENT",
      filename: item.filename,
    });
  } catch {
    // Tab closed, or content script not present (e.g. navigated away).
    return null;
  }

  const key = attachmentsKey(item.tabId);
  const stored = await chrome.storage.session.get(key);
  const known = stored[key] ?? [];
  const match = known.find((a) => a.filename === item.filename);
  if (match) return match.url;

  const staticMatch = response?.staticFiles?.find((f) => f.filename === item.filename);
  return staticMatch?.url ?? null;
}

async function refetchAndRequeue(item) {
  try {
    const freshUrl = await refetchUrl(item);
    if (freshUrl) {
      queue.unshift({ ...item, url: freshUrl, retries: (item.retries ?? 0) + 1 });
    } else {
      console.error(`[BCT Notes Downloader] Couldn't refetch a fresh URL for "${item.filename}"; giving up.`);
      stats.failed++;
    }
  } catch (err) {
    console.error(`[BCT Notes Downloader] Refetch failed for "${item.filename}":`, err);
    stats.failed++;
  }
  broadcastProgress();
  persistState();
  maybeFinishBatch();
  pump();
}

chrome.downloads.onChanged.addListener((delta) => {
  const item = inFlight.get(delta.id);
  if (!item) return;

  if (delta.state?.current === "complete") {
    inFlight.delete(delta.id);
    finishItem(true);
    return;
  }

  if (delta.state?.current === "interrupted") {
    inFlight.delete(delta.id);
    const reason = delta.error?.current;

    if (AUTH_INTERRUPT_REASONS.has(reason) && (item.retries ?? 0) < MAX_RETRIES) {
      console.warn(`[BCT Notes Downloader] "${item.filename}" got ${reason}; refetching a fresh URL and retrying.`);
      active--; // Free the concurrency slot while we refetch; refetchAndRequeue re-pumps when done.
      refetchAndRequeue(item);
      return;
    }

    console.error(`[BCT Notes Downloader] Download failed for "${item.filename}": ${reason}`);
    finishItem(false);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "BCTND_START_DOWNLOADS") {
    const files = message.files ?? [];
    const tabId = sender.tab?.id ?? message.tabId ?? null;
    const items = files.map((f) => ({
      url: f.url,
      filename: f.filename,
      course: f.course,
      tabId,
      retries: 0,
    }));
    // Wait for the top-level restoreState() (see ready below) before
    // touching queue/stats. The Download-All auto-job spreads its messages
    // out over minutes with long idle gaps (page hydration/settle waits),
    // long enough for the MV3 service worker to terminate and restart
    // mid-job. On restart, restoreState() re-runs and overwrites `queue`
    // with whatever was last persisted — if that happened *after* this
    // handler had already pushed a freshly-queued item in memory, the
    // overwrite would silently drop it. Awaiting `ready` first guarantees
    // restoreState() has already finished before we push anything new.
    ready.then(() => {
      queue.push(...items);
      stats.total += items.length;
      batchNotified = false;
      persistState();
      pump();
      sendResponse({ queued: items.length });
    });
    return true;
  } else if (message.type === "BCTND_GET_PROGRESS") {
    ready.then(() => sendResponse({ stats }));
    return true;
  } else if (message.type === "BCTND_RESET") {
    ready.then(() => {
      queue = [];
      stats = { total: 0, done: 0, failed: 0 };
      batchNotified = true;
      persistState();
      sendResponse({ ok: true });
    });
    return true;
  } else if (message.type === "BCTND_GET_ATTACHMENTS") {
    // From content.js, sender.tab.id identifies the page. From popup.js
    // there's no sender.tab, so an explicit tabId is required instead.
    const tabId = sender.tab?.id ?? message.tabId;
    if (tabId == null) {
      sendResponse({ attachments: [] });
    } else {
      chrome.storage.session.get(attachmentsKey(tabId)).then((data) => {
        sendResponse({ attachments: data[attachmentsKey(tabId)] ?? [] });
      });
    }
  } else if (message.type === "BCTND_SET_ATTACHMENT_CONTEXT") {
    // content.js calls this immediately before triggering each attachment
    // item's load, so the network listener below has somewhere to pull
    // section/size metadata from — that data only exists in the DOM, not on
    // the signed-URL request itself.
    const tabId = sender.tab?.id;
    if (tabId != null) {
      pendingAttachmentContext.set(tabId, {
        section: message.section ?? null,
        size: message.size ?? null,
        setAt: Date.now(),
      });
    }
    sendResponse({ ok: true });
  } else if (message.type === "BCTND_GET_AUTO_JOB") {
    // See content.js's resumeAutoJobIfAny(): bctnotes.com only reacts to one
    // attachment click per page load, so "Download All" reloads the page
    // once per item. Module-level JS state doesn't survive a reload, so the
    // in-progress job (which item we're on, what we'd already captured
    // before starting) is persisted here instead.
    const tabId = sender.tab?.id;
    if (tabId == null) {
      sendResponse({ job: null });
    } else {
      chrome.storage.session.get(autoJobKey(tabId)).then((data) => {
        sendResponse({ job: data[autoJobKey(tabId)] ?? null });
      });
    }
  } else if (message.type === "BCTND_SET_AUTO_JOB") {
    const tabId = sender.tab?.id;
    if (tabId == null) {
      sendResponse({ ok: false });
    } else if (message.job) {
      chrome.storage.session.set({ [autoJobKey(tabId)]: message.job }).then(() => sendResponse({ ok: true }));
    } else {
      chrome.storage.session.remove(autoJobKey(tabId)).then(() => sendResponse({ ok: true }));
    }
  } else if (message.type === "BCTND_AUTO_JOB_LOG") {
    // Diagnostic channel for the Download-All auto-job: content.js's own
    // console gets wiped by every location.reload() in the job's loop, but
    // the service worker's console doesn't, so per-item outcomes are logged
    // here instead where they can actually be reviewed afterward.
    console.log(`[BCT Notes Downloader] ${message.text}`);
    sendResponse({ ok: true });
  }
  return true;
});

// Named so message handlers above can await it before touching shared
// state (queue/stats) — see the BCTND_START_DOWNLOADS comment for why.
const ready = Promise.all([restoreState(), restoreSettings()]).then(pump);

// --- Attachment sniffing -----------------------------------------------
// Signed R2 URLs only show up on the wire once a page section actually
// requests/renders its attachments, so we listen on the network layer and
// accumulate what we've seen per tab rather than relying on a single DOM scan.

const tabWriteLocks = new Map();

function attachmentsKey(tabId) {
  return `bctnd_attachments_${tabId}`;
}

function autoJobKey(tabId) {
  return `bctnd_autojob_${tabId}`;
}

// tabId -> { section, size, setAt }, set by BCTND_SET_ATTACHMENT_CONTEXT just
// before content.js triggers each item's load. Since items are triggered
// sequentially with a settle delay between them, "whatever context is
// current when the matching network request lands" is a reasonable (if not
// airtight) way to attribute DOM-only metadata to a network-only capture —
// there's no DOM-side id to correlate against instead (see findAttachmentSections()
// in content.js). A short TTL guards against attributing a slow-to-resolve
// request to a since-overwritten, unrelated context.
const ATTACHMENT_CONTEXT_TTL_MS = 5000;
const pendingAttachmentContext = new Map();

function isBctNotesUrl(rawUrl) {
  try {
    return /(^|\.)bctnotes\.com$/.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function extractFilename(rawUrl) {
  const queryIndex = rawUrl.indexOf("?");
  const pathPart = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const rawName = pathPart.slice(pathPart.lastIndexOf("/") + 1);
  if (!rawName) return null;
  try {
    return decodeURIComponent(rawName);
  } catch {
    return rawName;
  }
}

async function getBctNotesPageUrl(tabId, initiator) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url && isBctNotesUrl(tab.url)) return tab.url;
  } catch {
    // Tab may already be closed; fall back to the request's initiator.
  }
  if (initiator && isBctNotesUrl(initiator)) return initiator;
  return null;
}

// Storage reads/writes aren't atomic, and several attachment requests can
// land within the same tick (e.g. expanding a section with many files), so
// writes for a given tab are serialized to avoid losing updates.
function withTabLock(tabId, fn) {
  const prev = tabWriteLocks.get(tabId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  tabWriteLocks.set(tabId, next.catch(() => {}));
  return next;
}

async function recordAttachment(tabId, pageUrl, filename, url, context) {
  return withTabLock(tabId, async () => {
    const key = attachmentsKey(tabId);
    const data = await chrome.storage.session.get(key);
    const existing = data[key] ?? [];
    const match = existing.find((item) => item.filename === filename);
    if (match) {
      // Re-triggering an attachment (e.g. for a 403 retry) issues a fresh
      // signed URL with the same filename — overwrite rather than dedupe-skip
      // so refetchUrl() in the queue can actually pick up the new one. Only
      // overwrite section/size when fresh context is available so a retry
      // without context doesn't blank out what was already known.
      match.url = url;
      match.firstSeenAt = Date.now();
      if (context?.section) match.section = context.section;
      if (context?.size) match.size = context.size;
    } else {
      existing.push({
        filename,
        url,
        pageUrl,
        tabId,
        section: context?.section ?? null,
        size: context?.size ?? null,
        firstSeenAt: Date.now(),
      });
    }
    await chrome.storage.session.set({ [key]: existing });
  });
}

async function handleAttachmentRequest(details) {
  const { tabId, url, initiator } = details;
  if (tabId < 0) return; // Not associated with a tab (e.g. service worker fetch).

  const pageUrl = await getBctNotesPageUrl(tabId, initiator);
  if (!pageUrl) return;

  const filename = extractFilename(url);
  if (!filename) return;

  const context = pendingAttachmentContext.get(tabId);
  const freshContext = context && Date.now() - context.setAt <= ATTACHMENT_CONTEXT_TTL_MS ? context : null;

  await recordAttachment(tabId, pageUrl, filename, url, freshContext);
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    handleAttachmentRequest(details).catch(() => {});
  },
  { urls: ["*://*.r2.cloudflarestorage.com/v3/*"] }
);

// SPA navigation: bctnotes.com is client-side-routed, so moving between
// notes/courses doesn't necessarily trigger a full page load. Chrome still
// fires chrome.tabs.onUpdated with changeInfo.url for History API
// (pushState/replaceState) navigations, which is the only reliable signal
// available for "the user is now looking at a different page" in that case.
const lastKnownTabUrl = new Map();

function normalizeForNavCompare(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}${u.search}`; // Ignore #hash-only changes.
  } catch {
    return rawUrl;
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url || !isBctNotesUrl(changeInfo.url)) return;

  const normalized = normalizeForNavCompare(changeInfo.url);
  const previous = lastKnownTabUrl.get(tabId);
  lastKnownTabUrl.set(tabId, normalized);
  if (previous === normalized) return;

  // An in-progress Download-All auto-job (see resumeAutoJobIfAny() in
  // content.js) deliberately triggers attachment clicks that can themselves
  // navigate the tab to that attachment's own page (a same-tab SPA route
  // change — confirmed live), then navigates back to the note page once
  // it's done with that item. That's an expected, self-managed step of the
  // job, not the user leaving — clearing captured attachments or canceling
  // the job here would race against (and likely beat) the very capture
  // that click just triggered. So while a job is active for this tab, skip
  // all the clearing below entirely and leave cleanup to the job itself
  // (resumeAutoJobIfAny() navigates back to job.url, which this listener
  // ignores via the previous === normalized check above on the way back).
  const jobData = await chrome.storage.session.get(autoJobKey(tabId));
  if (jobData[autoJobKey(tabId)]) return;

  // Attachments captured so far belong to the page the user just left —
  // whether this was a full reload (which resets everything anyway) or a
  // same-tab SPA route change, they're stale now.
  chrome.storage.session.remove(attachmentsKey(tabId));
  pendingAttachmentContext.delete(tabId);

  // Previously injected "Download All" buttons may be attached to DOM nodes
  // React reuses for unrelated content on the new route; tell content.js to
  // forget what it injected and rescan from scratch.
  chrome.tabs.sendMessage(tabId, { type: "BCTND_PAGE_NAVIGATED" }).catch(() => {
    // No content script listening yet (e.g. mid-navigation); ignore.
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(attachmentsKey(tabId));
  chrome.storage.session.remove(autoJobKey(tabId));
  tabWriteLocks.delete(tabId);
  pendingAttachmentContext.delete(tabId);
  lastKnownTabUrl.delete(tabId);
});
