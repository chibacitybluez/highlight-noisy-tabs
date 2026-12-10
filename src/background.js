import {
  DEFAULT_SETTINGS,
  SESSION_GROUP_STATE_KEY,
  STORAGE_KEY,
  isInjectableUrl,
  isTabNoisy,
  normalizeSettings,
} from './shared/constants.js';

const TAB_GROUP_ID_NONE = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
const MAX_FAVICON_BYTES = 256 * 1024;
const MAX_FAVICON_CACHE_SIZE = 64;

/** @type {Map<string, string | null>} */
const faviconDataUrlCache = new Map();

/** @type {Map<number, string>} */
const originalTabFavicons = new Map();

/**
 * Remembers the last real (http/https) favicon URL seen for a tab so overlay mode
 * can still render the original icon even after our data: URL highlight is active.
 * @param {chrome.tabs.Tab | undefined} tab
 */
function rememberOriginalFavicon(tab) {
  if (!tab?.id || typeof tab.favIconUrl !== 'string') {
    return;
  }
  if (tab.favIconUrl.startsWith('http://') || tab.favIconUrl.startsWith('https://')) {
    originalTabFavicons.set(tab.id, tab.favIconUrl);
  }
}

/** @type {Promise<void>} */
let groupSyncChain = Promise.resolve();

/** @type {Promise<void>} */
let badgeSyncChain = Promise.resolve();

/**
 * Loads normalized extension settings from chrome.storage.local.
 */
async function getSettings() {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return normalizeSettings(result[STORAGE_KEY]);
  } catch {
    return normalizeSettings(DEFAULT_SETTINGS);
  }
}

/**
 * Persists partial settings update and returns the full normalized settings.
 * @param {Partial<typeof DEFAULT_SETTINGS>} patch
 */
async function updateSettings(patch) {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

/**
 * Loads persisted session state for managed Chrome tab groups.
 */
async function getGroupState() {
  try {
    const result = await chrome.storage.session.get(SESSION_GROUP_STATE_KEY);
    const state = result[SESSION_GROUP_STATE_KEY];
    if (state && typeof state === 'object') {
      return {
        managedGroups:
          state.managedGroups && typeof state.managedGroups === 'object'
            ? { ...state.managedGroups }
            : {},
        movedTabs:
          state.movedTabs && typeof state.movedTabs === 'object' ? { ...state.movedTabs } : {},
      };
    }
  } catch {
    // Fallback if session storage is unavailable
  }
  return { managedGroups: {}, movedTabs: {} };
}

/**
 * Saves managed tab group session state.
 * @param {{ managedGroups: Record<string, number>, movedTabs: Record<string, { previousGroupId: number, windowId: number }> }} state
 */
async function saveGroupState(state) {
  try {
    await chrome.storage.session.set({ [SESSION_GROUP_STATE_KEY]: state });
  } catch {
    // Ignore storage session errors
  }
}

/**
 * Converts an ArrayBuffer to a base64 string without stack overflow.
 * @param {ArrayBuffer} buffer
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Fetches a tab's favicon URL from the background worker to avoid page CORS taint.
 * @param {string | undefined} url
 * @returns {Promise<string | null>}
 */
async function fetchFaviconDataUrl(url) {
  if (!url || typeof url !== 'string') {
    return null;
  }
  if (url.startsWith('data:image/')) {
    return url;
  }
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return null;
  }
  if (faviconDataUrlCache.has(url)) {
    return faviconDataUrlCache.get(url) ?? null;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      credentials: 'omit',
    });
    if (!response.ok) {
      return null;
    }
    const contentType = (response.headers.get('content-type') || 'image/png').split(';')[0].trim();
    if (!contentType.startsWith('image/')) {
      return null;
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_FAVICON_BYTES) {
      return null;
    }
    const dataUrl = `data:${contentType};base64,${arrayBufferToBase64(buffer)}`;
    if (faviconDataUrlCache.size >= MAX_FAVICON_CACHE_SIZE) {
      const oldestKey = faviconDataUrlCache.keys().next().value;
      if (oldestKey !== undefined) {
        faviconDataUrlCache.delete(oldestKey);
      }
    }
    faviconDataUrlCache.set(url, dataUrl);
    return dataUrl;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Sends highlight state to a tab's content script.
 * Injects the content script on demand if the tab is noisy and doesn't have it loaded yet.
 * @param {chrome.tabs.Tab} tab
 * @param {ReturnType<typeof normalizeSettings>} settings
 */
