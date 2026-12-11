import { ACCENT_PRESETS, DEFAULT_SETTINGS, PREFIX_PRESETS } from '../shared/constants.js';

const GROUP_COLOR_SWATCHES = [
  { id: 'red', label: 'Rot', hex: '#f28b82' },
  { id: 'orange', label: 'Orange', hex: '#fcad70' },
  { id: 'yellow', label: 'Gelb', hex: '#fdd663' },
  { id: 'green', label: 'Grün', hex: '#81c995' },
  { id: 'cyan', label: 'Cyan', hex: '#78d9ec' },
  { id: 'blue', label: 'Blau', hex: '#8ab4f8' },
  { id: 'purple', label: 'Lila', hex: '#c58af9' },
  { id: 'pink', label: 'Pink', hex: '#ff8bcb' },
];

/** @type {{ settings: typeof DEFAULT_SETTINGS, noisyTabs: any[], mutedTabs: any[], currentWindowId: number | null }} */
let appState = {
  settings: { ...DEFAULT_SETTINGS },
  noisyTabs: [],
  mutedTabs: [],
  currentWindowId: null,
};

let prefixDebounceTimer = null;
let groupTitleDebounceTimer = null;
let toastTimer = null;
let settingsRequestSeq = 0;

const ICONS = {
  moveLeft:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v10"/><path d="M13 8H6"/><path d="M9.5 4.5L6 8l3.5 3.5"/></svg>',
  pause:
    '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3" width="3.2" height="10" rx="1"/><rect x="9.3" y="3" width="3.2" height="10" rx="1"/></svg>',
  volumeOn:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6h2.6L8.5 3.2v9.6L5.1 10H2.5z" fill="currentColor" stroke="none"/><path d="M10.7 5.5a3.5 3.5 0 0 1 0 5"/><path d="M12.7 3.6a6.1 6.1 0 0 1 0 8.8"/></svg>',
  volumeOff:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6h2.6L8.5 3.2v9.6L5.1 10H2.5z" fill="currentColor" stroke="none"/><path d="M11 6l3 4"/><path d="M14 6l-3 4"/></svg>',
  focus:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 11L11 5"/><path d="M6.5 5H11v4.5"/></svg>',
};

// --- DOM refs ---
const el = {
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  masterToggle: document.getElementById('masterToggle'),
  navTabsBtn: document.getElementById('navTabsBtn'),
  navSettingsBtn: document.getElementById('navSettingsBtn'),
  navCountBadge: document.getElementById('navCountBadge'),
  viewTabs: document.getElementById('viewTabs'),
  viewSettings: document.getElementById('viewSettings'),
  pausedBanner: document.getElementById('pausedBanner'),
  resumeBtn: document.getElementById('resumeBtn'),
  quickActions: document.getElementById('quickActions'),
  muteAllBtn: document.getElementById('muteAllBtn'),
  unmuteAllBtn: document.getElementById('unmuteAllBtn'),
  noisySection: document.getElementById('noisySection'),
  noisyList: document.getElementById('noisyList'),
  mutedSection: document.getElementById('mutedSection'),
  mutedList: document.getElementById('mutedList'),
  emptyState: document.getElementById('emptyState'),
  actionToast: document.getElementById('actionToast'),

  // Preview
  previewGroupPill: document.getElementById('previewGroupPill'),
  previewTab: document.getElementById('previewTab'),
  previewFavicon: document.getElementById('previewFavicon'),
  previewTitle: document.getElementById('previewTitle'),

  // Settings controls
  highlightFaviconToggle: document.getElementById('highlightFaviconToggle'),
  faviconSubOptions: document.getElementById('faviconSubOptions'),
  styleSpeakerBtn: document.getElementById('styleSpeakerBtn'),
  styleOverlayBtn: document.getElementById('styleOverlayBtn'),
  pulseFaviconToggle: document.getElementById('pulseFaviconToggle'),
  accentSwatches: document.getElementById('accentSwatches'),

  highlightTitleToggle: document.getElementById('highlightTitleToggle'),
  titleSubOptions: document.getElementById('titleSubOptions'),
  prefixPresets: document.getElementById('prefixPresets'),
  titlePrefixInput: document.getElementById('titlePrefixInput'),

  groupNoisyTabsToggle: document.getElementById('groupNoisyTabsToggle'),
  groupSubOptions: document.getElementById('groupSubOptions'),
  tabGroupTitleInput: document.getElementById('tabGroupTitleInput'),
  groupColorSwatches: document.getElementById('groupColorSwatches'),

  autoMoveNoisyLeftToggle: document.getElementById('autoMoveNoisyLeftToggle'),
  ignoreMutedToggle: document.getElementById('ignoreMutedToggle'),
  showBadgeCountToggle: document.getElementById('showBadgeCountToggle'),
  shortcutsList: document.getElementById('shortcutsList'),
  openShortcutsBtn: document.getElementById('openShortcutsBtn'),
};

