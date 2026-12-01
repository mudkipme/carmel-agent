/**
 * WebKit/Safari scroll-anchoring shim for top-down chat scrollers.
 *
 * Chrome and Firefox anchor scroll natively via `overflow-anchor: auto`.
 * Safari does not support `overflow-anchor`, so expanding or collapsing a
 * work/tool/thinking disclosure (or an image/diagram loading above the fold)
 * shifts visible reading position. This keeps the topmost visible anchor
 * element pinned whenever the user is scrolled up reading history.
 */

export function scrollerNativelyAnchors(scroller: HTMLElement): boolean {
  const supported =
    typeof window !== "undefined" &&
    typeof window.CSS?.supports === "function" &&
    window.CSS.supports("overflow-anchor", "auto");
  if (!supported) return false;
  try {
    return getComputedStyle(scroller).overflowAnchor !== "none";
  } catch {
    return true;
  }
}

const suppressUntilByScroller = new WeakMap<HTMLElement, number>();

export function isAnchorScrolling(scroller: HTMLElement | null | undefined): boolean {
  if (!scroller) return false;
  return performance.now() <= (suppressUntilByScroller.get(scroller) ?? 0);
}

export function attachWebKitScrollAnchor(
  scroller: HTMLElement,
  content: HTMLElement,
  shouldAnchor: () => boolean,
): () => void {
  if (typeof ResizeObserver === "undefined" || scrollerNativelyAnchors(scroller)) {
    return () => {};
  }

  let anchorEl: HTMLElement | null = null;
  let anchorTop = 0;
  let lastClientWidth = scroller.clientWidth;

  const captureAnchor = () => {
    lastClientWidth = scroller.clientWidth;
    if (!shouldAnchor()) {
      anchorEl = null;
      return;
    }
    const scrollerTop = scroller.getBoundingClientRect().top;
    const candidates = content.querySelectorAll<HTMLElement>("[data-scroll-anchor]");
    let chosen: HTMLElement | null = null;
    for (const candidate of candidates) {
      const rect = candidate.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > scrollerTop + 1) {
        chosen = candidate;
        break;
      }
    }
    anchorEl = chosen;
    anchorTop = chosen ? chosen.getBoundingClientRect().top - scrollerTop : 0;
  };

  const compensate = () => {
    if (!shouldAnchor() || !anchorEl || !anchorEl.isConnected) {
      captureAnchor();
      return;
    }
    if (scroller.clientWidth !== lastClientWidth) {
      captureAnchor();
      return;
    }
    const scrollerTop = scroller.getBoundingClientRect().top;
    const nextTop = anchorEl.getBoundingClientRect().top - scrollerTop;
    const dpr = window.devicePixelRatio || 1;
    const delta = Math.round((nextTop - anchorTop) * dpr) / dpr;
    if (Math.abs(delta) >= 0.5 / dpr) {
      suppressUntilByScroller.set(scroller, performance.now() + 150);
      scroller.scrollTop += delta;
      anchorTop = anchorEl.getBoundingClientRect().top - scrollerTop;
    }
  };

  const onScroll = () => {
    if (isAnchorScrolling(scroller)) return;
    captureAnchor();
  };

  const ro = new ResizeObserver(compensate);
  ro.observe(content);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  captureAnchor();

  return () => {
    ro.disconnect();
    scroller.removeEventListener("scroll", onScroll);
    suppressUntilByScroller.delete(scroller);
  };
}