async function syncTabHighlight(tab, settings) {
  if (!tab?.id || !isInjectableUrl(tab.url)) {
    return;
  }

  rememberOriginalFavicon(tab);

  const shouldHighlight = settings.enabled && isTabNoisy(tab, settings);
  let faviconDataUrl = null;
  if (shouldHighlight && settings.highlightFavicon && settings.faviconStyle === 'overlay') {
    const sourceFaviconUrl =
      tab.favIconUrl && !tab.favIconUrl.startsWith('data:')
        ? tab.favIconUrl
        : originalTabFavicons.get(tab.id);
    faviconDataUrl = await fetchFaviconDataUrl(sourceFaviconUrl);
  }

  const payload = {
    type: 'SET_HIGHLIGHT',
    active: shouldHighlight,
    settings: {
      highlightFavicon: settings.highlightFavicon,
      faviconStyle: settings.faviconStyle,
      pulseFavicon: settings.pulseFavicon,
      accentColor: settings.accentColor,
      highlightTitle: settings.highlightTitle,
      titlePrefix: settings.titlePrefix,
    },
    faviconDataUrl,
  };

  try {
    await chrome.tabs.sendMessage(tab.id, payload);
  } catch {
    if (!shouldHighlight) {
      // Tab does not have our content script loaded and does not need highlighting.
      return;
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['src/content.js'],
      });
      await chrome.tabs.sendMessage(tab.id, payload);
    } catch {
      // Restricted or discarded tab — silently skip.
    }
  }
}

/**
 * Updates the extension toolbar badge & tooltip to reflect current noisy tabs.
 * @param {ReturnType<typeof normalizeSettings>} settings
 * @param {chrome.tabs.Tab[]} [tabsOverride]
 */
function queueBadgeUpdate(settings, tabsOverride) {
  badgeSyncChain = badgeSyncChain
    .then(() => updateBadgeNow(settings, tabsOverride))
    .catch(() => {});
  return badgeSyncChain;
}

/**
 * @param {ReturnType<typeof normalizeSettings>} settings
 * @param {chrome.tabs.Tab[]} [tabsOverride]
 */
async function updateBadgeNow(settings, tabsOverride) {
  const tabs = tabsOverride ?? (await chrome.tabs.query({}));
  const noisyTabs = tabs.filter((tab) => isTabNoisy(tab, settings));
  const count = noisyTabs.length;

  if (!settings.enabled) {
    await chrome.action.setBadgeText({ text: 'AUS' });
    await chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
    await chrome.action.setTitle({
      title: 'Highlight Noisy Tabs (pausiert)',
    });
    return;
  }

  if (count > 0 && settings.showBadgeCount) {
    await chrome.action.setBadgeText({ text: count > 99 ? '99+' : String(count) });
    await chrome.action.setBadgeBackgroundColor({ color: settings.accentColor });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }

  const tooltip =
    count === 0
      ? 'Highlight Noisy Tabs – Kein Tab spielt gerade Audio ab'
      : count === 1
        ? `Highlight Noisy Tabs – 1 Tab spielt gerade Audio ab`
        : `Highlight Noisy Tabs – ${count} Tabs spielen gerade Audio ab`;
  await chrome.action.setTitle({ title: tooltip });
}

/**
 * Serializes Chrome Tab Group updates so concurrent events never create duplicate groups.
 * @param {ReturnType<typeof normalizeSettings>} settings
 * @param {chrome.tabs.Tab[]} [tabsOverride]
 */
function queueTabGroupSync(settings, tabsOverride) {
  groupSyncChain = groupSyncChain
    .then(() => syncTabGroupsNow(settings, tabsOverride))
    .catch(() => {});
  return groupSyncChain;
}

/**
 * Optionally groups noisy tabs into a colored Chrome Tab Group and restores them when quiet.
 * @param {ReturnType<typeof normalizeSettings>} settings
 * @param {chrome.tabs.Tab[]} [tabsOverride]
 */
