const KEYBOARD_MIN_HEIGHT = 120;
const TEXT_INPUT_TYPES = new Set([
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

const isTextEntry = (el: Element | null) =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(el.type)) ||
  (el instanceof HTMLElement && el.isContentEditable);

const isIOSKeyboardOpen = (vp: VisualViewport | null) => {
  const height = Number(vp?.height || 0);
  if (!Number.isFinite(height) || height <= 0) return false;
  if (window.innerHeight > 0 && height < window.innerHeight - 20) return true;
  const screenHeight = Math.max(window.screen?.width ?? 0, window.screen?.height ?? 0);
  return (
    screenHeight > 0 &&
    height < screenHeight - Math.max(KEYBOARD_MIN_HEIGHT, Math.round(screenHeight * 0.16))
  );
};

const isKeyboardVisible = (vp: VisualViewport | null) =>
  (vp ? window.innerHeight - vp.height - vp.offsetTop : 0) >= KEYBOARD_MIN_HEIGHT ||
  (isTextEntry(document.activeElement) &&
    Boolean(window.matchMedia?.("(pointer: coarse)").matches));

export function watchOnScreenKeyboard() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const root = document.documentElement;
  const vp = window.visualViewport;
  const ios =
    /iPhone|iPad|iPod/i.test(navigator.userAgent || "") ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    Boolean(window.matchMedia?.("(display-mode: standalone)").matches);
  let rafId = 0;

  const resetScroll = () => {
    window.scrollTo?.(0, 0);
    for (const el of [document.scrollingElement, root, document.body]) {
      if (el) el.scrollTop = el.scrollLeft = 0;
    }
  };

  const update = () => {
    const open = isKeyboardVisible(vp);
    if (open) root.dataset.keyboardOpen = "true";
    else delete root.dataset.keyboardOpen;
    if (!ios) return;
    const height = Math.round(Number(vp?.height || 0));
    if (standalone) {
      root.style.setProperty(
        "--app-height",
        isTextEntry(document.activeElement) && isIOSKeyboardOpen(vp) && height > 0
          ? `${height}px`
          : "100vh",
      );
    } else if (open && isTextEntry(document.activeElement) && height > 0) {
      root.style.setProperty("--app-height", `${height}px`);
      resetScroll();
    } else {
      root.style.removeProperty("--app-height");
    }
  };

  const settledSync = (delays: readonly number[], reset = false) => {
    const run = () => {
      update();
      if (reset) resetScroll();
    };
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      run();
    });
    for (const delay of delays) window.setTimeout(run, delay);
  };

  if (ios && standalone) {
    root.style.setProperty("--app-height", "100vh");
    for (const ev of ["focus", "pageshow", "orientationchange"] as const)
      window.addEventListener(ev, () => settledSync([80, 220, 420]));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") settledSync([80, 220, 420]);
    });
  }

  vp?.addEventListener("resize", update);
  vp?.addEventListener("scroll", () => {
    update();
    if (ios && (standalone || root.dataset.keyboardOpen === "true")) resetScroll();
  });
  for (const [ev, standaloneDelays, safariDelays] of [
    ["focusin", [16, 80, 200, 420], [50, 150, 300, 600]],
    ["focusout", [16, 80, 200], [50, 150, 300]],
  ] as const) {
    document.addEventListener(
      ev,
      () => {
        if (!ios) return update();
        if (standalone) resetScroll();
        settledSync(standalone ? standaloneDelays : safariDelays, standalone);
      },
      true,
    );
  }
  update();
}
