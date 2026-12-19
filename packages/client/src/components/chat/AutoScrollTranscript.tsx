import { Trans } from "@lingui/react/macro";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const suppressUntil = new WeakMap<HTMLElement, number>();
const isAnchorScrolling = (el: HTMLElement | null | undefined) =>
  Boolean(el) && performance.now() <= (suppressUntil.get(el!) ?? 0);

function attachWebKitScrollAnchor(
  scroller: HTMLElement,
  content: HTMLElement,
  shouldAnchor: () => boolean,
) {
  const nativeAnchor =
    typeof window !== "undefined" &&
    typeof window.CSS?.supports === "function" &&
    window.CSS.supports("overflow-anchor", "auto") &&
    (() => {
      try {
        return getComputedStyle(scroller).overflowAnchor !== "none";
      } catch {
        return true;
      }
    })();
  if (typeof ResizeObserver === "undefined" || nativeAnchor) return () => {};
  let anchorEl: HTMLElement | null = null;
  let anchorTop = 0;
  let lastWidth = scroller.clientWidth;
  const capture = () => {
    lastWidth = scroller.clientWidth;
    if (!shouldAnchor()) return (anchorEl = null);
    const top = scroller.getBoundingClientRect().top;
    anchorEl =
      Array.from(content.querySelectorAll<HTMLElement>("[data-scroll-anchor]")).find((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.bottom > top + 1;
      }) ?? null;
    anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top - top : 0;
  };
  const compensate = () => {
    if (!shouldAnchor() || !anchorEl?.isConnected || scroller.clientWidth !== lastWidth)
      return capture();
    const top = scroller.getBoundingClientRect().top;
    const dpr = window.devicePixelRatio || 1;
    const delta = Math.round((anchorEl.getBoundingClientRect().top - top - anchorTop) * dpr) / dpr;
    if (Math.abs(delta) >= 0.5 / dpr) {
      suppressUntil.set(scroller, performance.now() + 150);
      scroller.scrollTop += delta;
      anchorTop = anchorEl.getBoundingClientRect().top - top;
    }
  };
  const onScroll = () => {
    if (!isAnchorScrolling(scroller)) capture();
  };
  const ro = new ResizeObserver(compensate);
  ro.observe(content);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  capture();
  return () => {
    ro.disconnect();
    scroller.removeEventListener("scroll", onScroll);
    suppressUntil.delete(scroller);
  };
}

export function AutoScrollTranscript({
  scrollResetKey,
  renderKey,
  highlightedEntryId,
  highlightSyncKey,
  isStreaming,
  empty,
  scrollAttr = "data-chat-history",
  onAtBottomChange,
  onLoadEarlier,
  onLoadLatest,
  children,
}: {
  scrollResetKey: string;
  renderKey: string;
  highlightedEntryId?: string;
  highlightSyncKey?: unknown;
  isStreaming: boolean;
  empty?: boolean;
  scrollAttr?: "data-chat-history" | "data-task-conversation";
  onAtBottomChange?: (atBottom: boolean) => void;
  onLoadEarlier?: () => Promise<void>;
  onLoadLatest?: () => Promise<void>;
  children: (activeHighlightId: string | undefined) => ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const scrolledAnchorRef = useRef<string | undefined>(undefined);
  const [activeHighlightId, setActiveHighlightId] = useState<string | undefined>();

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    scrolledAnchorRef.current = undefined;
    if (highlightedEntryId) return;
    autoScrollRef.current = true;
    scrollToBottom();
    const frame = window.requestAnimationFrame(scrollToBottom);
    return () => window.cancelAnimationFrame(frame);
  }, [highlightedEntryId, scrollResetKey, scrollToBottom]);

  useEffect(() => {
    if (!highlightedEntryId) {
      scrolledAnchorRef.current = undefined;
      setActiveHighlightId(undefined);
      return;
    }
    if (scrolledAnchorRef.current === highlightedEntryId) return;
    setActiveHighlightId(highlightedEntryId);
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(highlightedEntryId)
        : highlightedEntryId.replace(/["\\]/g, "\\$&");
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-entry-id="${escaped}"]`);
    if (!target) return;
    scrolledAnchorRef.current = highlightedEntryId;
    autoScrollRef.current = false;
    const frame = window.requestAnimationFrame(() =>
      target.scrollIntoView({ block: "center", behavior: "auto" }),
    );
    const timer = window.setTimeout(
      () => setActiveHighlightId((c) => (c === highlightedEntryId ? undefined : c)),
      2500,
    );
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [activeHighlightId, highlightedEntryId, highlightSyncKey]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const contentEl = contentRef.current;
    if (!scrollEl || !contentEl) return;
    const observer = new ResizeObserver(() => {
      if (autoScrollRef.current) scrollEl.scrollTop = scrollEl.scrollHeight;
    });
    observer.observe(contentEl);
    observer.observe(scrollEl);
    const detach = attachWebKitScrollAnchor(scrollEl, contentEl, () => !autoScrollRef.current);
    return () => {
      observer.disconnect();
      detach();
    };
  }, []);

  useLayoutEffect(() => {
    if (autoScrollRef.current) scrollToBottom();
  }, [renderKey, scrollToBottom]);

  return (
    <div
      ref={scrollRef}
      {...{ [scrollAttr]: "" }}
      className={cn(
        "min-h-0 flex-1 overflow-y-auto",
        empty && "mt-auto flex-none overflow-visible",
      )}
      onScroll={(event) => {
        const el = event.currentTarget;
        if (isAnchorScrolling(el)) return;
        autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        onAtBottomChange?.(autoScrollRef.current);
      }}
    >
      <div
        ref={contentRef}
        className="mx-auto flex w-full max-w-[var(--line-width)] min-w-0 flex-col px-2 pt-5 pb-4 sm:px-4"
      >
        {(onLoadEarlier || onLoadLatest) && (
          <div className="flex justify-center gap-2 pb-3">
            {onLoadEarlier && (
              <Button
                variant="ghost"
                size="sm"
                disabled={isStreaming}
                onClick={() => {
                  const el = scrollRef.current;
                  const height = el?.scrollHeight ?? 0;
                  const top = el?.scrollTop ?? 0;
                  autoScrollRef.current = false;
                  void onLoadEarlier().then(() =>
                    requestAnimationFrame(() => {
                      if (el) el.scrollTop = top + el.scrollHeight - height;
                    }),
                  );
                }}
              >
                <Trans>Earlier messages</Trans>
              </Button>
            )}
            {onLoadLatest && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  autoScrollRef.current = true;
                  void onLoadLatest().then(() => {
                    autoScrollRef.current = true;
                    scrollToBottom();
                    requestAnimationFrame(scrollToBottom);
                  });
                }}
              >
                <Trans>Latest messages</Trans>
              </Button>
            )}
          </div>
        )}
        {children(activeHighlightId)}
      </div>
    </div>
  );
}