async function syncTabGroupsNow(settings, tabsOverride) {
  if (!chrome.tabGroups || !chrome.tabs.group || !chrome.tabs.ungroup) {
    return;
  }

  const tabs = tabsOverride ?? (await chrome.tabs.query({}));
  const tabById = new Map(tabs.filter((t) => t.id != null).map((t) => [t.id, t]));
  const state = await getGroupState();
  let stateChanged = false;

  // Validate existing managed groups
  const existingGroups = await chrome.tabGroups.query({}).catch(() => []);
  const existingGroupIds = new Set(existingGroups.map((g) => g.id));
  for (const [winKey, groupId] of Object.entries(state.managedGroups)) {
    if (!existingGroupIds.has(groupId)) {
      delete state.managedGroups[winKey];
      stateChanged = true;
    }
  }

  const groupingActive = settings.enabled && settings.groupNoisyTabs;

  // 1. Restore tabs that were moved by us and are no longer noisy (or grouping disabled)
  for (const [tabIdStr, info] of Object.entries(state.movedTabs)) {
    const tabId = Number(tabIdStr);
    const tab = tabById.get(tabId);
    if (!tab) {
      delete state.movedTabs[tabIdStr];
      stateChanged = true;
      continue;
    }

    const stillNeedsGrouping = groupingActive && !tab.pinned && isTabNoisy(tab, settings);
    if (stillNeedsGrouping) {
      continue;
    }

    const managedGroupId = state.managedGroups[String(tab.windowId)];
    if (managedGroupId !== undefined && tab.groupId === managedGroupId) {
      try {
        if (
          info.previousGroupId !== undefined &&
          info.previousGroupId !== TAB_GROUP_ID_NONE &&
          existingGroupIds.has(info.previousGroupId)
        ) {
          await chrome.tabs.group({ tabIds: tabId, groupId: info.previousGroupId });
        } else {
          await chrome.tabs.ungroup(tabId);
        }
      } catch {
        // Tab may have been closed or pinned in the meantime
      }
    }
    delete state.movedTabs[tabIdStr];
    stateChanged = true;
  }

  // 2. Group currently noisy unpinned tabs when grouping is active
  if (groupingActive) {
    for (const tab of tabs) {
      if (tab.id == null || tab.pinned || !isTabNoisy(tab, settings)) {
        continue;
      }
      const winKey = String(tab.windowId);
      let groupId = state.managedGroups[winKey];
      if (groupId !== undefined && !existingGroupIds.has(groupId)) {
        groupId = undefined;
        delete state.managedGroups[winKey];
        stateChanged = true;
      }

      if (tab.groupId === groupId && groupId !== undefined) {
        continue;
      }

      if (!state.movedTabs[String(tab.id)]) {
        state.movedTabs[String(tab.id)] = {
          previousGroupId: tab.groupId ?? TAB_GROUP_ID_NONE,
          windowId: tab.windowId,
        };
        stateChanged = true;
      }

      try {
        if (groupId !== undefined) {
          await chrome.tabs.group({ tabIds: tab.id, groupId });
        } else {
          const newGroupId = await chrome.tabs.group({
            tabIds: tab.id,
            createProperties: { windowId: tab.windowId },
          });
          state.managedGroups[winKey] = newGroupId;
          existingGroupIds.add(newGroupId);
          groupId = newGroupId;
          stateChanged = true;
        }
      } catch {
        // Ignore if tab cannot be grouped (e.g. closing/dragging)
      }
    }

    // 3. Keep managed groups' visual title and color synced with settings
    for (const [winKey, groupId] of Object.entries(state.managedGroups)) {
      if (!existingGroupIds.has(groupId)) {
        delete state.managedGroups[winKey];
        stateChanged = true;
        continue;
      }
      try {
        await chrome.tabGroups.update(groupId, {
          title: settings.tabGroupTitle,
          color: settings.tabGroupColor,
          collapsed: false,
        });
      } catch {
        delete state.managedGroups[winKey];
        stateChanged = true;
      }
    }
  }

  if (stateChanged) {
    await saveGroupState(state);
  }
}

/**
 * Synchronizes all tabs, badges, and optional tab groups.
 */
async function syncAllTabs() {
  const settings = await getSettings();
  const tabs = await chrome.tabs.query({});
  await Promise.all([
    ...tabs.map((tab) => syncTabHighlight(tab, settings)),
    queueBadgeUpdate(settings, tabs),
    queueTabGroupSync(settings, tabs),
  ]);
}

/**
 * Builds the popup state payload.
 */
