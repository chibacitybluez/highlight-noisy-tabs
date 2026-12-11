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
const SHORTCUT_MUTED_TABS_KEY = 'noisyTabsShortcutMutedIds';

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

/** @type {Promise<any>} */
let settingsWriteChain = Promise.resolve();

let pendingInternalSettingsWrites = 0;

/**
 * Sleeps for `ms` milliseconds.
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries Chrome tab/tabGroup mutations when Chrome temporarily locks the tab strip
 * (e.g. "Tabs cannot be edited right now (user may be dragging a tab).").
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function retryOnTabEditLock(fn) {
  const delays = [100, 200, 350, 550, 800];
  let lastError;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const msg = String(error?.message || error || '');
      const isEditLock = /cannot be edited right now|dragging/i.test(msg);
      if (!isEditLock || attempt === delays.length) {
        throw error;
      }
      await sleep(delays[attempt]);
    }
  }
  throw lastError;
}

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
 * Persists partial settings update serially to prevent read-modify-write races.
 * @param {Partial<typeof DEFAULT_SETTINGS>} patch
 */
function updateSettings(patch) {
  const task = settingsWriteChain.then(async () => {
    const current = await getSettings();
    const next = normalizeSettings({ ...current, ...patch });
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      pendingInternalSettingsWrites++;
      try {
        await chrome.storage.local.set({ [STORAGE_KEY]: next });
      } catch (error) {
        pendingInternalSettingsWrites = Math.max(0, pendingInternalSettingsWrites - 1);
        throw error;
      }
    }
    return next;
  });
  settingsWriteChain = task.catch(() => {});
  return task;
}

/**
 * Loads persisted state for managed Chrome tab groups from chrome.storage.local
 * (survives service worker restarts and extension reloads; stale IDs are pruned live).
 */
async function getGroupState() {
  try {
    const result = await chrome.storage.local.get(SESSION_GROUP_STATE_KEY);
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
    // Fallback if local storage is unavailable
  }
  return { managedGroups: {}, movedTabs: {} };
}

/**
 * Saves managed tab group state.
 * @param {{ managedGroups: Record<string, number>, movedTabs: Record<string, { previousGroupId: number, windowId: number }> }} state
 */
async function saveGroupState(state) {
  try {
    await chrome.storage.local.set({ [SESSION_GROUP_STATE_KEY]: state });
  } catch {
    // Ignore storage errors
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
 * Infers an image MIME type when a server responds with a generic content-type like
 * application/octet-stream for /favicon.ico or PNG/SVG favicons.
 * @param {string} headerType
 * @param {string} url
 * @param {Uint8Array} bytes
 */
function inferImageMimeType(headerType, url, bytes) {
  if (headerType.startsWith('image/')) {
    return headerType;
  }
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return 'image/png';
    }
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
      return 'image/x-icon';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return 'image/gif';
    }
  }
  const lower = url.toLowerCase().split('?')[0];
  if (lower.endsWith('.ico')) return 'image/x-icon';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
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
    const headerType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_FAVICON_BYTES) {
      return null;
    }
    const mimeType = inferImageMimeType(headerType, url, new Uint8Array(buffer));
    if (!mimeType) {
      return null;
    }
    const dataUrl = `data:${mimeType};base64,${arrayBufferToBase64(buffer)}`;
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

