/**
 * Row virtualization and bottomless loading for the long tables.
 *
 * `useVirtualRows` windows a list inside an existing scroll container using
 * TanStack Virtual with measured row heights, exposed as two spacer heights so
 * a semantic `<table>` (or `<ul>`) keeps its markup: a pad row above, the
 * mounted slice, a pad row below. `scrollMargin` is measured off the DOM
 * because these lists sit under headers and filter bars inside the same
 * scroll element.
 *
 * `useAutoLoad` replaces the "Load more" button: whenever the virtualizer's
 * window reaches the tail of the loaded rows and more could exist, the page
 * widens its limit. It keys off the rendered indexes rather than an
 * intersection observer, so it cannot miss a crossing.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

export interface VirtualRows {
  /** Indexes to mount, in order. */
  indexes: number[];
  /** Last rendered index, for the auto-load trigger. -1 while empty. */
  endIndex: number;
  /** Height of the spacer above and below the mounted slice. */
  padTop: number;
  padBottom: number;
  /** Attach to each mounted row, with `data-index`, so heights are measured. */
  measure: (el: Element | null) => void;
}

export function useVirtualRows({
  scrollRef,
  listRef,
  count,
  estimate,
}: {
  /** The scrolling ancestor the rows live in. */
  scrollRef: RefObject<HTMLElement | null>;
  /** The element whose children are the rows, for the offset above the list. */
  listRef: RefObject<HTMLElement | null>;
  count: number;
  /** Expected row height in px, until the row is measured. */
  estimate: number;
}): VirtualRows {
  const [margin, setMargin] = useState(0);

  // The content above the list (headers, filter bars, summary cards) shifts
  // as data loads, so the offset is re-read whenever the count changes.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const list = listRef.current;
    if (scroll === null || list === null) return;
    setMargin(
      list.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top +
        scroll.scrollTop
    );
  }, [scrollRef, listRef, count]);

  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimate,
    overscan: 10,
    scrollMargin: margin,
  });

  const items = virtualizer.getVirtualItems();
  const first = items[0];
  const last = items[items.length - 1];
  // Item offsets include the scroll margin; the spacers must not.
  const padTop = first === undefined ? 0 : Math.max(0, first.start - margin);
  const padBottom =
    last === undefined
      ? 0
      : Math.max(0, virtualizer.getTotalSize() - (last.end - margin));

  return {
    indexes: items.map((item) => item.index),
    endIndex: items.length === 0 ? -1 : items[items.length - 1]!.index,
    padTop,
    padBottom,
    measure: virtualizer.measureElement,
  };
}

/** How close to the tail the window has to get before the next page loads. */
const AUTO_LOAD_SLACK = 30;

/**
 * Widen the row window whenever the virtualizer renders near its tail. The
 * caller's `canLoad` should already be false while a wider fetch is in
 * flight (loaded rows < limit), which is what stops this firing repeatedly.
 */
export function useAutoLoad(
  virtual: VirtualRows,
  count: number,
  canLoad: boolean,
  onLoad: () => void
): void {
  const nearTail = count > 0 && virtual.endIndex >= count - AUTO_LOAD_SLACK;
  useEffect(() => {
    if (nearTail && canLoad) onLoad();
    // The trigger is position and capacity; onLoad is stable in spirit.
    // biome-ignore lint: onLoad identity changes per render by construction
  }, [nearTail, canLoad, count]);
}