async function buildPopupState() {
  const settings = await getSettings();
  const [tabs, currentWindow] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows.getLastFocused().catch(() => null),
  ]);
  const currentWindowId = currentWindow?.id ?? null;

  const pinnedCountByWindow = new Map();
  for (const tab of tabs) {
    if (tab.pinned) {
      pinnedCountByWindow.set(tab.windowId, (pinnedCountByWindow.get(tab.windowId) || 0) + 1);
    }
  }

  const mapTab = (tab) => {
    rememberOriginalFavicon(tab);
    const displayFavIconUrl =
      tab.favIconUrl && !tab.favIconUrl.startsWith('data:')
        ? tab.favIconUrl
        : (tab.id != null ? originalTabFavicons.get(tab.id) : '') || '';
    const leftmostIndex = tab.pinned ? 0 : pinnedCountByWindow.get(tab.windowId) || 0;
    return {
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      isLeftmost: tab.index === leftmostIndex,
      title: tab.title || tab.url || 'Unbenannter Tab',
      url: tab.url || '',
      favIconUrl: displayFavIconUrl,
      audible: Boolean(tab.audible),
      muted: Boolean(tab.mutedInfo?.muted),
      pinned: Boolean(tab.pinned),
      active: Boolean(tab.active),
      injectable: isInjectableUrl(tab.url),
    };
  };

  const noisyTabs = tabs.filter((tab) => isTabNoisy(tab, settings)).map(mapTab);
  const mutedTabs = tabs
    .filter((tab) => Boolean(tab.mutedInfo?.muted) && !isTabNoisy(tab, settings))
    .map(mapTab);

  return {
    settings,
    noisyTabs,
    mutedTabs,
    currentWindowId,
  };
}

/**
 * Runs inside each frame (MAIN world) to pause all active audio/video sources.
 * Exported only via executeScript serialization — must be completely self-contained.
 */