const COMMAND_FALLBACK_LABELS = {
  _execute_action: 'Popup-Fenster öffnen',
  'jump-to-noisy-tab': 'Zum nächsten spielenden Tab wechseln',
  'pause-all-noisy-tabs': 'Alle spielenden Audioquellen pausieren',
  'toggle-mute-all-noisy': 'Alle spielenden Tabs stumm- oder lautschalten',
  'move-noisy-tabs-left': 'Spielende Tabs ganz nach links verschieben',
  'toggle-highlighting': 'Hervorhebung aktivieren / pausieren',
};

// --- Helpers ---

async function sendRuntimeMessage(message) {
  return chrome.runtime.sendMessage(message);
}

function showToast(text) {
  if (!el.actionToast) return;
  clearTimeout(toastTimer);
  el.actionToast.textContent = text;
  el.actionToast.classList.remove('hidden');
  toastTimer = setTimeout(() => {
    el.actionToast.classList.add('hidden');
  }, 2000);
}

function getDisplayHost(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'chrome:' || parsed.protocol === 'chrome-extension:') {
      return parsed.protocol + '//' + parsed.hostname;
    }
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function stripActivePrefix(title, settings) {
  if (!title) return 'Unbenannter Tab';
  if (settings.highlightTitle && settings.titlePrefix && title.startsWith(settings.titlePrefix)) {
    return title.slice(settings.titlePrefix.length).trim() || title;
  }
  return title;
}

function applyAccentCssVariable(hex) {
  document.documentElement.style.setProperty('--accent', hex);
  const clean = hex.replace('#', '');
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    document.documentElement.style.setProperty('--accent-soft', `rgba(${r}, ${g}, ${b}, 0.16)`);
  }
}

// --- Rendering ---

function renderHeader() {
  const { settings, noisyTabs } = appState;
  const count = noisyTabs.length;

  applyAccentCssVariable(settings.accentColor);
  el.masterToggle.checked = settings.enabled;

  el.statusDot.classList.remove('active', 'paused');
  if (!settings.enabled) {
    el.statusDot.classList.add('paused');
    el.statusText.textContent = 'Pausiert';
  } else if (count === 0) {
    el.statusText.textContent = 'Kein Audio aktiv';
  } else if (count === 1) {
    el.statusDot.classList.add('active');
    el.statusText.textContent = '1 Tab spielt gerade Audio';
  } else {
    el.statusDot.classList.add('active');
    el.statusText.textContent = `${count} Tabs spielen gerade Audio`;
  }

  if (count > 0) {
    el.navCountBadge.textContent = String(count);
    el.navCountBadge.classList.remove('hidden');
  } else {
    el.navCountBadge.classList.add('hidden');
  }

  el.pausedBanner.classList.toggle('hidden', settings.enabled);
}

