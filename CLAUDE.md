# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Manifest V3 Chrome/Edge extension ("BCT Notes Bulk Downloader") for bulk-downloading
note attachments from https://bctnotes.com/*. There is no build step, no bundler, and
no package.json — it's plain unbundled JS loaded directly by the browser.

See [README.md](README.md) for user-facing install/usage instructions and the
known-limitations list; this file is architecture/internals documentation for
whoever (human or Claude) is editing the code.

## Running / reloading during development

There are no npm scripts, linter, or test suite in this repo. The development loop is:

1. Open `chrome://extensions` (or `edge://extensions`), enable Developer Mode.
2. "Load unpacked" → select this directory.
3. After editing `background.js` or `manifest.json`, click the extension's reload
   icon on that page. After editing `content.js`, also refresh the bctnotes.com tab
   (content scripts are not hot-reloaded into already-open tabs).
4. Service worker logs/errors: "Inspect views: service worker" link on the extension
   card. Content script logs: the page's own DevTools console.

## Architecture

### Two independent attachment-discovery paths

The extension finds downloadable files two different ways, because bctnotes.com
renders attachment items with no `href` and no filename in the DOM — the real
filename only exists in the signed R2 URL, which only hits the network once an
item is actually interacted with.

1. **Static DOM scan** (`content.js`: `scanForFiles` / `isDownloadableLink`) — finds
   plain `<a href>` links that already point at a file (matches a file extension on
   `bctnotes.com` or `*.r2.cloudflarestorage.com`). Used by the popup's "Scan This
   Page" button. This only catches files that are already real links, not the
   click-to-load "Attachments (N)" items described below.

2. **Network sniffing + DOM-triggered lazy-load** (the main path) — see below.

### "Attachments (N)" sections (content.js + background.js)

Each note card on a feed page has its own "Attachments (N)" box. The DOM shape
(verified against a live snippet) is always: a section wrapper with exactly two
children — a header row (icon + `<span>Attachments (N)</span>`) and an items grid
as the *next/last* sibling. Item rows show a generic "Attachment" label, a size,
and an "Internal" badge — never a filename or URL.

`content.js` finds sections by **matching the heading's text content** with
`ATTACHMENT_HEADING_RE` and walking up via `parentElement`, deliberately *not* by
matching Tailwind/shadcn class strings — those are build-generated and can shift
on redeploy, whereas the heading text and two-child structure are stable.

A `MutationObserver` re-runs `injectAttachmentButtons()` on DOM changes, because
(a) the feed lazy-loads more note cards on scroll, and (b) a section can
re-render and silently wipe a previously injected button. Injected buttons are
marked with `data-bctnd-button` on the header row (and `data-bctnd-injected-button`
on the button itself) to avoid double-injection.

On a SPA route change, background.js sends `BCTND_PAGE_NAVIGATED` (see the SPA
navigation note under "Network capture" below); the handler calls
`resetInjectedButtons()` (strips both markers and removes injected buttons)
before re-running `injectAttachmentButtons()`, since React may reuse a header
row's DOM node across routes — leaving a marker in place would silently skip
re-injecting a button onto what is, content-wise, a different note's section.

**Confirmed site behavior**: bctnotes.com only reacts to *one* attachment click
per page load — verified live: after one item is triggered (by the extension or
by a real, trusted mouse click), every other item in that section stops
responding to clicks entirely, real or synthetic, until the page is reloaded.
This looks like a deliberate anti-bulk-download limit (consistent with the site
already hiding filenames/hrefs until interaction — see the module comment
above) rather than a bug. Earlier theories (Chrome's popup blocker blocking
`window.open()`, stale DOM references after a re-render) were tested and ruled
out: intercepting `window.open()` made things *worse* (broke the one item that
used to work), and a real mouse click on a second item also did nothing, which
only a page-level/site-level gate explains.

Because of this, "Download All" can only get one item per page load. Getting
all N means reloading the page once per item — `handleDownloadAllClick` /
`resumeAutoJobIfAny` implement this as a cross-reload "auto-job":

