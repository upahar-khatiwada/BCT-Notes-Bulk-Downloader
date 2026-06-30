// Mirrors background.js's SETTINGS_KEY/DEFAULT_SETTINGS/clampMaxConcurrent —
// there's no bundler in this project to share a module between them, so
// these stay in sync by convention, not by import.
const SETTINGS_KEY = "bctnd_settings";
const DEFAULT_SETTINGS = { folderPattern: "BCT Notes/{course}/{filename}", maxConcurrent: 2 };
const MAX_CONCURRENT_LIMIT = 5;

const folderPatternEl = document.getElementById("folder-pattern");
const maxConcurrentEl = document.getElementById("max-concurrent");
const saveBtn = document.getElementById("save-btn");
const statusEl = document.getElementById("status");

function clampMaxConcurrent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.maxConcurrent;
  return Math.min(MAX_CONCURRENT_LIMIT, Math.max(1, Math.round(n)));
}

async function loadSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = data[SETTINGS_KEY] ?? {};
  folderPatternEl.value = stored.folderPattern || DEFAULT_SETTINGS.folderPattern;
  maxConcurrentEl.value = clampMaxConcurrent(stored.maxConcurrent ?? DEFAULT_SETTINGS.maxConcurrent);
}

saveBtn.addEventListener("click", async () => {
  const folderPattern = folderPatternEl.value.trim() || DEFAULT_SETTINGS.folderPattern;
  const maxConcurrent = clampMaxConcurrent(maxConcurrentEl.value);

  await chrome.storage.local.set({ [SETTINGS_KEY]: { folderPattern, maxConcurrent } });

  folderPatternEl.value = folderPattern;
  maxConcurrentEl.value = maxConcurrent;
  statusEl.textContent = "Saved.";
  setTimeout(() => {
    statusEl.textContent = "";
  }, 2000);
});

loadSettings();
