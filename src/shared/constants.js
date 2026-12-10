export const STORAGE_KEY = 'noisyTabsSettings';
export const SESSION_GROUP_STATE_KEY = 'noisyTabsGroupState';

export const ACCENT_PRESETS = [
  { id: 'red', label: 'Rot', hex: '#ef4444', groupColor: 'red' },
  { id: 'orange', label: 'Orange', hex: '#f97316', groupColor: 'orange' },
  { id: 'pink', label: 'Pink', hex: '#ec4899', groupColor: 'pink' },
  { id: 'yellow', label: 'Gelb', hex: '#eab308', groupColor: 'yellow' },
  { id: 'green', label: 'Neon-Grün', hex: '#22c55e', groupColor: 'green' },
];

export const PREFIX_PRESETS = ['🔊 ', '🔴 ', '🔴🔊 ', '🎵 '];

export const VALID_TAB_GROUP_COLORS = new Set([
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
]);

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  highlightFavicon: true,
  faviconStyle: 'speaker', // 'speaker' | 'overlay'
  pulseFavicon: true,
  accentColor: '#ef4444',
  highlightTitle: true,
  titlePrefix: '🔊 ',
  groupNoisyTabs: false,
  tabGroupColor: 'red',
  tabGroupTitle: '🔊 Audio',
  autoMoveNoisyLeft: false,
  ignoreMuted: true,
  showBadgeCount: true,
});

/**
 * Normalizes persisted or partial settings against defaults.
 * @param {Partial<typeof DEFAULT_SETTINGS> | null | undefined} raw
 */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const faviconStyle = input.faviconStyle === 'overlay' ? 'overlay' : 'speaker';
  const accentColor =
    typeof input.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(input.accentColor)
      ? input.accentColor
      : DEFAULT_SETTINGS.accentColor;

  let titlePrefix =
    typeof input.titlePrefix === 'string' ? input.titlePrefix : DEFAULT_SETTINGS.titlePrefix;
  if (titlePrefix.length > 20) {
    titlePrefix = titlePrefix.slice(0, 20);
  }

  const tabGroupColor = VALID_TAB_GROUP_COLORS.has(input.tabGroupColor)
    ? input.tabGroupColor
    : DEFAULT_SETTINGS.tabGroupColor;

  let tabGroupTitle =
    typeof input.tabGroupTitle === 'string'
      ? input.tabGroupTitle.trim()
      : DEFAULT_SETTINGS.tabGroupTitle;
  if (!tabGroupTitle) {
    tabGroupTitle = DEFAULT_SETTINGS.tabGroupTitle;
  } else if (tabGroupTitle.length > 24) {
    tabGroupTitle = tabGroupTitle.slice(0, 24);
  }

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_SETTINGS.enabled,
    highlightFavicon:
      typeof input.highlightFavicon === 'boolean'
        ? input.highlightFavicon
        : DEFAULT_SETTINGS.highlightFavicon,
    faviconStyle,
    pulseFavicon:
      typeof input.pulseFavicon === 'boolean'
        ? input.pulseFavicon
        : DEFAULT_SETTINGS.pulseFavicon,
    accentColor,
    highlightTitle:
      typeof input.highlightTitle === 'boolean'
        ? input.highlightTitle
        : DEFAULT_SETTINGS.highlightTitle,
    titlePrefix,
    groupNoisyTabs:
      typeof input.groupNoisyTabs === 'boolean'
        ? input.groupNoisyTabs
        : DEFAULT_SETTINGS.groupNoisyTabs,
    tabGroupColor,
    tabGroupTitle,
    autoMoveNoisyLeft:
      typeof input.autoMoveNoisyLeft === 'boolean'
        ? input.autoMoveNoisyLeft
        : DEFAULT_SETTINGS.autoMoveNoisyLeft,
    ignoreMuted:
      typeof input.ignoreMuted === 'boolean'
        ? input.ignoreMuted
        : DEFAULT_SETTINGS.ignoreMuted,
    showBadgeCount:
      typeof input.showBadgeCount === 'boolean'
        ? input.showBadgeCount
        : DEFAULT_SETTINGS.showBadgeCount,
  };
}

/**
 * Determines whether a Chrome tab currently counts as actively noisy.
 * @param {chrome.tabs.Tab} tab
 * @param {ReturnType<typeof normalizeSettings>} settings
 */
export function isTabNoisy(tab, settings) {
  if (!tab || !tab.audible) {
    return false;
  }
  if (settings.ignoreMuted && tab.mutedInfo?.muted) {
    return false;
  }
  return true;
}

/**
 * Returns true if Chrome allows injecting content scripts into this URL.
 * @param {string | undefined} url
 */
export function isInjectableUrl(url) {
  if (typeof url !== 'string' || !url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