1. `handleDownloadAllClick` (the injected button's click handler) snapshots the
   attachments `background.js` has captured *so far* for this tab
   (`BCTND_GET_ATTACHMENTS`), then persists a job —
   `{ url, sectionIndex, expectedCount, nextItemIndex: 0, beforeFilenames }` —
   via `BCTND_SET_AUTO_JOB`. Module-level JS state doesn't survive a reload, so
   this job record (held in `chrome.storage.session`, keyed by tab — see
   background.js below) is how progress carries across reloads.
2. It then calls `resumeAutoJobIfAny()`, the same function that runs
   unconditionally on every page load (alongside `injectAttachmentButtons()`).
   `resumeAutoJobIfAny` reads the job back, bails out if there isn't one or it
   belongs to a different URL, otherwise: waits for the target section/item to
   exist in the DOM (`waitForItem` — the page is client-rendered, so the
   section may not have hydrated yet even at `document_idle`, especially right
   after a reload), runs the scroll + hover + click sequence
   (`triggerAttachmentLoad`) on exactly one item — `items[nextItemIndex]` — and
   waits `SETTLE_DELAY_MS` for `background.js`'s network listener to capture
   the resulting signed-URL request.
3. If more items remain, it persists `nextItemIndex + 1` back into the job and
   calls `location.reload()`. Reloading to the *same* URL deliberately does not
   clear `background.js`'s captured-attachments storage (see the SPA
   navigation note below) — the whole scheme depends on that storage
   accumulating across every reload in the sequence.
4. Once `nextItemIndex` reaches the section's expected count,
   `finishAutoJob` re-fetches the attachment list, **diffs by filename**
   against the job's `beforeFilenames` snapshot (the only way to attribute
   captures back to "this job," since there's no DOM-side ID to correlate
   against and multiple sections can exist on one page), `console.warn`s if
   the diff count is short of expected, clears the job, and queues whatever
   was captured via `BCTND_START_DOWNLOADS`.

A small fixed-position status banner (`showStatusBanner`/`removeStatusBanner`,
`[data-bctnd-status-banner]`) is shown for the duration of the job so the user
has *some* feedback while the page reloads itself N times — the injected button
itself is recreated fresh on every reload and can't carry state across one.

`handleDownloadAllClick` guards against starting a second job while one is
already running for the current URL (checks `BCTND_GET_AUTO_JOB` first) and
disables the clicked button immediately, before any `await`, so a fast
double-click can't start two jobs before the first `BCTND_SET_AUTO_JOB` call
lands.

**Known unverified caveat**: dispatching a real `click` event also fires whatever
the site's own handler does (could open a viewer, a new tab, or trigger its own
native browser download per item) — this hasn't been directly confirmed,
independent of the one-click-per-load behavior above. If "Download All" seems to
double-download files, check whether the site's own click handler is
independently triggering a save, not just firing the network request the
extension wants to observe.

**Known limitation**: the 403-retry path (`refreshAllAttachments`, triggered via
`BCTND_REFRESH_ATTACHMENT`) still does a same-page multi-item trigger loop with
no reload between items, since it doesn't know in advance which single item's
URL expired. Given the one-click-per-load behavior above, it will only
successfully refresh whichever item it triggers first in DOM order on that
load — it has not been updated to use the auto-job/reload mechanism.

### Network capture (background.js)

`chrome.webRequest.onBeforeRequest` (non-blocking observation only) listens for
`*://*.r2.cloudflarestorage.com/v3/*` and, for requests belonging to a
bctnotes.com tab, records
`{ filename, url, pageUrl, tabId, section, size, firstSeenAt }` into
`chrome.storage.session` under key `bctnd_attachments_<tabId>`, deduped by
filename (`recordAttachment` upserts on a repeat filename — see the 403 retry
note below). Tab→page association is resolved via `chrome.tabs.get(tabId)`,
falling back to `details.initiator` if the tab is already gone by the time the
callback runs.

