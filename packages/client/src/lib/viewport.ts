// Tracks on-screen keyboard state and compensates for iOS Safari / standalone
// PWA viewport quirks (--app-height and visual-viewport scroll drift).

// A keyboard occupies a large slice of the viewport. Anything smaller is the
// URL bar collapsing or an in-page widget, which must not count.
const KEYBOARD_MIN_HEIGHT = 120;

const textEntryInputTypes = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

export function watchOnScreenKeyboard() {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const root = document.documentElement;
  const viewport = window.visualViewport;
  const ios = isIOSRuntime();
  const standalone = isStandalonePWA();
  const timers = new Set<number>();
  let rafId = 0;

  const resetWindowScroll = () => {
    window.scrollTo?.(0, 0);
    if (document.scrollingElement) {
      document.scrollingElement.scrollTop = 0;
      document.scrollingElement.scrollLeft = 0;
    }
    root.scrollTop = 0;
    root.scrollLeft = 0;
    if (document.body) {
      document.body.scrollTop = 0;
      document.body.scrollLeft = 0;
    }
  };

  const syncIOSViewport = (keyboardOpen: boolean) => {
    if (!ios) return;
    const height = Math.round(Number(viewport?.height || 0));
    if (standalone) {
      const keyboardLikely =
        isTextEntryElement(document.activeElement) && isIOSKeyboardOpen(viewport);
      if (keyboardLikely && height > 0) {
        root.style.setProperty("--app-height", `${height}px`);
      } else {
        // Standalone PWAs have no URL bar; 100vh avoids WebKit bug #254868
        // where 100dvh/visualViewport.height cold-start ~safe-area-top short.
        root.style.setProperty("--app-height", "100vh");
      }
      return;
    }
    if (keyboardOpen && isTextEntryElement(document.activeElement) && height > 0) {
      root.style.setProperty("--app-height", `${height}px`);
      resetWindowScroll();
    } else {
      root.style.removeProperty("--app-height");
    }
  };

  const update = () => {
    const keyboardOpen = isKeyboardVisible(viewport);
    if (keyboardOpen) {
      root.dataset.keyboardOpen = "true";
    } else {
      delete root.dataset.keyboardOpen;
    }
    syncIOSViewport(keyboardOpen);
  };

  const scheduleSettledSync = (delays: readonly number[], alsoResetScroll = false) => {
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      update();
      if (alsoResetScroll) resetWindowScroll();
    });
    for (const delay of delays) {
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        update();
        if (alsoResetScroll) resetWindowScroll();
      }, delay);
      timers.add(timer);
    }
  };

  if (ios && standalone) {
    root.style.setProperty("--app-height", "100vh");
    window.addEventListener("focus", () => scheduleSettledSync([80, 220, 420]));
    window.addEventListener("pageshow", () => scheduleSettledSync([80, 220, 420]));
    window.addEventListener("orientationchange", () => scheduleSettledSync([80, 220, 420]));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") scheduleSettledSync([80, 220, 420]);
    });
  }

  viewport?.addEventListener("resize", update);
  viewport?.addEventListener("scroll", () => {
    update();
    if (ios && (standalone || root.dataset.keyboardOpen === "true")) resetWindowScroll();
  });
  document.addEventListener(
    "focusin",
    () => {
      if (ios) {
        if (standalone) resetWindowScroll();
        scheduleSettledSync(standalone ? [16, 80, 200, 420] : [50, 150, 300, 600], standalone);
      } else {
        update();
      }
    },
    true,
  );
  document.addEventListener(
    "focusout",
    () => {
      if (ios) {
        if (standalone) resetWindowScroll();
        scheduleSettledSync(standalone ? [16, 80, 200] : [50, 150, 300], standalone);
      } else {
        update();
      }
    },
    true,
  );
  update();
}

function isIOSRuntime() {
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function isStandalonePWA() {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    Boolean(window.matchMedia?.("(display-mode: standalone)").matches)
  );
}

function isIOSKeyboardOpen(viewport: VisualViewport | null) {
  const height = Number(viewport?.height || 0);
  if (!Number.isFinite(height) || height <= 0) return false;
  if (window.innerHeight > 0 && height < window.innerHeight - 20) return true;
  const screenHeight = Math.max(window.screen?.width ?? 0, window.screen?.height ?? 0);
  if (screenHeight > 0) {
    const threshold = Math.max(KEYBOARD_MIN_HEIGHT, Math.round(screenHeight * 0.16));
    return height < screenHeight - threshold;
  }
  return false;
}

function isKeyboardVisible(viewport: VisualViewport | null) {
  const overlap = viewport ? window.innerHeight - viewport.height - viewport.offsetTop : 0;
  if (overlap >= KEYBOARD_MIN_HEIGHT) return true;
  return isTextEntryElement(document.activeElement) && hasCoarsePointer();
}

function isTextEntryElement(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLInputElement) return textEntryInputTypes.has(element.type);
  return element.isContentEditable;
}

function hasCoarsePointer() {
  return Boolean(window.matchMedia?.("(pointer: coarse)").matches);
}