function createTabItemElement(tab, isNoisy) {
  const li = document.createElement('li');
  li.className = `tab-item${isNoisy ? ' noisy' : ''}`;

  const main = document.createElement('div');
  main.className = 'tab-main';
  main.title = 'Zu diesem Tab wechseln';
  main.addEventListener('click', () => {
    sendRuntimeMessage({ type: 'FOCUS_TAB', tabId: tab.id }).then(() => window.close());
  });

  const iconWrap = document.createElement('div');
  iconWrap.className = 'tab-icon-wrap';

  if (tab.favIconUrl) {
    const img = document.createElement('img');
    img.className = 'tab-favicon';
    img.src = tab.favIconUrl;
    img.alt = '';
    img.addEventListener('error', () => {
      img.remove();
      const fb = document.createElement('span');
      fb.className = 'tab-favicon-fallback';
      fb.textContent = isNoisy ? '🔊' : '🔇';
      iconWrap.prepend(fb);
    });
    iconWrap.appendChild(img);
  } else {
    const fb = document.createElement('span');
    fb.className = 'tab-favicon-fallback';
    fb.textContent = isNoisy ? '🔊' : '🔇';
    iconWrap.appendChild(fb);
  }

  if (isNoisy) {
    const eq = document.createElement('div');
    eq.className = 'eq-bars';
    eq.setAttribute('aria-hidden', 'true');
    eq.innerHTML = '<span></span><span></span><span></span>';
    iconWrap.appendChild(eq);
  }

  const meta = document.createElement('div');
  meta.className = 'tab-meta';

  const titleEl = document.createElement('div');
  titleEl.className = 'tab-title';
  titleEl.textContent = stripActivePrefix(tab.title, appState.settings);

  const sub = document.createElement('div');
  sub.className = 'tab-sub';

  const host = document.createElement('span');
  host.className = 'tab-host';
  host.textContent = getDisplayHost(tab.url);
  sub.appendChild(host);

  if (appState.currentWindowId !== null && tab.windowId !== appState.currentWindowId) {
    const winTag = document.createElement('span');
    winTag.className = 'tag';
    winTag.textContent = 'Anderes Fenster';
    sub.appendChild(winTag);
  }

  if (!tab.injectable) {
    const sysTag = document.createElement('span');
    sysTag.className = 'tag';
    sysTag.textContent = 'Systemseite';
    sub.appendChild(sysTag);
  }

  meta.appendChild(titleEl);
  meta.appendChild(sub);

  main.appendChild(iconWrap);
  main.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'tab-actions';

  if (isNoisy) {
    const moveLeftBtn = document.createElement('button');
    moveLeftBtn.type = 'button';
    moveLeftBtn.className = 'icon-btn move-left-btn';
    moveLeftBtn.disabled = Boolean(tab.isLeftmost);
    moveLeftBtn.title = tab.isLeftmost
      ? 'Tab ist bereits ganz links'
      : 'Tab ganz nach links verschieben';
    moveLeftBtn.setAttribute('aria-label', moveLeftBtn.title);
    moveLeftBtn.innerHTML = ICONS.moveLeft;
    moveLeftBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      moveLeftBtn.disabled = true;
      const res = await sendRuntimeMessage({ type: 'MOVE_TAB_LEFT', tabId: tab.id });
      if (res?.ok && res.state) {
        appState = res.state;
        renderAll();
        showToast('Tab ganz nach links verschoben');
      } else {
        moveLeftBtn.disabled = false;
      }
    });

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'icon-btn pause-btn';
    pauseBtn.disabled = !tab.injectable;
    pauseBtn.title = tab.injectable
      ? 'Audioquelle pausieren'
      : 'Pausieren auf Systemseiten nicht möglich';
    pauseBtn.setAttribute('aria-label', pauseBtn.title);
    pauseBtn.innerHTML = ICONS.pause;
    pauseBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      pauseBtn.disabled = true;
      const res = await sendRuntimeMessage({ type: 'PAUSE_TAB_AUDIO', tabId: tab.id });
      if (res?.ok && res.state) {
        appState = res.state;
        renderAll();
        if (res.pausedCount > 0) {
          showToast('Audioquelle pausiert');
        } else {
          showToast('Keine pausierbare Audioquelle gefunden – nutze Stummschalten');
        }
      } else {
        pauseBtn.disabled = !tab.injectable;
        showToast('Audioquelle konnte nicht pausiert werden');
      }
    });

    actions.appendChild(moveLeftBtn);
    actions.appendChild(pauseBtn);
  }

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = `icon-btn${tab.muted ? ' mute-active' : ''}`;
  muteBtn.title = tab.muted ? 'Ton wieder einschalten' : 'Tab stummschalten';
  muteBtn.setAttribute('aria-label', muteBtn.title);
  muteBtn.innerHTML = tab.muted ? ICONS.volumeOff : ICONS.volumeOn;
  muteBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const res = await sendRuntimeMessage({ type: 'TOGGLE_MUTE_TAB', tabId: tab.id });
    if (res?.ok && res.state) {
      appState = res.state;
      renderAll();
    }
  });

  const focusBtn = document.createElement('button');
  focusBtn.type = 'button';
  focusBtn.className = 'icon-btn';
  focusBtn.title = 'Zu diesem Tab wechseln';
  focusBtn.setAttribute('aria-label', focusBtn.title);
  focusBtn.innerHTML = ICONS.focus;
  focusBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    sendRuntimeMessage({ type: 'FOCUS_TAB', tabId: tab.id }).then(() => window.close());
  });

  actions.appendChild(muteBtn);
  actions.appendChild(focusBtn);

  li.appendChild(main);
  li.appendChild(actions);
  return li;
}