function pauseAudioSourcesInFrame() {
  let pausedCount = 0;

  // 1. Pause detached HTMLMediaElement & suspend Web Audio AudioContexts via tracker
  try {
    const tracker = window.__highlightNoisyTabsMediaTracker;
    if (tracker && typeof tracker.pauseTrackedMedia === 'function') {
      pausedCount += Number(tracker.pauseTrackedMedia()) || 0;
    }
  } catch {
    // Ignore
  }

  // 2. Recursively pause all playing <audio>/<video> elements in DOM & open Shadow DOMs
  const visitedRoots = new Set();
  const scanRoot = (root) => {
    if (!root || visitedRoots.has(root)) return;
    visitedRoots.add(root);

    try {
      const mediaElements = root.querySelectorAll('audio, video');
      for (const media of mediaElements) {
        try {
          if (!media.paused && !media.ended && typeof media.pause === 'function') {
            media.pause();
            pausedCount++;
          }
        } catch {
          // Ignore individual element failure
        }
      }

      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          scanRoot(el.shadowRoot);
        }
      }
    } catch {
      // Ignore DOM traversal failure
    }
  };

  scanRoot(document);

  // 3. Fallback for web players that manage playback state outside standard media tags
  if (pausedCount === 0) {
    try {
      // YouTube player API
      const ytPlayer = document.getElementById('movie_player');
      if (
        ytPlayer &&
        typeof ytPlayer.pauseVideo === 'function' &&
        (typeof ytPlayer.getPlayerState !== 'function' || ytPlayer.getPlayerState() === 1)
      ) {
        ytPlayer.pauseVideo();
        pausedCount++;
      }
    } catch {
      // Ignore
    }
  }

  if (pausedCount === 0) {
    const isVisible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const tryClick = (el) => {
      if (el && isVisible(el) && typeof el.click === 'function') {
        el.click();
        pausedCount++;
        return true;
      }
      return false;
    };

    try {
      // Spotify Web Player
      const spotifyBtn = document.querySelector('button[data-testid="control-button-playpause"]');
      if (spotifyBtn && /pause|pausieren/i.test(spotifyBtn.getAttribute('aria-label') || '')) {
        tryClick(spotifyBtn);
      }

      // SoundCloud
      if (pausedCount === 0) {
        const scBtn = document.querySelector('button.playControl.playing');
        tryClick(scBtn);
      }

      // Generic visible pause control button
      if (pausedCount === 0) {
        const candidates = document.querySelectorAll(
          'button[aria-label], [role="button"][aria-label], button[title]'
        );
        for (const btn of candidates) {
          const label = (btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
          if (/^(pause|pausieren)(\b|\s|\(|$)/i.test(label) && tryClick(btn)) {
            break;
          }
        }
      }
    } catch {
      // Ignore fallback failures
    }
  }

  return pausedCount;
}

/**
 * Moves a tab to the leftmost valid index in its window.
 * For unpinned tabs, that is right after any pinned tabs.
 * @param {chrome.tabs.Tab} tab
 * @returns {Promise<boolean>} true if the tab was moved
 */
async function moveTabToLeftmost(tab) {
  if (!tab?.id) {
    return false;
  }
  const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
  const targetIndex = tab.pinned ? 0 : windowTabs.filter((t) => t.pinned).length;
  if (tab.index === targetIndex) {
    return false;
  }
  await chrome.tabs.move(tab.id, { index: targetIndex });
  return true;
}

/**
 * Automatically moves a tab (or its managed audio group) to the leftmost unpinned slot
 * when it begins playing audio and `autoMoveNoisyLeft` is enabled.
 * @param {number} tabId
 * @param {ReturnType<typeof normalizeSettings>} settings
 */
async function autoMoveNoisyTabLeft(tabId, settings) {
  if (!settings.enabled || !settings.autoMoveNoisyLeft) {
    return;
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.pinned || !isTabNoisy(tab, settings)) {
    return;
  }

  const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
  const targetIndex = windowTabs.filter((t) => t.pinned).length;

  // If Tab Groups mode is also active and this tab is inside our managed Audio group,
  // move the group itself to the far left (and place this tab first in the group)
  // so grouping and auto-move work harmoniously without ungrouping.
  if (settings.groupNoisyTabs && tab.groupId !== undefined && tab.groupId !== TAB_GROUP_ID_NONE) {
    const state = await getGroupState();
    const managedGroupId = state.managedGroups[String(tab.windowId)];
    if (managedGroupId !== undefined && tab.groupId === managedGroupId) {
      try {
        if (typeof chrome.tabGroups?.move === 'function') {
          await chrome.tabGroups.move(managedGroupId, { index: targetIndex });
        }
        const refreshed = await chrome.tabs.get(tab.id).catch(() => null);
        if (refreshed && refreshed.index !== targetIndex) {
          await chrome.tabs.move(tab.id, { index: targetIndex });
        }
      } catch {
        // Ignore transient move errors (e.g. tab being dragged or closed)
      }
      return;
    }
  }

  try {
    if (tab.index !== targetIndex) {
      await chrome.tabs.move(tab.id, { index: targetIndex });
    }
  } catch {
    // Ignore transient move errors
  }
}

// --- Event Listeners ---

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(STORAGE_KEY);
  if (!existing[STORAGE_KEY]) {
    await chrome.storage.local.set({ [STORAGE_KEY]: DEFAULT_SETTINGS });
  }
  await syncAllTabs();
});

