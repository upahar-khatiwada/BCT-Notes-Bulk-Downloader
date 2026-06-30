# BCT Notes Bulk Downloader

A Chrome/Edge extension for bulk-downloading note attachments from
[bctnotes.com](https://bctnotes.com). It finds the files attached to a note
(even though the site doesn't expose them as plain links) and queues them all
for download in one go, sorted into folders by course.

## Installing (unpacked)

This extension isn't published to the Chrome Web Store or Edge Add-ons store —
you load it directly from this folder in developer mode.

**Chrome:**
1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this project's folder.
4. The extension icon should appear in your toolbar. Pin it for easy access
   (puzzle-piece icon → pin).

**Edge:**
1. Go to `edge://extensions`.
2. Turn on **Developer mode** (left sidebar toggle).
3. Click **Load unpacked** and select this project's folder.

### Updating after a code change

- Edits to `background.js`, `manifest.json`, `options.html`/`options.js`: go
  back to the extensions page and click the extension's reload icon.
- Edits to `content.js`: also refresh (or re-open) any bctnotes.com tab —
  content scripts only load into tabs opened/refreshed after the reload.

## Using it

### On a bctnotes.com page

Each note's "Attachments (N)" box gets a small **Download All** button
injected next to its heading. Clicking it:
1. Triggers every attachment item in that section (the site only reveals a
   file's real download URL once you interact with it — see
   [Known limitations](#known-limitations)).
2. Waits briefly for those requests to come back.
3. Queues whatever it captured for download.

The button's label changes to show progress (`Loading…`, `Queued N`, `No
files captured`, `Error`) and resets after a couple of seconds.

### From the toolbar popup

Click the extension icon on a bctnotes.com tab to open the popup, which has
two independent sections:

- **Captured Attachments (this tab)** — a checklist of everything the
  extension has captured so far for the current tab (from clicking "Download
  All" on the page), showing each file's name, size, and which attachments
  section it came from. Everything is checked by default; deselect anything
  you don't want, or use **Select All** to re-check everything, then
  **Download Selected**.
- **Scan This Page** — a simpler fallback that just scans the current page for
  plain `<a href>` links pointing at files (works even for files that aren't
  behind the click-to-load "Attachments" UI).

### Options page

Right-click the extension icon → **Options** (or `chrome://extensions` →
Details → "Extension options") to configure:

- **Download folder pattern** — where files are saved, relative to your
  browser's default downloads folder. Supports `{course}` and `{filename}`
  placeholders; default is `BCT Notes/{course}/{filename}`. `{course}` is
  currently just the page's title.
- **Max concurrent downloads** — how many files download at once (1–5,
  default 2). Keep this low — see below.

Changes take effect immediately, no reload required.

## Known limitations

- **Signed URLs expire in 15 minutes.** bctnotes.com serves files from
  Cloudflare R2 via short-lived signed URLs (`X-Amz-Expires=900`). If you
  queue a large batch and it takes a while to work through, older entries can
  expire before their turn comes up. The extension retries once per file by
  asking the page to re-fetch a fresh URL, but if that also fails (or the tab
  has been closed/navigated away from), the download is marked failed rather
  than retried indefinitely.
- **Attachments only become known once you interact with them.** The site
  doesn't put filenames or URLs in the page's HTML — it only requests them
  over the network once an attachment item is clicked/hovered/scrolled into
  view. This means:
  - The popup's "Captured Attachments" list only shows what's been triggered
    so far on the current tab. If you haven't clicked "Download All" (or
    interacted with the attachments) on a note yet, its files won't show up.
  - "Download All" has to simulate scrolling/hovering/clicking every item in
    a section to get the site to reveal its files — there's no way to ask the
    site for a file list directly.
- **No reliable way to attribute a captured file to "this exact note" beyond
  page-level grouping.** Attachments are correlated to the section that
  triggered them by diffing what's newly captured against what was already
  known, and to a human-readable "section" label by triggering order
  (`Section 1`, `Section 2`, ...) — not by an actual note title, since the
  site's markup doesn't expose one in a way this extension can reliably
  select.
- **Possible double-downloads.** Clicking an attachment item to make the
  extension capture its URL also fires whatever the site's own click handler
  does — this could open a viewer, a new tab, or trigger the site's own
  native download for that file. This hasn't been confirmed against the live
  site; if you notice files being saved twice, that's the likely cause.
- **Rate limiting.** Cloudflare R2 can rate-limit a burst of simultaneous
  signed-URL requests. The default concurrency (2) is intentionally
  conservative; raising it in Options may cause more downloads to fail and
  need retrying.
- **Course/folder names are derived from the page title**, not a verified
  "course name" field, since the site's markup doesn't expose one in a stable
  way. Expect generic or noisy folder names if the page title isn't just the
  course name.
- **No Chrome Web Store / Edge Add-ons listing.** This must be loaded
  unpacked (see above), which means Chrome/Edge will periodically remind you
  it's running in developer mode — that's expected.