`section`/`size` are DOM-only facts the network request itself can't carry, so
`content.js` reports them out-of-band: right before triggering each item it
sends `BCTND_SET_ATTACHMENT_CONTEXT { section, size }`, which background.js
stashes in `pendingAttachmentContext` (tabId → `{ section, size, setAt }`,
TTL'd via `ATTACHMENT_CONTEXT_TTL_MS`). When the matching signed-URL request
lands shortly after, `handleAttachmentRequest` attaches whatever context is
still fresh. This is attribution-by-timing, not a real correlation id (same
caveat as the diffing in `handleDownloadAllClick` below) — sequential,
delay-spaced triggering makes it reliable in practice but not airtight.
`size` is extracted from an item row's `textContent` via a regex hunting for a
byte-size-looking substring (`ITEM_SIZE_RE`); `section` is just `Section N`
for the Nth "Attachments" box on the page, since there's no verified
selector for a note-card title to label sections with anything more specific.

Filename extraction (`extractFilename`) is deliberately a manual substring
operation (split on the last `?`, then take everything after the last `/`, then
`decodeURIComponent`) rather than relying on `URL.pathname`, to match the exact
"between the last `/` and `?`" rule the signed URLs follow.

Reads/writes against `chrome.storage.session` for a given tab are serialized
through `withTabLock` (a tiny per-tab promise chain) because several attachment
requests can land in the same tick when a section is triggered, and
`storage.session.get`/`set` is not atomic — without the lock, concurrent
read-modify-write cycles could silently drop entries.

`chrome.tabs.onRemoved` clears a closed tab's stored attachments and lock so
`chrome.storage.session` doesn't accumulate orphaned entries.

**SPA navigation**: bctnotes.com is client-side-routed (Next.js), so moving
between notes/courses in the same tab doesn't necessarily reload the page —
the content script keeps running, but any attachments already captured for
that tab belong to a page the user has now left. `chrome.tabs.onUpdated`
still fires with `changeInfo.url` for History API (`pushState`/`replaceState`)
navigations even without a real navigation, so background.js listens for that
(`lastKnownTabUrl`, comparing origin+pathname+search and ignoring hash-only
changes) and, on a real change for a bctnotes.com tab: clears that tab's
`chrome.storage.session` entry, `pendingAttachmentContext`, and any in-progress
Download-All auto-job (see above), then sends `BCTND_PAGE_NAVIGATED` to the tab
so `content.js` can reset (see below).

A plain reload to the *same* URL does **not** trigger this clearing — the
`previous === normalized` check no-ops it even if `chrome.tabs.onUpdated` fires
at all for an unchanged URL. This is relied upon, not just tolerated: the
Download-All auto-job above deliberately reloads the page once per attachment
and depends on the captured-attachments storage surviving every one of those
reloads so it can diff against a single before-snapshot at the end.

### Download queue (background.js)

Separately from attachment discovery, `background.js` owns a download queue
(`queue`, `stats`) with bounded concurrency (`settings.maxConcurrent`, set via
the options page, clamped to `[1, MAX_CONCURRENT_LIMIT=5]` — kept low by
default because R2 signed URLs are easy to rate-limit and only live for 15
minutes) via `chrome.downloads.download`. State is persisted to
`chrome.storage.local` (key `bctnd_queue_state`) so the queue survives the
popup closing or the service worker going idle/restarting; progress is
broadcast to any open popup via `BCTND_PROGRESS` messages, and a
`chrome.notifications` toast fires once a batch (everything queued since the
queue last drained to empty) finishes, showing the success/fail counts.

Each queued item carries `{ url, filename, course, tabId, retries }`. Files
are saved under `settings.folderPattern` (default
`BCT Notes/{course}/{filename}`, configurable on the options page —
`buildDownloadPath` substitutes `{course}`/`{filename}` and sanitizes each
`/`-separated segment independently via `sanitizePathSegment`, so a
substituted value can't escape the pattern's shape). `course` comes from
`content.js`'s `getCourseName()` (currently just `document.title`, sanitized
— deliberately not a CSS selector guess, see "Site being scraped" below) and
is attached per-batch by whichever sender queued the files.

**403 retry**: signed R2 URLs expire via `X-Amz-Expires=900` (15 min) and the
site only issues fresh ones in response to a real DOM interaction — there's no
API to just re-request one. So `chrome.downloads.onChanged` watches for
`interrupted` downloads with reason `SERVER_FORBIDDEN`/`SERVER_UNAUTHORIZED`
and, once per item (`MAX_RETRIES = 1`), asks the originating tab's
`content.js` to re-run `refreshAllAttachments()` — a blunt re-trigger of every
attachment item on the page, since (per the diffing caveat above) there's no
way to target just the one item that produced the expired filename. After
that settles, `refetchUrl()` re-reads `chrome.storage.session` for a
filename match (`recordAttachment` now **upserts** the URL on a repeat
filename instead of dedupe-skipping, specifically so this retry path can see
the refreshed signed URL) and falls back to a fresh static-scan match if not
found there. If no fresh URL turns up, the item is marked failed rather than
retried again.

Items queued from the popup's static-scan path don't have a `sender.tab`
(the message comes from the popup, not a content script), so `popup.js`
passes `tabId` explicitly in the `BCTND_START_DOWNLOADS` message for the
retry path to have something to message.

### Popup UI (popup.html + popup.js)

Two independent sections, matching the two discovery paths above:

1. **"Captured Attachments (this tab)"** — reads the active tab's
   `chrome.storage.session` entry (via `BCTND_GET_ATTACHMENTS { tabId }`,
   since the popup has no `sender.tab` of its own) and renders a checklist
   showing filename + `formatMeta()` (size · section), all checked by
   default. "Select All" clears any deselections; "Download Selected" sends
   the checked subset via `BCTND_START_DOWNLOADS`, using `tab.title` as
   `course` (the same value `content.js`'s `getCourseName()` would compute,
   just read directly via the `chrome.tabs.Tab.title` property instead of a
   content-script round trip). A `chrome.storage.onChanged` listener keeps
   the list live if more attachments get captured while the popup is open
   (e.g. the user clicks "Download All" on the page itself).
