(() => {
  if (window.__highlightNoisyTabsInitialized) {
    return;
  }
  window.__highlightNoisyTabsInitialized = true;

  const ICON_ATTR = 'data-noisy-tab-icon';
  const RESTORE_ATTR = 'data-noisy-tab-restore';
  const PULSE_INTERVAL_MS = 900;
  const CANVAS_SIZE = 64;
  const TINY_PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

  const ACCENT_HEX_TO_BADGE_NAME = {
    '#ef4444': 'red',
    '#f97316': 'orange',
    '#ec4899': 'pink',
    '#eab308': 'yellow',
    '#22c55e': 'green',
  };

  let isActive = false;
  let currentPrefix = '';
  let isMutatingTitle = false;
  let titleObserver = null;
  let headTitleObserver = null;

  let faviconActive = false;
  let savedIconLinks = [];
  let hadOriginalIconLinks = false;
  let injectedIconLink = null;
  let iconObserver = null;
  let pulseTimer = null;
  let pulseFrames = [];
  let pulseIndex = 0;
  let renderGeneration = 0;
  let dataUrlAllowedPromise = null;

  function isExtensionContextValid() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function checkDataUrlAllowedByCsp() {
    if (dataUrlAllowedPromise) {
      return dataUrlAllowedPromise;
    }
    if (typeof Image !== 'function') {
      dataUrlAllowedPromise = Promise.resolve(true);
      return dataUrlAllowedPromise;
    }
    dataUrlAllowedPromise = new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 600);
      try {
        const img = new Image();
        img.onload = () => {
          clearTimeout(timer);
          done(true);
        };
        img.onerror = () => {
          clearTimeout(timer);
          done(false);
        };
        img.src = TINY_PNG_DATA_URL;
      } catch {
        clearTimeout(timer);
        done(false);
      }
    });
    return dataUrlAllowedPromise;
  }

  function getBundledSpeakerFrames(accentColor, wantPulse) {
    if (!chrome.runtime || typeof chrome.runtime.getURL !== 'function') {
      return null;
    }
    const name = ACCENT_HEX_TO_BADGE_NAME[String(accentColor || '').toLowerCase()] || 'red';
    try {
      const f0 = chrome.runtime.getURL(`icons/badges/speaker-${name}-0.png`);
      if (!wantPulse) return [f0];
      const f1 = chrome.runtime.getURL(`icons/badges/speaker-${name}-1.png`);
      return [f0, f1];
    } catch {
      return null;
    }
  }

  // --- Color helpers ---

  function hexToRgb(hex) {
    const clean = typeof hex === 'string' ? hex.replace('#', '') : 'ef4444';
    if (clean.length !== 6) {
      return { r: 239, g: 68, b: 68 };
    }
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }

  function shiftColor(hex, delta) {
    const { r, g, b } = hexToRgb(hex);
    const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
    return `rgb(${clamp(r + delta)}, ${clamp(g + delta)}, ${clamp(b + delta)})`;
  }

  // --- Title highlighting ---

  function ensurePrefixApplied() {
    if (!isActive || !currentPrefix || isMutatingTitle) {
      return;
    }
    if (!document.title.startsWith(currentPrefix)) {
      isMutatingTitle = true;
      try {
        document.title = currentPrefix + document.title;
      } finally {
        isMutatingTitle = false;
      }
    }
  }

  function disconnectTitleObservers() {
    if (titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
    }
    if (headTitleObserver) {
      headTitleObserver.disconnect();
      headTitleObserver = null;
    }
  }

  function attachTitleObservers() {
    disconnectTitleObservers();

    const observeTitleElement = () => {
      if (titleObserver) {
        titleObserver.disconnect();
        titleObserver = null;
      }
      const titleEl = document.querySelector('title');
      if (titleEl) {
        titleObserver = new MutationObserver(() => {
          ensurePrefixApplied();
        });
        titleObserver.observe(titleEl, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      }
    };

    observeTitleElement();

    const head = document.head || document.documentElement;
    if (head) {
      headTitleObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'TITLE') {
              observeTitleElement();
              ensurePrefixApplied();
              return;
            }
          }
        }
      });
      headTitleObserver.observe(head, { childList: true });
    }
  }

  function applyTitleHighlight(prefix) {
    const nextPrefix = typeof prefix === 'string' ? prefix : '';

    // Strip any previously applied prefix before applying the new one
    if (currentPrefix && document.title.startsWith(currentPrefix)) {
      isMutatingTitle = true;
      try {
        document.title = document.title.slice(currentPrefix.length);
      } finally {
        isMutatingTitle = false;
      }
    }

    if (!nextPrefix) {
      currentPrefix = '';
      disconnectTitleObservers();
      return;
    }

    currentPrefix = nextPrefix;
    ensurePrefixApplied();
    attachTitleObservers();
  }

  function restoreTitle() {
    disconnectTitleObservers();
    if (currentPrefix && document.title.startsWith(currentPrefix)) {
      isMutatingTitle = true;
      try {
        document.title = document.title.slice(currentPrefix.length);
      } finally {
        isMutatingTitle = false;
      }
    }
    currentPrefix = '';
  }

  // --- Favicon Canvas rendering ---

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function renderSpeakerFrame(accentColor, isPulseFrame) {
    const canvas = document.createElement('canvas');
    canvas.width = CANVAS_SIZE;
    canvas.height = CANVAS_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const s = CANVAS_SIZE;
    ctx.clearRect(0, 0, s, s);

    // Outer glow ring on pulse frame
    if (isPulseFrame) {
      drawRoundedRectPath(ctx, 1, 1, s - 2, s - 2, 16);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }

    const inset = isPulseFrame ? 5 : 2;
    const size = s - inset * 2;
    const grad = ctx.createLinearGradient(0, 0, s, s);
    grad.addColorStop(0, shiftColor(accentColor, isPulseFrame ? 35 : 18));
    grad.addColorStop(1, shiftColor(accentColor, isPulseFrame ? -5 : -24));

    drawRoundedRectPath(ctx, inset, inset, size, size, isPulseFrame ? 12 : 15);
    ctx.fillStyle = grad;
    ctx.fill();

    // Subtle crisp inner border
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.stroke();

    // Crisp white speaker body
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(13, 25);
    ctx.lineTo(23, 25);
    ctx.lineTo(35, 14);
    ctx.lineTo(35, 50);
    ctx.lineTo(23, 39);
    ctx.lineTo(13, 39);
    ctx.closePath();
    ctx.fill();

    // Sound waves
    ctx.strokeStyle = '#ffffff';
    ctx.lineCap = 'round';
    ctx.lineWidth = 4.4;

    ctx.beginPath();
    ctx.arc(36, 32, 9.5, -Math.PI * 0.34, Math.PI * 0.34);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(36, 32, 17, -Math.PI * 0.37, Math.PI * 0.37);
    ctx.stroke();

    if (isPulseFrame) {
      ctx.lineWidth = 3.8;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.beginPath();
      ctx.arc(36, 32, 23.5, -Math.PI * 0.35, Math.PI * 0.35);
      ctx.stroke();
    }

    return canvas.toDataURL('image/png');
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Image load failed'));
      img.src = src;
    });
  }

  function renderOverlayFrame(baseImage, accentColor, isPulseFrame) {
    const canvas = document.createElement('canvas');
    canvas.width = CANVAS_SIZE;
    canvas.height = CANVAS_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const s = CANVAS_SIZE;
    ctx.clearRect(0, 0, s, s);

    // Subtle dark backing so light favicons remain legible inside the colored frame
    drawRoundedRectPath(ctx, 4, 4, s - 8, s - 8, 12);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fill();

    // Draw original favicon clipped cleanly inside border
    ctx.save();
    drawRoundedRectPath(ctx, 9, 9, s - 18, s - 18, 8);
    ctx.clip();
    ctx.drawImage(baseImage, 9, 9, s - 18, s - 18);
    ctx.restore();

    // High-contrast colored highlight frame
    const borderWidth = isPulseFrame ? 8 : 6;
    drawRoundedRectPath(
      ctx,
      borderWidth / 2,
      borderWidth / 2,
      s - borderWidth,
      s - borderWidth,
      14
    );
    ctx.lineWidth = borderWidth;
    ctx.strokeStyle = isPulseFrame ? shiftColor(accentColor, 30) : accentColor;
    ctx.stroke();

    if (isPulseFrame) {
      drawRoundedRectPath(ctx, 1.5, 1.5, s - 3, s - 3, 15);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    // Vibrant corner audio dot badge
    const dotRadius = isPulseFrame ? 15 : 13;
    const cx = s - dotRadius - 2;
    const cy = s - dotRadius - 2;

    ctx.beginPath();
    ctx.arc(cx, cy, dotRadius + 2, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(cx, cy, dotRadius - 1, 0, Math.PI * 2);
    ctx.fillStyle = accentColor;
    ctx.fill();

    // Crisp mini white speaker triangle inside badge
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(cx - 6, cy - 3);
    ctx.lineTo(cx - 2, cy - 3);
    ctx.lineTo(cx + 3, cy - 7);
    ctx.lineTo(cx + 3, cy + 7);
    ctx.lineTo(cx - 2, cy + 3);
    ctx.lineTo(cx - 6, cy + 3);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx + 3.5, cy, 4.5, -Math.PI * 0.35, Math.PI * 0.35);
    ctx.stroke();

    return canvas.toDataURL('image/png');
  }

  async function buildFaviconFrames(settings, faviconDataUrl) {
    const accent = settings.accentColor || '#ef4444';
    const wantPulse = Boolean(settings.pulseFavicon);

    if (settings.faviconStyle === 'overlay' && faviconDataUrl) {
      const dataUrlAllowed = await checkDataUrlAllowedByCsp();
      if (dataUrlAllowed) {
        try {
          const img = await loadImage(faviconDataUrl);
          const f0 = renderOverlayFrame(img, accent, false);
          if (f0) {
            if (!wantPulse) return [f0];
            const f1 = renderOverlayFrame(img, accent, true);
            return f1 ? [f0, f1] : [f0];
          }
        } catch {
          // Fall back to CSP-safe bundled speaker badge
        }
      }
    }

    // Prefer bundled web-accessible extension PNGs — immune to page img-src CSP restrictions
    const bundled = getBundledSpeakerFrames(accent, wantPulse);
    if (bundled && bundled.length > 0) {
      return bundled;
    }

    const f0 = renderSpeakerFrame(accent, false);
    if (!f0) return [];
    if (!wantPulse) return [f0];
    const f1 = renderSpeakerFrame(accent, true);
    return f1 ? [f0, f1] : [f0];
  }

  // --- Favicon DOM management ---

  function isOriginalFaviconLink(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE || node.tagName !== 'LINK') {
      return false;
    }
    if (node.hasAttribute(ICON_ATTR) || node.hasAttribute(RESTORE_ATTR)) {
      return false;
    }
    const relTokens = (node.getAttribute('rel') || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    return relTokens.includes('icon');
  }

  function stopPulseTimer() {
    if (pulseTimer !== null) {
      clearInterval(pulseTimer);
      pulseTimer = null;
    }
  }

  function disconnectIconObserver() {
    if (iconObserver) {
      iconObserver.disconnect();
      iconObserver = null;
    }
  }

  function removeRestoreLinks() {
    document.querySelectorAll(`link[${RESTORE_ATTR}]`).forEach((el) => el.remove());
  }

  function removeStaleInjectedLinks() {
    document.querySelectorAll(`link[${ICON_ATTR}]`).forEach((el) => {
      if (el !== injectedIconLink) {
        el.remove();
      }
    });
  }

  function detachExistingFavicons() {
    removeRestoreLinks();
    removeStaleInjectedLinks();
    const links = Array.from(document.querySelectorAll('link[rel]')).filter(isOriginalFaviconLink);
    if (links.length > 0) {
      hadOriginalIconLinks = true;
      for (const link of links) {
        savedIconLinks.push(link);
        link.remove();
      }
    }
  }

  function mountInjectedFavicon(href) {
    const head = document.head || document.documentElement;
    if (!head || !href) return;

    // Remove any stray page icons that may have appeared
    const strayLinks = Array.from(document.querySelectorAll('link[rel]')).filter(
      isOriginalFaviconLink
    );
    for (const link of strayLinks) {
      savedIconLinks.push(link);
      hadOriginalIconLinks = true;
      link.remove();
    }

    // Create a fresh <link> with href set BEFORE appending so Chrome's FaviconDriver always repaints
    const nextLink = document.createElement('link');
    nextLink.rel = 'icon';
    nextLink.type = 'image/png';
    nextLink.setAttribute(ICON_ATTR, 'true');
    nextLink.href = href;

    const prevLink = injectedIconLink;
    injectedIconLink = nextLink;
    head.appendChild(nextLink);

    if (prevLink && prevLink !== nextLink) {
      prevLink.remove();
    }
    removeStaleInjectedLinks();
  }

  function attachIconObserver() {
    disconnectIconObserver();
    const head = document.head || document.documentElement;
    if (!head) return;

    iconObserver = new MutationObserver((mutations) => {
      if (!isExtensionContextValid()) {
        stopPulseTimer();
        disconnectIconObserver();
        return;
      }
      if (!faviconActive) return;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (isOriginalFaviconLink(node)) {
            const key = `${(node.getAttribute('rel') || '').toLowerCase()}|${node.getAttribute('sizes') || ''}`;
            savedIconLinks = savedIconLinks.filter(
              (existing) =>
                `${(existing.getAttribute('rel') || '').toLowerCase()}|${existing.getAttribute('sizes') || ''}` !==
                key
            );
            savedIconLinks.push(node);
            hadOriginalIconLinks = true;
            node.remove();
          }
        }
      }
      if (injectedIconLink && !injectedIconLink.isConnected && head) {
        head.appendChild(injectedIconLink);
      }
    });
    iconObserver.observe(head, { childList: true });
  }

  async function applyFaviconHighlight(settings, faviconDataUrl) {
    const myGen = ++renderGeneration;
    const frames = await buildFaviconFrames(settings, faviconDataUrl);
    if (myGen !== renderGeneration || !isActive) {
      return;
    }
    if (frames.length === 0) {
      return;
    }

    const head = document.head || document.documentElement;
    if (!head) return;

    if (!faviconActive) {
      faviconActive = true;
      savedIconLinks = [];
      hadOriginalIconLinks = false;
      detachExistingFavicons();
      attachIconObserver();
    }

    stopPulseTimer();
    pulseFrames = frames;
    pulseIndex = 0;
    mountInjectedFavicon(pulseFrames[0]);

    if (pulseFrames.length > 1) {
      pulseTimer = setInterval(() => {
        if (!isExtensionContextValid()) {
          stopPulseTimer();
          disconnectIconObserver();
          return;
        }
        if (!faviconActive || pulseFrames.length < 2) {
          stopPulseTimer();
          return;
        }
        pulseIndex = (pulseIndex + 1) % pulseFrames.length;
        mountInjectedFavicon(pulseFrames[pulseIndex]);
      }, PULSE_INTERVAL_MS);
    }
  }

  function restoreFavicon() {
    renderGeneration++;
    stopPulseTimer();
    disconnectIconObserver();
    pulseFrames = [];
    pulseIndex = 0;

    if (!faviconActive && !injectedIconLink) {
      return;
    }

    faviconActive = false;
    if (injectedIconLink) {
      injectedIconLink.remove();
      injectedIconLink = null;
    }

    const head = document.head || document.documentElement;
    if (!head) return;

    if (hadOriginalIconLinks && savedIconLinks.length > 0) {
      for (const link of savedIconLinks) {
        head.appendChild(link);
      }
    } else if (location.origin && location.origin !== 'null') {
      // Force Chrome to reload the site's implicit /favicon.ico
      removeRestoreLinks();
      const fallback = document.createElement('link');
      fallback.rel = 'icon';
      fallback.href = `${location.origin}/favicon.ico`;
      fallback.setAttribute(RESTORE_ATTR, 'true');
      head.appendChild(fallback);
    }

    savedIconLinks = [];
    hadOriginalIconLinks = false;
  }

  // --- Main state handler ---

  function handleSetHighlight(message) {
    const active = Boolean(message.active);
    const settings = message.settings || {};

    if (!active) {
      isActive = false;
      restoreTitle();
      restoreFavicon();
      return;
    }

    isActive = true;

    if (settings.highlightTitle) {
      applyTitleHighlight(settings.titlePrefix || '🔊 ');
    } else {
      restoreTitle();
    }

    if (settings.highlightFavicon) {
      applyFaviconHighlight(settings, message.faviconDataUrl || null);
    } else {
      restoreFavicon();
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'SET_HIGHLIGHT') {
      return false;
    }
    handleSetHighlight(message);
    sendResponse({ ok: true });
    return false;
  });

  // Notify background worker so pages already playing audio on load get highlighted immediately
  try {
    chrome.runtime.sendMessage({ type: 'CONTENT_READY' }).catch(() => {});
  } catch {
    // Extension context invalidated
  }
})();