function renderTabsView() {
  const { noisyTabs, mutedTabs } = appState;

  const hasNoisy = noisyTabs.length > 0;
  const hasMuted = mutedTabs.length > 0;

  el.quickActions.classList.toggle('hidden', !hasNoisy && !hasMuted);
  el.muteAllBtn.classList.toggle('hidden', !hasNoisy);
  el.unmuteAllBtn.classList.toggle('hidden', !hasMuted);

  el.noisySection.classList.toggle('hidden', !hasNoisy);
  el.noisyList.innerHTML = '';
  for (const tab of noisyTabs) {
    el.noisyList.appendChild(createTabItemElement(tab, true));
  }

  el.mutedSection.classList.toggle('hidden', !hasMuted);
  el.mutedList.innerHTML = '';
  for (const tab of mutedTabs) {
    el.mutedList.appendChild(createTabItemElement(tab, false));
  }

  el.emptyState.classList.toggle('hidden', hasNoisy || hasMuted);
}

function renderPreview() {
  const s = appState.settings;
  const sampleTitle = 'Lo-Fi Beats – YouTube';

  // Group pill
  if (s.groupNoisyTabs) {
    const groupSwatch =
      GROUP_COLOR_SWATCHES.find((g) => g.id === s.tabGroupColor) || GROUP_COLOR_SWATCHES[0];
    el.previewGroupPill.textContent = s.tabGroupTitle || '🔊 Audio';
    el.previewGroupPill.style.background = groupSwatch.hex;
    el.previewGroupPill.classList.remove('hidden');
    el.previewTab.style.borderTop = `2px solid ${groupSwatch.hex}`;
  } else {
    el.previewGroupPill.classList.add('hidden');
    el.previewTab.style.borderTop = '';
  }

  // Favicon preview
  el.previewFavicon.classList.toggle('pulsing', s.highlightFavicon && s.pulseFavicon);
  if (!s.highlightFavicon) {
    el.previewFavicon.style.background = '#dc2626';
    el.previewFavicon.style.border = 'none';
    el.previewFavicon.textContent = '▶';
    el.previewFavicon.style.color = '#ffffff';
  } else if (s.faviconStyle === 'overlay') {
    el.previewFavicon.style.background = '#1e293b';
    el.previewFavicon.style.border = `2px solid ${s.accentColor}`;
    el.previewFavicon.textContent = '▶';
    el.previewFavicon.style.color = '#ffffff';
  } else {
    el.previewFavicon.style.background = s.accentColor;
    el.previewFavicon.style.border = 'none';
    el.previewFavicon.textContent = '🔊';
    el.previewFavicon.style.color = '#ffffff';
  }

  // Title preview
  el.previewTitle.textContent = s.highlightTitle ? `${s.titlePrefix}${sampleTitle}` : sampleTitle;
}