2. **"Scan This Page"** — unchanged static-scan checklist, wired to its own
   `download-btn`.

Both render functions build rows via `document.createElement`/`textContent`
rather than `innerHTML` string interpolation — filenames, sizes, and section
labels all originate from page/network content, so treating them as trusted
HTML would be an XSS hole.

### Options page (options.html + options.js)

Registered via `manifest.json`'s `options_ui` (`open_in_tab: true`), reachable
from `chrome://extensions` → Details → "Extension options". Lets the user edit
`settings.folderPattern` and `settings.maxConcurrent`, persisted to
`chrome.storage.local` under `bctnd_settings`. background.js picks up changes
live via its own `chrome.storage.onChanged` listener (no service worker
restart needed), and re-`pump()`s in case the limit was raised.

`options.js` duplicates `SETTINGS_KEY`/`DEFAULT_SETTINGS`/`clampMaxConcurrent`
from background.js rather than importing them — there's no bundler in this
project, so there's nothing to share a module through; keep the two in sync
by hand if either changes.

### Message protocol (chrome.runtime messages between content.js / popup.js / background.js)

| Type | Sent by | Handled by | Purpose |
|---|---|---|---|
| `BCTND_SCAN_PAGE` | popup.js | content.js | Run the static `<a href>` DOM scan |
| `BCTND_GET_ATTACHMENTS` | content.js, popup.js | background.js | Read back captured attachments for a tab (`sender.tab.id`, or `message.tabId` from popup.js) |
| `BCTND_SET_ATTACHMENT_CONTEXT` | content.js | background.js | Stash `{section, size}` just before triggering an item, for the next captured request on this tab to pick up |
| `BCTND_START_DOWNLOADS` | popup.js, content.js | background.js | Enqueue `{url, filename, course}` files for download |
| `BCTND_REFRESH_ATTACHMENT` | background.js | content.js | Re-trigger all attachments on the page to obtain a fresh signed URL after a 403 |
| `BCTND_PAGE_NAVIGATED` | background.js | content.js | SPA route change detected (`chrome.tabs.onUpdated`) — reset injected buttons and rescan |
| `BCTND_GET_AUTO_JOB` | content.js | background.js | Read back the in-progress Download-All auto-job for this tab, if any (`sender.tab.id`) |
| `BCTND_SET_AUTO_JOB` | content.js | background.js | Persist (or, with `job: null`, clear) the Download-All auto-job for this tab |
| `BCTND_GET_PROGRESS` | popup.js | background.js | Poll current queue stats |
| `BCTND_RESET` | popup.js | background.js | Clear the queue/stats |
| `BCTND_PROGRESS` | background.js | popup.js | Broadcast progress after each download settles |

### manifest.json permissions, and why each is there

- `downloads` — `chrome.downloads.download()` in background.js.
- `storage` — both `chrome.storage.local` (queue state) and `chrome.storage.session`
  (per-tab captured attachments).
- `scripting` — declared for future programmatic injection; the content script is
  currently registered statically in `content_scripts`, so this isn't load-bearing
  yet.
- `webRequest` — required for the non-blocking `onBeforeRequest` listener in
  background.js. No `webRequestBlocking` is used or needed (observation only).
- `notifications` — the completion toast (`chrome.notifications.create`) fired
  after a download batch drains.
- `host_permissions` for `bctnotes.com`/`*.bctnotes.com` (content script + page
  identity checks) and `*.r2.cloudflarestorage.com` (the network listener's target,
  and so `chrome.downloads.download` is permitted to fetch signed URLs on that
  origin). This host permission is also what makes `tab.url` (in
  `getBctNotesPageUrl`) and `changeInfo.url` (in the SPA-navigation
  `chrome.tabs.onUpdated` listener) visible without declaring the broader
  `tabs` permission — Chrome only redacts those fields for tabs the extension
  doesn't otherwise have host access to.

`options_ui` doesn't require its own permission entry — it just points at
`options.html`.

## Site being scraped (bctnotes.com)

Appears to be a Next.js/React app using Tailwind + shadcn/ui (`data-slot`
attributes, `lucide-*` icon classes). The public homepage is mostly static
navigation; actual note/attachment content is rendered client-side and was only
inspected via a pasted live HTML snippet from an authenticated session — it was
not (and likely cannot be) fetched directly by tooling. If the site's markup
changes, re-paste a fresh snippet of an "Attachments (N)" section before changing
`findAttachmentSections()`'s selectors, rather than guessing.

## Icons

`icons/*.png` are placeholder PNGs (flat blue square + white download-arrow
glyph), generated by a one-off Python script that was deleted after running.
Replace with real artwork before publishing to a store.
