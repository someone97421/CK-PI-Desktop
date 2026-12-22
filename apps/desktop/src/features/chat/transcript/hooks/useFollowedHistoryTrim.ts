import { useEffectEvent, useLayoutEffect, type RefObject } from "react";
import { isBlockingOverlayActive } from "../../../../lib/blocking-overlay";
import { shouldReleaseHistoryPrefix } from "../../../../lib/transcript-history-release";
import { TRANSCRIPT_WINDOW_MIN } from "../../../../lib/transcript-window";

/**
 * Retire expanded DOM once follow has actually reached the newest row, or for
 * a hidden pane still pinned to the newest row.
 */
export function useFollowedHistoryTrim({ scrollRef, contentRef, mounted, enabled, paneVisible, isRunning, isFollowing, setWindowSize }: {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  mounted: number;
  enabled: boolean;
  paneVisible: boolean;
  isRunning: boolean;
  isFollowing: () => boolean;
  setWindowSize: (size: number) => void;
}) {
  const check = useEffectEvent(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    if (!shouldReleaseHistoryPrefix({
      scroller, content, mounted, paneVisible, isRunning,
      isFollowing: isFollowing(), blockingOverlay: isBlockingOverlayActive(),
    })) return;
    setWindowSize(TRANSCRIPT_WINDOW_MIN);
  });

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!enabled || mounted <= TRANSCRIPT_WINDOW_MIN || !scroller) return;
    // Follow can become true before the native animation finishes. Scrollend
    // owns that path. Also cover an instant return with no native movement.
    let frame = 0;
    const schedule = (event?: Event) => {
      if (event && event.target !== scroller) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(check); });
    };
    // 回到底部后解除选区或交互状态，不一定会再产生滚动事件。
    const recheck = () => schedule();
    const selectionChanged = () => {
      if (scroller.ownerDocument.getSelection()?.isCollapsed) schedule();
    };
    schedule();
    scroller.addEventListener("scrollend", schedule);
    scroller.ownerDocument.addEventListener("selectionchange", selectionChanged);
    scroller.addEventListener("focusout", recheck);
    scroller.addEventListener("toggle", recheck, true);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scrollend", schedule);
      scroller.ownerDocument.removeEventListener("selectionchange", selectionChanged);
      scroller.removeEventListener("focusout", recheck);
      scroller.removeEventListener("toggle", recheck, true);
    };
  }, [enabled, mounted, paneVisible, isRunning, scrollRef]);
}
