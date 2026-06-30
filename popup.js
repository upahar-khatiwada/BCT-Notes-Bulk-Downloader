const fileListEl = document.getElementById("file-list");
const statusEl = document.getElementById("status");
const scanBtn = document.getElementById("scan-btn");
const downloadBtn = document.getElementById("download-btn");

const attachmentListEl = document.getElementById("attachment-list");
const selectAllBtn = document.getElementById("select-all-btn");
const downloadAttachmentsBtn = document.getElementById("download-attachments-btn");

let scannedFiles = [];

function renderFiles() {
  if (scannedFiles.length === 0) {
    fileListEl.innerHTML = '<div class="empty">No files found on this page.</div>';
    downloadBtn.disabled = true;
    return;
  }

  fileListEl.innerHTML = "";
  scannedFiles.forEach((file, i) => {
    // file.label comes from page content (a.textContent), so build the row
    // via DOM APIs rather than innerHTML to avoid it being parsed as markup.
    const row = document.createElement("label");
    row.className = "file-row";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.index = String(i);
    checkbox.checked = true;

    const label = document.createElement("span");
    label.textContent = file.label;

    row.append(checkbox, label);
    fileListEl.appendChild(row);
  });
  downloadBtn.disabled = false;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

scanBtn.addEventListener("click", async () => {
  statusEl.textContent = "Scanning...";
  const tab = await getActiveTab();
  if (!tab?.id) {
    statusEl.textContent = "No active tab.";
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: "BCTND_SCAN_PAGE" });
    scannedFiles = response?.files ?? [];
    renderFiles();
    statusEl.textContent = `Found ${scannedFiles.length} file(s).`;
  } catch {
    statusEl.textContent = "Couldn't reach this page. Open a bctnotes.com tab and try again.";
  }
});

downloadBtn.addEventListener("click", async () => {
  const checked = Array.from(fileListEl.querySelectorAll('input[type="checkbox"]:checked'))
    .map((cb) => scannedFiles[Number(cb.dataset.index)]);

  if (checked.length === 0) return;

  // The popup is the sender here (not content.js), so there's no sender.tab
  // for background.js to infer — pass it explicitly so a 403 retry knows
  // which tab to ask for a fresh signed URL.
  const tab = await getActiveTab();

  chrome.runtime.sendMessage(
    { type: "BCTND_START_DOWNLOADS", files: checked, tabId: tab?.id },
    (res) => {
      statusEl.textContent = `Queued ${res?.queued ?? 0} download(s).`;
    }
  );
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "BCTND_PROGRESS") {
    const { total, done, failed } = message.stats;
    statusEl.textContent = `Progress: ${done}/${total} done${failed ? `, ${failed} failed` : ""}.`;
  }
});

chrome.runtime.sendMessage({ type: "BCTND_GET_PROGRESS" }, (res) => {
  if (res?.stats?.total) {
    const { total, done, failed } = res.stats;
    statusEl.textContent = `Progress: ${done}/${total} done${failed ? `, ${failed} failed` : ""}.`;
  }
});

// --- Captured attachments (chrome.storage.session, populated by background.js) ---
// This is the network-sniffed "Attachments (N)" data, not the static scan
// above — see CLAUDE.md's "Two independent attachment-discovery paths".

let capturedAttachments = [];
let uncheckedFilenames = new Set();
let activeTabId = null;

function attachmentsStorageKey(tabId) {
  return `bctnd_attachments_${tabId}`;
}

function formatMeta(attachment) {
  const parts = [];
  if (attachment.size) parts.push(attachment.size);
  if (attachment.section) parts.push(attachment.section);
  return parts.join(" · ") || "Unknown size/section";
}

function renderAttachments() {
  if (capturedAttachments.length === 0) {
    attachmentListEl.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = 'No attachments captured yet. Click "Download All" on a note\'s Attachments section first.';
    attachmentListEl.appendChild(empty);
    downloadAttachmentsBtn.disabled = true;
    return;
  }

  attachmentListEl.innerHTML = "";
  capturedAttachments.forEach((attachment, i) => {
    // filename/size/section can originate from page/network content, so
    // build via DOM APIs (textContent) rather than innerHTML to avoid it
    // being parsed as markup.
    const row = document.createElement("label");
    row.className = "file-row";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.index = String(i);
    checkbox.checked = !uncheckedFilenames.has(attachment.filename);

    const info = document.createElement("span");
    info.className = "file-info";

    const name = document.createElement("span");
    name.className = "file-name";
    name.textContent = attachment.filename;

    const meta = document.createElement("span");
    meta.className = "file-meta";
    meta.textContent = formatMeta(attachment);

    info.append(name, meta);
    row.append(checkbox, info);
    attachmentListEl.appendChild(row);
  });
  downloadAttachmentsBtn.disabled = false;
}

attachmentListEl.addEventListener("change", (event) => {
  const checkbox = event.target.closest('input[type="checkbox"]');
  if (!checkbox) return;
  const attachment = capturedAttachments[Number(checkbox.dataset.index)];
  if (!attachment) return;
  if (checkbox.checked) uncheckedFilenames.delete(attachment.filename);
  else uncheckedFilenames.add(attachment.filename);
});

selectAllBtn.addEventListener("click", () => {
  uncheckedFilenames.clear();
  renderAttachments();
});

downloadAttachmentsBtn.addEventListener("click", async () => {
  const selected = capturedAttachments.filter((a) => !uncheckedFilenames.has(a.filename));
  if (selected.length === 0) return;

  const tab = await getActiveTab();
  const files = selected.map((a) => ({ url: a.url, filename: a.filename, course: tab?.title }));

  chrome.runtime.sendMessage(
    { type: "BCTND_START_DOWNLOADS", files, tabId: tab?.id },
    (res) => {
      statusEl.textContent = `Queued ${res?.queued ?? 0} download(s).`;
    }
  );
});

async function loadAttachments() {
  const tab = await getActiveTab();
  activeTabId = tab?.id ?? null;
  if (activeTabId == null) {
    capturedAttachments = [];
    renderAttachments();
    return;
  }

  chrome.runtime.sendMessage({ type: "BCTND_GET_ATTACHMENTS", tabId: activeTabId }, (res) => {
    capturedAttachments = res?.attachments ?? [];
    renderAttachments();
  });
}

// Keeps the checklist live if more attachments get captured (e.g. the user
// clicks "Download All" on the page) while the popup is still open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session" || activeTabId == null) return;
  const key = attachmentsStorageKey(activeTabId);
  if (!(key in changes)) return;
  capturedAttachments = changes[key].newValue ?? [];
  renderAttachments();
});

loadAttachments();