function renderSettingsView() {
  const s = appState.settings;

  el.highlightFaviconToggle.checked = s.highlightFavicon;
  el.faviconSubOptions.classList.toggle('disabled', !s.highlightFavicon);
  el.styleSpeakerBtn.classList.toggle('active', s.faviconStyle === 'speaker');
  el.styleOverlayBtn.classList.toggle('active', s.faviconStyle === 'overlay');
  el.pulseFaviconToggle.checked = s.pulseFavicon;

  // Accent swatches
  el.accentSwatches.querySelectorAll('.swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.hex === s.accentColor);
  });

  // Title prefix
  el.highlightTitleToggle.checked = s.highlightTitle;
  el.titleSubOptions.classList.toggle('disabled', !s.highlightTitle);
  if (document.activeElement !== el.titlePrefixInput) {
    el.titlePrefixInput.value = s.titlePrefix;
  }
  el.prefixPresets.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.prefix === s.titlePrefix);
  });

  // Tab group
  el.groupNoisyTabsToggle.checked = s.groupNoisyTabs;
  el.groupSubOptions.classList.toggle('disabled', !s.groupNoisyTabs);
  if (document.activeElement !== el.tabGroupTitleInput) {
    el.tabGroupTitleInput.value = s.tabGroupTitle;
  }
  el.groupColorSwatches.querySelectorAll('.swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.groupColor === s.tabGroupColor);
  });

  // Other
  el.autoMoveNoisyLeftToggle.checked = s.autoMoveNoisyLeft;
  el.ignoreMutedToggle.checked = s.ignoreMuted;
  el.showBadgeCountToggle.checked = s.showBadgeCount;

  renderPreview();
}

function renderAll() {
  renderHeader();
  renderTabsView();
  renderSettingsView();
}

// --- Settings persistence ---

async function patchSettings(patch) {
  const reqSeq = ++settingsRequestSeq;
  // Optimistic local UI update for crisp responsiveness
  appState.settings = { ...appState.settings, ...patch };
  renderAll();
  const res = await sendRuntimeMessage({ type: 'UPDATE_SETTINGS', patch });
  if (reqSeq === settingsRequestSeq && res?.ok && res.state) {
    appState = res.state;
    renderAll();
  }
}

// --- Static UI builders & listeners ---