function isRealWebsiteFaviconUrl(url) {
  return (
    typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'))
  );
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
    const sourceFaviconUrl = isRealWebsiteFaviconUrl(tab.favIconUrl)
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
 * Serializes Chrome Tab Group updates so concurrent events never race or use stale tab snapshots.
 */
function queueTabGroupSync() {
  groupSyncChain = groupSyncChain
    .then(() => syncTabGroupsNow())
    .catch((error) => {
      console.warn('[Highlight Noisy Tabs] Tab group sync failed:', error);
    });
  return groupSyncChain;
}

/**
 * Optionally groups noisy tabs into a colored Chrome Tab Group and restores them when quiet.
 * Always reads fresh settings and live tab/group state inside the serialized queue.
 */
async function syncTabGroupsNow() {
  if (!chrome.tabGroups || !chrome.tabs.group || !chrome.tabs.ungroup) {
    return;
  }

  const [settings, tabs, existingGroups, state] = await Promise.all([
    getSettings(),
    chrome.tabs.query({}),
    chrome.tabGroups.query({}).catch(() => []),
    getGroupState(),
  ]);

  const tabById = new Map(tabs.filter((t) => t.id != null).map((t) => [t.id, t]));
  const existingGroupById = new Map(existingGroups.map((g) => [g.id, g]));
  let stateChanged = false;

  // Prune managed groups that no longer exist in Chrome
  for (const [winKey, groupId] of Object.entries(state.managedGroups)) {
    const existing = existingGroupById.get(groupId);
    if (!existing || String(existing.windowId) !== winKey) {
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
        const prevGroup =
          info.previousGroupId !== undefined &&
          info.previousGroupId !== TAB_GROUP_ID_NONE &&
          info.previousGroupId !== managedGroupId
            ? existingGroupById.get(info.previousGroupId)
            : null;
        if (prevGroup && prevGroup.windowId === tab.windowId) {
          await retryOnTabEditLock(() =>
            chrome.tabs.group({ tabIds: [tabId], groupId: info.previousGroupId })
          );
        } else {
          await retryOnTabEditLock(() => chrome.tabs.ungroup([tabId]));
        }
      } catch (error) {
        console.warn('[Highlight Noisy Tabs] Failed to restore tab from audio group:', error);
      }
    }
    delete state.movedTabs[tabIdStr];
    stateChanged = true;
  }

  // 2. Group currently noisy unpinned tabs per window when grouping is active
  if (groupingActive) {
    /** @type {Map<number, chrome.tabs.Tab[]>} */
    const noisyByWindow = new Map();
    for (const tab of tabs) {
      if (tab.id == null || tab.pinned || !isTabNoisy(tab, settings)) {
        continue;
      }
      const list = noisyByWindow.get(tab.windowId);
      if (list) {
        list.push(tab);
      } else {
        noisyByWindow.set(tab.windowId, [tab]);
      }
    }

    /** @type {Set<number>} */
    const newlyCreatedGroupIds = new Set();

    for (const [windowId, windowNoisyTabs] of noisyByWindow.entries()) {
      const winKey = String(windowId);
      let groupId = state.managedGroups[winKey];
      if (groupId !== undefined && !existingGroupById.has(groupId)) {
        groupId = undefined;
        delete state.managedGroups[winKey];
        stateChanged = true;
      }

      const tabsToGroup = windowNoisyTabs.filter(
        (tab) => groupId === undefined || tab.groupId !== groupId
      );

      if (tabsToGroup.length > 0) {
        const tabIds = tabsToGroup.map((t) => t.id);
        const previousGroupByTabId = new Map(
          tabsToGroup.map((t) => [t.id, t.groupId ?? TAB_GROUP_ID_NONE])
        );
        try {
          if (groupId !== undefined) {
            await retryOnTabEditLock(() => chrome.tabs.group({ tabIds, groupId }));
          } else {
            let newGroupId;
            try {
              newGroupId = await retryOnTabEditLock(() =>
                chrome.tabs.group({
                  tabIds,
                  createProperties: { windowId },
                })
              );
            } catch {
              // Fallback without createProperties if window context rejects it
              newGroupId = await retryOnTabEditLock(() => chrome.tabs.group({ tabIds }));
            }
            state.managedGroups[winKey] = newGroupId;
            existingGroupById.set(newGroupId, { id: newGroupId, windowId });
            newlyCreatedGroupIds.add(newGroupId);
            groupId = newGroupId;
            stateChanged = true;
          }

          // Only record movedTabs after grouping actually succeeded
          for (const tab of tabsToGroup) {
            if (!state.movedTabs[String(tab.id)]) {
              state.movedTabs[String(tab.id)] = {
                previousGroupId: previousGroupByTabId.get(tab.id) ?? TAB_GROUP_ID_NONE,
                windowId: tab.windowId,
              };
              stateChanged = true;
            }
          }
        } catch (error) {
          console.warn('[Highlight Noisy Tabs] Failed to group noisy tabs:', error);
        }
      }
    }

    // Chromium's tab strip UI needs a brief beat after group creation so color/title paints reliably
    if (newlyCreatedGroupIds.size > 0) {
      await sleep(80);
    }

    // 3. Keep managed groups' visual title and color synced with settings
    for (const [winKey, groupId] of Object.entries(state.managedGroups)) {
      if (!existingGroupById.has(groupId)) {
        delete state.managedGroups[winKey];
        stateChanged = true;
        continue;
      }
      try {
        await retryOnTabEditLock(() =>
          chrome.tabGroups.update(groupId, {
            title: settings.tabGroupTitle,
            color: settings.tabGroupColor,
            collapsed: false,
          })
        );
      } catch (error) {
        // Only forget the group if Chrome confirms it no longer exists
        const stillExists =
          typeof chrome.tabGroups.get === 'function'
            ? await chrome.tabGroups
                .get(groupId)
                .then(() => true)
                .catch(() => false)
            : false;
        if (!stillExists) {
          delete state.managedGroups[winKey];
          stateChanged = true;
        } else {
          console.warn('[Highlight Noisy Tabs] Failed to style tab group:', error);
        }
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
    queueTabGroupSync(),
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
    const displayFavIconUrl = isRealWebsiteFaviconUrl(tab.favIconUrl)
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
 * Moves a tab (or its managed Audio tab group, keeping it grouped) to the leftmost valid index.
 * For unpinned tabs, that is right after any pinned tabs.
 * @param {chrome.tabs.Tab} tab
 * @returns {Promise<boolean>} true if the tab or group was moved
 */
async function moveTabToLeftmost(tab) {
  if (!tab?.id) {
    return false;
  }
  const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
  const targetIndex = tab.pinned ? 0 : windowTabs.filter((t) => t.pinned).length;

  // If the tab is inside our managed Audio group, move the group itself so Chrome doesn't ungroup it
  if (!tab.pinned && tab.groupId !== undefined && tab.groupId !== TAB_GROUP_ID_NONE) {
    const state = await getGroupState();
    const managedGroupId = state.managedGroups[String(tab.windowId)];
    if (
      managedGroupId !== undefined &&
      tab.groupId === managedGroupId &&
      typeof chrome.tabGroups?.move === 'function'
    ) {
      const groupTabs = windowTabs.filter((t) => t.groupId === managedGroupId);
      const minGroupIndex = groupTabs.reduce((min, t) => Math.min(min, t.index), Infinity);
      if (minGroupIndex === targetIndex) {
        return false;
      }
      await retryOnTabEditLock(() =>
        chrome.tabGroups.move(managedGroupId, { index: targetIndex })
      );
      return true;
    }
  }

  if (tab.index === targetIndex) {
    return false;
  }
  await retryOnTabEditLock(() => chrome.tabs.move(tab.id, { index: targetIndex }));
  return true;
}

/**
 * Automatically moves a tab (or its managed audio group) to the leftmost unpinned slot
 * when it begins playing audio and `autoMoveNoisyLeft` is enabled.
 * Serialized on groupSyncChain so it always runs after tab grouping finishes.
 * @param {number} tabId
 */
function queueAutoMoveNoisyTabLeft(tabId) {
  groupSyncChain = groupSyncChain
    .then(async () => {
      const settings = await getSettings();
      if (!settings.enabled || !settings.autoMoveNoisyLeft) {
        return;
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.pinned || !isTabNoisy(tab, settings)) {
        return;
      }
      await moveTabToLeftmost(tab);
    })
    .catch((error) => {
      console.warn('[Highlight Noisy Tabs] Auto-move left failed:', error);
    });
  return groupSyncChain;
}

/**
 * Handles registered Chrome keyboard shortcut commands (`manifest.json` -> `commands`).
 * @param {string} command
 */
async function handleCommand(command) {
  const settings = await getSettings();

  if (command === 'jump-to-noisy-tab') {
    const [tabs, lastWin] = await Promise.all([
      chrome.tabs.query({}),
      chrome.windows.getLastFocused().catch(() => null),
    ]);
    const currentWinId = lastWin?.id ?? null;
    const noisy = tabs
      .filter((t) => t.id != null && isTabNoisy(t, settings))
      .sort((a, b) => {
        const aCur = a.windowId === currentWinId ? 0 : 1;
        const bCur = b.windowId === currentWinId ? 0 : 1;
        if (aCur !== bCur) return aCur - bCur;
        if (a.windowId !== b.windowId) return a.windowId - b.windowId;
        return a.index - b.index;
      });
    if (noisy.length === 0) return;

    const activeTab = tabs.find((t) => t.active && t.windowId === currentWinId);
    const activeIdx = activeTab ? noisy.findIndex((t) => t.id === activeTab.id) : -1;
    const target = noisy[(activeIdx + 1) % noisy.length];

    await chrome.windows.update(target.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(target.id, { active: true }).catch(() => {});
    return;
  }

  if (command === 'pause-all-noisy-tabs') {
    const tabs = await chrome.tabs.query({});
    const targets = tabs.filter(
      (t) => t.id != null && isTabNoisy(t, settings) && isInjectableUrl(t.url)
    );
    if (targets.length === 0) return;

    await Promise.all(
      targets.map((tab) =>
        chrome.scripting
          .executeScript({
            target: { tabId: tab.id, allFrames: true },
            world: 'MAIN',
            func: pauseAudioSourcesInFrame,
          })
          .catch(() => {})
      )
    );
    await sleep(150);
    await syncAllTabs();
    return;
  }

  if (command === 'toggle-mute-all-noisy') {
    const tabs = await chrome.tabs.query({});
    const noisy = tabs.filter((t) => t.id != null && isTabNoisy(t, settings));

    if (noisy.length > 0) {
      const ids = noisy.map((t) => t.id);
      await chrome.storage.local.set({ [SHORTCUT_MUTED_TABS_KEY]: ids }).catch(() => {});
      await Promise.all(ids.map((id) => chrome.tabs.update(id, { muted: true }).catch(() => {})));
    } else {
      const stored = await chrome.storage.local.get(SHORTCUT_MUTED_TABS_KEY).catch(() => ({}));
      const savedIds = Array.isArray(stored[SHORTCUT_MUTED_TABS_KEY])
        ? new Set(stored[SHORTCUT_MUTED_TABS_KEY])
        : new Set();
      const mutedTabs = tabs.filter((t) => t.id != null && Boolean(t.mutedInfo?.muted));
      const savedStillMuted = mutedTabs.filter((t) => savedIds.has(t.id));
      const toUnmute = savedStillMuted.length > 0 ? savedStillMuted : mutedTabs;

      await Promise.all(
        toUnmute.map((t) => chrome.tabs.update(t.id, { muted: false }).catch(() => {}))
      );
      await chrome.storage.local.set({ [SHORTCUT_MUTED_TABS_KEY]: [] }).catch(() => {});
    }

    await syncAllTabs();
    return;
  }

  if (command === 'move-noisy-tabs-left') {
    groupSyncChain = groupSyncChain
      .then(async () => {
        const [liveSettings, tabs, state] = await Promise.all([
          getSettings(),
          chrome.tabs.query({}),
          getGroupState(),
        ]);

        /** @type {Map<number, chrome.tabs.Tab[]>} */
        const byWindow = new Map();
        for (const tab of tabs) {
          const list = byWindow.get(tab.windowId);
          if (list) list.push(tab);
          else byWindow.set(tab.windowId, [tab]);
        }

        for (const [windowId, winTabs] of byWindow.entries()) {
          const pinnedCount = winTabs.filter((t) => t.pinned).length;
          const noisyUnpinned = winTabs
            .filter((t) => t.id != null && !t.pinned && isTabNoisy(t, liveSettings))
            .sort((a, b) => a.index - b.index);
          if (noisyUnpinned.length === 0) continue;

          const managedGroupId = state.managedGroups[String(windowId)];
          let nextSlot = pinnedCount;

          if (
            liveSettings.groupNoisyTabs &&
            managedGroupId !== undefined &&
            typeof chrome.tabGroups?.move === 'function'
          ) {
            const groupedNoisy = noisyUnpinned.filter((t) => t.groupId === managedGroupId);
            if (groupedNoisy.length > 0) {
              const minIdx = groupedNoisy.reduce((m, t) => Math.min(m, t.index), Infinity);
              if (minIdx !== nextSlot) {
                await retryOnTabEditLock(() =>
                  chrome.tabGroups.move(managedGroupId, { index: nextSlot })
                ).catch(() => {});
              }
              nextSlot += groupedNoisy.length;
            }
          }

          const remaining = noisyUnpinned.filter(
            (t) => !(liveSettings.groupNoisyTabs && managedGroupId !== undefined && t.groupId === managedGroupId)
          );
          for (const tab of remaining) {
            if (tab.index !== nextSlot) {
              await retryOnTabEditLock(() => chrome.tabs.move(tab.id, { index: nextSlot })).catch(
                () => {}
              );
            }
            nextSlot++;
          }
        }
      })
      .catch((error) => {
        console.warn('[Highlight Noisy Tabs] Shortcut move-left failed:', error);
      });
    await groupSyncChain;
    return;
  }

  if (command === 'toggle-highlighting') {
    await updateSettings({ enabled: !settings.enabled });
    await syncAllTabs();
  }
}

// --- Event Listeners ---

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    handleCommand(command).catch((error) => {
      console.warn('[Highlight Noisy Tabs] Command failed:', command, error);
    });
  });
}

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
      queueTabGroupSync(),
    ]);
    if (changeInfo.audible === true && settings.enabled && settings.autoMoveNoisyLeft) {
      await queueAutoMoveNoisyTabLeft(tabId);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  originalTabFavicons.delete(tabId);
  const settings = await getSettings();
  const allTabs = await chrome.tabs.query({});
  await Promise.all([
    queueBadgeUpdate(settings, allTabs),
    queueTabGroupSync(),
  ]);
});

if (chrome.tabs.onAttached) {
  chrome.tabs.onAttached.addListener(() => {
    queueTabGroupSync();
  });
}

if (chrome.tabGroups?.onRemoved) {
  chrome.tabGroups.onRemoved.addListener(() => {
    queueTabGroupSync();
  });
}

chrome.tabs.onReplaced.addListener(async (addedTabId) => {
  try {
    const [tab, settings] = await Promise.all([chrome.tabs.get(addedTabId), getSettings()]);
    await syncTabHighlight(tab, settings);
    await Promise.all([queueBadgeUpdate(settings), queueTabGroupSync()]);
  } catch {
    // Tab gone
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[STORAGE_KEY]) {
    if (pendingInternalSettingsWrites > 0) {
      pendingInternalSettingsWrites--;
      return;
    }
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

  if (message.type === 'OPEN_SHORTCUTS_SETTINGS') {
    (async () => {
      const url = 'chrome://extensions/shortcuts';
      const existing = await chrome.tabs.query({ url }).catch(() => []);
      if (existing.length > 0 && existing[0].id != null) {
        await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(existing[0].id, { active: true });
      } else {
        await chrome.tabs.create({ url });
      }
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
        queueTabGroupSync(),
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
        queueTabGroupSync(),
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