chrome.runtime.onStartup.addListener(() => {
  syncAllTabs().catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const realFaviconChanged =
    typeof changeInfo.favIconUrl === 'string' &&
    (changeInfo.favIconUrl.startsWith('http://') || changeInfo.favIconUrl.startsWith('https://'));

  if (realFaviconChanged) {
    originalTabFavicons.set(tabId, changeInfo.favIconUrl);
  }

  const relevant =
    changeInfo.audible !== undefined ||
    changeInfo.mutedInfo !== undefined ||
    changeInfo.status === 'complete' ||
    realFaviconChanged;

  if (!relevant) {
    return;
  }

  const settings = await getSettings();
  if (realFaviconChanged && changeInfo.audible === undefined && changeInfo.mutedInfo === undefined && changeInfo.status !== 'complete') {
    if (!(settings.enabled && settings.highlightFavicon && settings.faviconStyle === 'overlay' && isTabNoisy(tab, settings))) {
      return;
    }
  }

  await syncTabHighlight(tab, settings);

  if (changeInfo.audible !== undefined || changeInfo.mutedInfo !== undefined) {
    const allTabs = await chrome.tabs.query({});
    await Promise.all([
      queueBadgeUpdate(settings, allTabs),
      queueTabGroupSync(settings, allTabs),
    ]);
    if (changeInfo.audible === true && settings.enabled && settings.autoMoveNoisyLeft) {
      await autoMoveNoisyTabLeft(tabId, settings);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  originalTabFavicons.delete(tabId);
  const settings = await getSettings();
  const allTabs = await chrome.tabs.query({});
  await Promise.all([
    queueBadgeUpdate(settings, allTabs),
    queueTabGroupSync(settings, allTabs),
  ]);
});

chrome.tabs.onReplaced.addListener(async (addedTabId) => {
  try {
    const [tab, settings] = await Promise.all([chrome.tabs.get(addedTabId), getSettings()]);
    await syncTabHighlight(tab, settings);
    await queueBadgeUpdate(settings);
  } catch {
    // Tab gone
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[STORAGE_KEY]) {
    syncAllTabs().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    return false;
  }

  if (message.type === 'CONTENT_READY' && sender.tab) {
    getSettings()
      .then((settings) => syncTabHighlight(sender.tab, settings))
      .catch(() => {});
    return false;
  }

  if (message.type === 'GET_STATE') {
    buildPopupState()
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'UPDATE_SETTINGS') {
    updateSettings(message.patch || {})
      .then(async (settings) => {
        await syncAllTabs();
        const state = await buildPopupState();
        sendResponse({ ok: true, settings, state });
      })
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'FOCUS_TAB') {
    (async () => {
      const tab = await chrome.tabs.get(message.tabId);
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tab.id, { active: true });
      sendResponse({ ok: true });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'MOVE_TAB_LEFT') {
    (async () => {
      const tab = await chrome.tabs.get(message.tabId);
      const moved = await moveTabToLeftmost(tab);
      const state = await buildPopupState();
      sendResponse({ ok: true, moved, state });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'PAUSE_TAB_AUDIO') {
    (async () => {
      const tab = await chrome.tabs.get(message.tabId);
      if (!isInjectableUrl(tab.url)) {
        sendResponse({ ok: false, reason: 'restricted' });
        return;
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'MAIN',
        func: pauseAudioSourcesInFrame,
      });

      const pausedCount = (results || []).reduce(
        (sum, entry) => sum + (typeof entry?.result === 'number' ? entry.result : 0),
        0
      );

      // Give Chrome a brief moment to update tab.audible before refreshing popup state
      await new Promise((resolve) => setTimeout(resolve, 150));
      const updatedTab = await chrome.tabs.get(tab.id).catch(() => null);
      const settings = await getSettings();
      if (updatedTab) {
        await syncTabHighlight(updatedTab, settings);
      }
      const allTabs = await chrome.tabs.query({});
      await Promise.all([
        queueBadgeUpdate(settings, allTabs),
        queueTabGroupSync(settings, allTabs),
      ]);
      const state = await buildPopupState();
      sendResponse({ ok: true, pausedCount, state });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'TOGGLE_MUTE_TAB') {
    (async () => {
      const tab = await chrome.tabs.get(message.tabId);
      const nextMuted = !Boolean(tab.mutedInfo?.muted);
      await chrome.tabs.update(tab.id, { muted: nextMuted });
      const settings = await getSettings();
      const updatedTab = await chrome.tabs.get(tab.id);
      await syncTabHighlight(updatedTab, settings);
      const allTabs = await chrome.tabs.query({});
      await Promise.all([
        queueBadgeUpdate(settings, allTabs),
        queueTabGroupSync(settings, allTabs),
      ]);
      const state = await buildPopupState();
      sendResponse({ ok: true, state });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'MUTE_ALL') {
    (async () => {
      const settings = await getSettings();
      const tabs = await chrome.tabs.query({});
      const noisy = tabs.filter((t) => isTabNoisy(t, settings) && t.id != null);
      await Promise.all(noisy.map((t) => chrome.tabs.update(t.id, { muted: true }).catch(() => {})));
      await syncAllTabs();
      const state = await buildPopupState();
      sendResponse({ ok: true, state });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'UNMUTE_ALL') {
    (async () => {
      const tabs = await chrome.tabs.query({});
      const muted = tabs.filter((t) => Boolean(t.mutedInfo?.muted) && t.id != null);
      await Promise.all(
        muted.map((t) => chrome.tabs.update(t.id, { muted: false }).catch(() => {}))
      );
      await syncAllTabs();
      const state = await buildPopupState();
      sendResponse({ ok: true, state });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  return false;
});