function initControls() {
  // Navigation
  const switchView = (viewName) => {
    const showTabs = viewName === 'tabs';
    el.navTabsBtn.classList.toggle('active', showTabs);
    el.navTabsBtn.setAttribute('aria-selected', String(showTabs));
    el.navSettingsBtn.classList.toggle('active', !showTabs);
    el.navSettingsBtn.setAttribute('aria-selected', String(!showTabs));
    el.viewTabs.classList.toggle('hidden', !showTabs);
    el.viewSettings.classList.toggle('hidden', showTabs);
  };

  el.navTabsBtn.addEventListener('click', () => switchView('tabs'));
  el.navSettingsBtn.addEventListener('click', () => switchView('settings'));

  // Master toggle & resume
  el.masterToggle.addEventListener('change', () => {
    patchSettings({ enabled: el.masterToggle.checked });
  });
  el.resumeBtn.addEventListener('click', () => {
    patchSettings({ enabled: true });
  });

  // Mute / Unmute all
  el.muteAllBtn.addEventListener('click', async () => {
    const res = await sendRuntimeMessage({ type: 'MUTE_ALL' });
    if (res?.ok && res.state) {
      appState = res.state;
      renderAll();
    }
  });
  el.unmuteAllBtn.addEventListener('click', async () => {
    const res = await sendRuntimeMessage({ type: 'UNMUTE_ALL' });
    if (res?.ok && res.state) {
      appState = res.state;
      renderAll();
    }
  });

  // Favicon toggles & styles
  el.highlightFaviconToggle.addEventListener('change', () => {
    patchSettings({ highlightFavicon: el.highlightFaviconToggle.checked });
  });
  el.styleSpeakerBtn.addEventListener('click', () => {
    patchSettings({ faviconStyle: 'speaker' });
  });
  el.styleOverlayBtn.addEventListener('click', () => {
    patchSettings({ faviconStyle: 'overlay' });
  });
  el.pulseFaviconToggle.addEventListener('change', () => {
    patchSettings({ pulseFavicon: el.pulseFaviconToggle.checked });
  });

  // Accent color swatches
  for (const preset of ACCENT_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    btn.dataset.hex = preset.hex;
    btn.title = preset.label;
    btn.style.background = preset.hex;
    btn.addEventListener('click', () => {
      patchSettings({ accentColor: preset.hex });
    });
    el.accentSwatches.appendChild(btn);
  }

  // Title prefix presets & input
  el.highlightTitleToggle.addEventListener('change', () => {
    patchSettings({ highlightTitle: el.highlightTitleToggle.checked });
  });

  for (const prefix of PREFIX_PRESETS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.dataset.prefix = prefix;
    chip.textContent = prefix.trim();
    chip.addEventListener('click', () => {
      el.titlePrefixInput.value = prefix;
      patchSettings({ titlePrefix: prefix });
    });
    el.prefixPresets.appendChild(chip);
  }

  el.titlePrefixInput.addEventListener('input', () => {
    clearTimeout(prefixDebounceTimer);
    const val = el.titlePrefixInput.value;
    appState.settings.titlePrefix = val;
    renderPreview();
    prefixDebounceTimer = setTimeout(() => {
      patchSettings({ titlePrefix: val });
    }, 220);
  });

  // Tab Group settings
  el.groupNoisyTabsToggle.addEventListener('change', () => {
    patchSettings({ groupNoisyTabs: el.groupNoisyTabsToggle.checked });
  });

  el.tabGroupTitleInput.addEventListener('input', () => {
    clearTimeout(groupTitleDebounceTimer);
    const val = el.tabGroupTitleInput.value;
    appState.settings.tabGroupTitle = val || '🔊 Audio';
    renderPreview();
    groupTitleDebounceTimer = setTimeout(() => {
      patchSettings({ tabGroupTitle: val });
    }, 250);
  });

  for (const swatch of GROUP_COLOR_SWATCHES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    btn.dataset.groupColor = swatch.id;
    btn.title = swatch.label;
    btn.style.background = swatch.hex;
    btn.addEventListener('click', () => {
      patchSettings({ tabGroupColor: swatch.id });
    });
    el.groupColorSwatches.appendChild(btn);
  }

  // Additional toggles
  el.autoMoveNoisyLeftToggle.addEventListener('change', () => {
    patchSettings({ autoMoveNoisyLeft: el.autoMoveNoisyLeftToggle.checked });
  });
  el.ignoreMutedToggle.addEventListener('change', () => {
    patchSettings({ ignoreMuted: el.ignoreMutedToggle.checked });
  });
  el.showBadgeCountToggle.addEventListener('change', () => {
    patchSettings({ showBadgeCount: el.showBadgeCountToggle.checked });
  });

  // Keyboard shortcuts
  el.openShortcutsBtn.addEventListener('click', () => {
    sendRuntimeMessage({ type: 'OPEN_SHORTCUTS_SETTINGS' }).then(() => window.close());
  });
}

async function renderShortcuts() {
  if (!el.shortcutsList || !chrome.commands || typeof chrome.commands.getAll !== 'function') {
    return;
  }
  try {
    const commands = await chrome.commands.getAll();
    el.shortcutsList.innerHTML = '';
    for (const cmd of commands) {
      const li = document.createElement('li');
      li.className = 'shortcut-row';

      const label = document.createElement('span');
      label.className = 'shortcut-label';
      label.textContent =
        (cmd.description && cmd.description.trim()) ||
        COMMAND_FALLBACK_LABELS[cmd.name] ||
        cmd.name;

      const kbd = document.createElement('kbd');
      if (cmd.shortcut) {
        kbd.className = 'shortcut-kbd';
        kbd.textContent = cmd.shortcut;
      } else {
        kbd.className = 'shortcut-kbd empty';
        kbd.textContent = 'Nicht belegt';
      }

      li.appendChild(label);
      li.appendChild(kbd);
      el.shortcutsList.appendChild(li);
    }
  } catch {
    // Ignore if commands API is unavailable
  }
}

async function refreshState() {
  try {
    const res = await sendRuntimeMessage({ type: 'GET_STATE' });
    if (res?.ok && res.state) {
      appState = res.state;
      renderAll();
    }
  } catch {
    el.statusText.textContent = 'Verbindungsfehler';
  }
}

// Keep popup live if audio state changes while popup is open
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.audible !== undefined || changeInfo.mutedInfo !== undefined) {
    refreshState();
  }
});
chrome.tabs.onRemoved.addListener(() => {
  refreshState();
});
chrome.tabs.onMoved.addListener(() => {
  refreshState();
});

initControls();
refreshState();
renderShortcuts();
