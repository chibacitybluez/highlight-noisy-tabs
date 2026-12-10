(() => {
  const KEY = '__highlightNoisyTabsMediaTracker';
  if (window[KEY]) {
    return;
  }

  /** @type {Set<WeakRef<HTMLMediaElement>>} */
  const mediaRefs = new Set();
  /** @type {Set<WeakRef<AudioContext>>} */
  const contextRefs = new Set();

  function pruneAndAdd(set, obj) {
    if (!obj || typeof WeakRef !== 'function') return;
    try {
      for (const ref of set) {
        const val = ref.deref();
        if (!val) {
          set.delete(ref);
        } else if (val === obj) {
          return;
        }
      }
      if (set.size > 128) {
        const first = set.values().next().value;
        if (first) set.delete(first);
      }
      set.add(new WeakRef(obj));
    } catch {
      // Never interfere with page execution
    }
  }

  // Track HTMLMediaElement instances (including detached `new Audio()` elements)
  try {
    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype?.play) {
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function play(...args) {
        pruneAndAdd(mediaRefs, this);
        return origPlay.apply(this, args);
      };
    }
  } catch {
    // Ignore if frozen or unavailable
  }

  // Track active Web Audio API contexts when any audio node connects
  try {
    if (typeof AudioNode !== 'undefined' && AudioNode.prototype?.connect) {
      const origConnect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function connect(...args) {
        try {
          if (this && this.context && typeof this.context.suspend === 'function') {
            pruneAndAdd(contextRefs, this.context);
          }
        } catch {
          // Ignore
        }
        return origConnect.apply(this, args);
      };
    }
  } catch {
    // Ignore if frozen or unavailable
  }

  function pauseTrackedMedia() {
    let pausedCount = 0;

    for (const ref of Array.from(mediaRefs)) {
      const media = ref.deref();
      if (!media) {
        mediaRefs.delete(ref);
        continue;
      }
      try {
        if (!media.paused && !media.ended) {
          media.pause();
          pausedCount++;
        }
      } catch {
        // Ignore
      }
    }

    for (const ref of Array.from(contextRefs)) {
      const ctx = ref.deref();
      if (!ctx) {
        contextRefs.delete(ref);
        continue;
      }
      try {
        if (ctx.state === 'running' && typeof ctx.suspend === 'function') {
          ctx.suspend().catch(() => {});
          pausedCount++;
        }
      } catch {
        // Ignore
      }
    }

    return pausedCount;
  }

  try {
    Object.defineProperty(window, KEY, {
      value: Object.freeze({ pauseTrackedMedia }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  } catch {
    // Ignore
  }
})();
