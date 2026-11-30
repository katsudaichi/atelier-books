/**
 * Smooth, real-time pointer-based vertical list reorder with FLIP animation.
 * Expands the lifted card outward by its horizontal drag padding (14px each side)
 * so inner text width and position never shrink or shift while dragging.
 */
export function attachSmoothReorder(options: {
  container: HTMLElement;
  itemSelector: string;
  handleSelector: string;
  getItemId: (el: HTMLElement) => string;
  onReorder: (orderedIds: string[]) => void;
}): void {
  const { container, itemSelector, handleSelector, getItemId, onReorder } = options;

  container.addEventListener("pointerdown", (startEvt: PointerEvent) => {
    if (startEvt.button !== 0) return;
    const target = startEvt.target as HTMLElement | null;
    if (!target) return;
    const handle = target.closest(handleSelector) as HTMLElement | null;
    if (!handle || !container.contains(handle)) return;

    const draggedEl = handle.closest(itemSelector) as HTMLElement | null;
    if (!draggedEl || !container.contains(draggedEl)) return;

    startEvt.preventDefault();

    const padX = 14;
    const startRect = draggedEl.getBoundingClientRect();
    const liftLeft = startRect.left - padX;
    const liftWidth = startRect.width + padX * 2;
    const pointerOffsetY = startEvt.clientY - startRect.top;
    const pointerOffsetX = startEvt.clientX - liftLeft;

    const placeholder = document.createElement("div");
    placeholder.className = "ab-reorder-placeholder";
    placeholder.setCssStyles({ height: `${startRect.height}px` });
    draggedEl.parentNode?.insertBefore(placeholder, draggedEl.nextSibling);

    document.body.appendChild(draggedEl);
    draggedEl.classList.add("is-dragging");
    draggedEl.setCssStyles({ position: "fixed" });
    draggedEl.setCssStyles({ top: `${startRect.top}px` });
    draggedEl.setCssStyles({ left: `${liftLeft}px` });
    draggedEl.setCssStyles({ width: `${liftWidth}px` });
    draggedEl.setCssStyles({ zIndex: "9999" });
    draggedEl.setCssStyles({ pointerEvents: "none" });
    draggedEl.setCssStyles({ margin: "0" });

    // Crisp 1px pentagonal outline matching 6px rounded corners (TL, BL, BR) + 20px folded top-right edge
    let outlineSvg: SVGSVGElement | null = null;
    if (draggedEl.classList.contains("is-dogeared")) {
      const rect = draggedEl.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      const r = 6;
      const fold = 20;
      const svgNS = "http://www.w3.org/2000/svg";
      outlineSvg = document.createElementNS(svgNS, "svg");
      outlineSvg.setAttribute("class", "ab-drag-outline");
      outlineSvg.setAttribute("viewBox", `0 0 ${w} ${h}`);
      const path = document.createElementNS(svgNS, "path");
      const d = [
        `M ${r},0.5`,
        `L ${w - fold},0.5`,
        `L ${w - 0.5},${fold}`,
        `L ${w - 0.5},${h - r}`,
        `A ${r - 0.5} ${r - 0.5} 0 0 1 ${w - r},${h - 0.5}`,
        `L ${r},${h - 0.5}`,
        `A ${r - 0.5} ${r - 0.5} 0 0 1 0.5,${h - r}`,
        `L 0.5,${r}`,
        `A ${r - 0.5} ${r - 0.5} 0 0 1 ${r},0.5`,
        "Z",
      ].join(" ");
      path.setAttribute("d", d);
      outlineSvg.appendChild(path);
      draggedEl.appendChild(outlineSvg);
    }

    const getSiblings = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(itemSelector));

    const findScrollParent = (el: HTMLElement): HTMLElement | null => {
      let cur: HTMLElement | null = el.parentElement;
      while (cur) {
        const st = window.getComputedStyle(cur);
        if ((st.overflowY === "auto" || st.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
    };

    const scrollParent = findScrollParent(container);
    const prevScrollTouchAction = scrollParent ? scrollParent.style.touchAction : "";
    if (scrollParent) {
      scrollParent.setCssStyles({ touchAction: "none" });
    }

    let curX = startEvt.clientX;
    let curY = startEvt.clientY;
    let active = true;
    let autoScrollRaf = 0;

    const swapWithFlip = (moveAction: () => void) => {
      const siblings = getSiblings();
      const firstTops = new Map<HTMLElement, number>();
      for (const s of siblings) {
        firstTops.set(s, s.getBoundingClientRect().top);
      }

      moveAction();

      for (const s of siblings) {
        const prevTop = firstTops.get(s);
        if (prevTop === undefined) continue;
        const nextTop = s.getBoundingClientRect().top;
        const delta = prevTop - nextTop;
        if (Math.abs(delta) < 0.5) continue;

        s.setCssStyles({ transition: "none" });
        s.setCssStyles({ transform: `translateY(${delta}px)` });
        void s.offsetHeight;
        s.setCssStyles({ transition: "transform 180ms cubic-bezier(0.2, 0, 0, 1)" });
        s.setCssStyles({ transform: "" });
      }
    };

    const updateDragPosition = () => {
      if (!active) return;
      const nextTop = curY - pointerOffsetY;
      const nextLeft = curX - pointerOffsetX;
      draggedEl.setCssStyles({ top: `${nextTop}px` });
      draggedEl.setCssStyles({ left: `${nextLeft}px` });

      const draggedMidY = nextTop + startRect.height / 2;
      const siblings = getSiblings();

      for (const sibling of siblings) {
        const rect = sibling.getBoundingClientRect();
        const sibMidY = rect.top + rect.height / 2;

        const pos = placeholder.compareDocumentPosition(sibling);
        const siblingIsAfter = Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING);

        if (siblingIsAfter && draggedMidY > sibMidY) {
          swapWithFlip(() => {
            container.insertBefore(placeholder, sibling.nextSibling);
          });
          break;
        } else if (!siblingIsAfter && draggedMidY < sibMidY) {
          swapWithFlip(() => {
            container.insertBefore(placeholder, sibling);
          });
          break;
        }
      }
    };

    const tickAutoScroll = () => {
      if (!active) {
        autoScrollRaf = 0;
        return;
      }
      if (scrollParent) {
        const rect = scrollParent.getBoundingClientRect();
        const topZone = Math.max(rect.top + 84, 96);
        const botZone = Math.min(rect.bottom - 96, window.innerHeight - 108);
        if (curY < topZone) {
          const factor = Math.min(1, (topZone - curY) / 84);
          scrollParent.scrollTop -= Math.max(3, Math.round(14 * factor));
          updateDragPosition();
        } else if (curY > botZone) {
          const factor = Math.min(1, (curY - botZone) / 96);
          scrollParent.scrollTop += Math.max(3, Math.round(14 * factor));
          updateDragPosition();
        }
      }
      autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
    };

    autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);

    const onMove = (moveEvt: PointerEvent) => {
      curX = moveEvt.clientX;
      curY = moveEvt.clientY;
      moveEvt.preventDefault();
      updateDragPosition();
    };

    const onTouchMove = (touchEvt: TouchEvent) => {
      const t = touchEvt.touches[0];
      if (!t) return;
      curX = t.clientX;
      curY = t.clientY;
      touchEvt.preventDefault();
      updateDragPosition();
    };

    let finished = false;
    const onUp = () => {
      if (finished) return;
      finished = true;
      active = false;
      if (autoScrollRaf) {
        window.cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = 0;
      }
      if (scrollParent) {
        scrollParent.setCssStyles({ touchAction: prevScrollTouchAction });
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onUp);
      window.removeEventListener("touchcancel", onUp);

      const targetRect = placeholder.getBoundingClientRect();
      draggedEl.setCssStyles({ transition: "top 140ms ease, left 140ms ease" });
      draggedEl.setCssStyles({ top: `${targetRect.top}px` });
      draggedEl.setCssStyles({ left: `${targetRect.left - padX}px` });

      window.setTimeout(() => {
        placeholder.parentNode?.insertBefore(draggedEl, placeholder);
        placeholder.remove();
        outlineSvg?.remove();
        draggedEl.classList.remove("is-dragging");
        draggedEl.setCssStyles({ position: "" });
        draggedEl.setCssStyles({ top: "" });
        draggedEl.setCssStyles({ left: "" });
        draggedEl.setCssStyles({ width: "" });
        draggedEl.setCssStyles({ zIndex: "" });
        draggedEl.setCssStyles({ pointerEvents: "" });
        draggedEl.setCssStyles({ transition: "" });
        draggedEl.setCssStyles({ margin: "" });

        const orderedIds = Array.from(container.querySelectorAll<HTMLElement>(itemSelector)).map(getItemId);
        onReorder(orderedIds);
      }, 145);
    };

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onUp);
    window.addEventListener("touchcancel", onUp);
  });
}

/**
 * Smooth 2D grid drag-and-drop reorder triggered by long-press (~280ms) on the book cover.
 * Short tap opens the book; moving before long-press fires cancels drag so scrolling stays smooth.
 */
export function attachSmoothGridReorder(options: {
  container: HTMLElement;
  itemSelector: string;
  longPressMs?: number;
  getItemId: (el: HTMLElement) => string;
  onReorder: (orderedIds: string[]) => void;
}): void {
  const { container, itemSelector, longPressMs = 280, getItemId, onReorder } = options;

  let suppressNextClickUntil = 0;

  // Suppress click immediately after a long-press drag ends so the book doesn't accidentally open
  container.addEventListener(
    "click",
    (e) => {
      if (Date.now() < suppressNextClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  // Prevent iOS/macOS image context menu during long-press on covers
  container.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest(itemSelector)) {
      e.preventDefault();
    }
  });

  container.addEventListener("pointerdown", (startEvt: PointerEvent) => {
    if (startEvt.button !== 0) return;
    const target = startEvt.target as HTMLElement | null;
    if (!target) return;

    const draggedEl = target.closest(itemSelector) as HTMLElement | null;
    if (!draggedEl || !container.contains(draggedEl)) return;

    const downX = startEvt.clientX;
    const downY = startEvt.clientY;
    let curX = downX;
    let curY = downY;
    let active = false;
    let timer: number | null = null;

    let placeholder: HTMLDivElement | null = null;
    let startRect: DOMRect | null = null;
    let pointerOffsetX = 0;
    let pointerOffsetY = 0;
    let lastSwapAt = 0;
    let autoScrollRaf = 0;
    let scrollParent: HTMLElement | null = null;
    let prevScrollTouchAction = "";

    const findScrollParent = (el: HTMLElement): HTMLElement | null => {
      let cur: HTMLElement | null = el.parentElement;
      while (cur) {
        const st = window.getComputedStyle(cur);
        if ((st.overflowY === "auto" || st.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
    };

    const getSiblings = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(itemSelector));

    const swapWithFlip = (moveAction: () => void) => {
      const siblings = getSiblings();
      const firstPos = new Map<HTMLElement, { x: number; y: number }>();
      for (const s of siblings) {
        const r = s.getBoundingClientRect();
        firstPos.set(s, { x: r.left, y: r.top });
      }

      moveAction();

      for (const s of siblings) {
        const prev = firstPos.get(s);
        if (!prev) continue;
        const next = s.getBoundingClientRect();
        const dx = prev.x - next.left;
        const dy = prev.y - next.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

        s.setCssStyles({ transition: "none" });
        s.setCssStyles({ transform: `translate(${dx}px, ${dy}px)` });
        void s.offsetHeight;
        s.setCssStyles({ transition: "transform 180ms cubic-bezier(0.2, 0, 0, 1)" });
        s.setCssStyles({ transform: "" });
      }
    };

    const updateDragPosition = () => {
      if (!active || !startRect || !placeholder) return;

      const nextLeft = curX - pointerOffsetX;
      const nextTop = curY - pointerOffsetY;
      draggedEl.setCssStyles({ left: `${nextLeft}px` });
      draggedEl.setCssStyles({ top: `${nextTop}px` });

      const now = performance.now();
      if (now - lastSwapAt < 170) return;

      const cx = nextLeft + startRect.width / 2;
      const cy = nextTop + startRect.height / 2;
      const siblings = getSiblings();
      if (siblings.length === 0) return;

      // Find all siblings on the row closest to cy (covers covers AND vertical gaps between rows)
      const measured = siblings.map((el) => {
        const r = el.getBoundingClientRect();
        return { el, r, midX: r.left + r.width / 2, midY: r.top + r.height / 2 };
      });

      let bestRowDistY = Infinity;
      for (const item of measured) {
        const dy = Math.abs(cy - item.midY);
        if (dy < bestRowDistY) bestRowDistY = dy;
      }

      const rectH = startRect.height;
      const rowThreshold = Math.max(rectH * 0.85, 60);
      if (bestRowDistY > rowThreshold) return;

      const rowItems = measured
        .filter((item) => Math.abs(item.midY - cy) <= bestRowDistY + rectH * 0.45)
        .sort((a, b) => a.midX - b.midX);
      if (rowItems.length === 0) return;

      // Directional early-trigger threshold:
      // - Sibling to the RIGHT of placeholder slides left as soon as cx enters its left edge (left + 20% width)
      // - Sibling to the LEFT of placeholder slides right as soon as cx enters its right edge (right - 20% width)
      let insertBeforeEl: ChildNode | null = null;
      const foundRight = rowItems.find((item) => {
        const isAfterPlaceholder = Boolean(
          placeholder!.compareDocumentPosition(item.el) & Node.DOCUMENT_POSITION_FOLLOWING
        );
        const thresholdX = isAfterPlaceholder
          ? item.r.left + item.r.width * 0.2
          : item.r.right - item.r.width * 0.2;
        return cx < thresholdX;
      });
      if (foundRight) {
        insertBeforeEl = foundRight.el;
      } else {
        insertBeforeEl = rowItems[rowItems.length - 1].el.nextSibling;
      }

      // Already in the exact target slot -> skip (zero jitter!)
      if (insertBeforeEl === placeholder || placeholder.nextSibling === insertBeforeEl) {
        return;
      }

      lastSwapAt = now;
      swapWithFlip(() => {
        container.insertBefore(placeholder!, insertBeforeEl);
      });
    };

    const tickAutoScroll = () => {
      if (!active) {
        autoScrollRaf = 0;
        return;
      }
      if (scrollParent) {
        const rect = scrollParent.getBoundingClientRect();
        const topZone = Math.max(rect.top + 84, 96);
        const botZone = Math.min(rect.bottom - 96, window.innerHeight - 108);
        if (curY < topZone) {
          const factor = Math.min(1, (topZone - curY) / 84);
          scrollParent.scrollTop -= Math.max(3, Math.round(14 * factor));
          updateDragPosition();
        } else if (curY > botZone) {
          const factor = Math.min(1, (curY - botZone) / 96);
          scrollParent.scrollTop += Math.max(3, Math.round(14 * factor));
          updateDragPosition();
        }
      }
      autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
    };

    const startDrag = () => {
      active = true;
      suppressNextClickUntil = Date.now() + 600;
      if (typeof navigator !== "undefined" && "vibrate" in navigator) {
        try {
          navigator.vibrate(12);
        } catch {
          // ignore
        }
      }

      scrollParent = findScrollParent(container);
      if (scrollParent) {
        prevScrollTouchAction = scrollParent.style.touchAction;
        scrollParent.setCssStyles({ touchAction: "none" });
      }

      startRect = draggedEl.getBoundingClientRect();
      const prevWidth = draggedEl.style.width;
      const prevHeight = draggedEl.style.height;
      draggedEl.dataset.prevWidth = prevWidth;
      draggedEl.dataset.prevHeight = prevHeight;

      const liftLeft = startRect.left;
      const liftTop = startRect.top;
      pointerOffsetX = curX - liftLeft;
      pointerOffsetY = curY - liftTop;

      placeholder = document.createElement("div");
      placeholder.className = "ab-grid-placeholder";
      placeholder.setCssStyles({ width: `${startRect.width}px` });
      placeholder.setCssStyles({ height: `${startRect.height}px` });
      placeholder.setCssStyles({ justifySelf: draggedEl.style.justifySelf });
      draggedEl.parentNode?.insertBefore(placeholder, draggedEl.nextSibling);

      document.body.appendChild(draggedEl);
      draggedEl.classList.add("is-dragging");
      draggedEl.setCssStyles({ position: "fixed" });
      draggedEl.setCssStyles({ top: `${liftTop}px` });
      draggedEl.setCssStyles({ left: `${liftLeft}px` });
      draggedEl.setCssStyles({ width: `${startRect.width}px` });
      draggedEl.setCssStyles({ height: `${startRect.height}px` });
      draggedEl.setCssStyles({ zIndex: "9999" });
      draggedEl.setCssStyles({ pointerEvents: "none" });
      draggedEl.setCssStyles({ margin: "0" });

      autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
    };

    const cleanupListeners = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (autoScrollRaf) {
        window.cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = 0;
      }
      if (scrollParent) {
        scrollParent.setCssStyles({ touchAction: prevScrollTouchAction });
        scrollParent = null;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onUp);
      window.removeEventListener("touchcancel", onUp);
    };

    const onTouchMove = (touchEvt: TouchEvent) => {
      const t = touchEvt.touches[0];
      if (!t) return;
      curX = t.clientX;
      curY = t.clientY;
      if (!active) {
        if (Math.hypot(curX - downX, curY - downY) > 8) {
          cleanupListeners();
        }
        return;
      }
      // Critical on iOS WKWebView: non-passive touchmove preventDefault blocks vertical scroll while dragging!
      touchEvt.preventDefault();
      updateDragPosition();
    };

    const onMove = (moveEvt: PointerEvent) => {
      curX = moveEvt.clientX;
      curY = moveEvt.clientY;

      if (!active) {
        // User is scrolling before long-press triggered -> cancel drag cleanly
        if (Math.hypot(curX - downX, curY - downY) > 8) {
          cleanupListeners();
        }
        return;
      }

      moveEvt.preventDefault();
      updateDragPosition();
    };

    let finished = false;
    const onUp = () => {
      if (finished) return;
      finished = true;
      if (!active) {
        cleanupListeners();
        return;
      }

      active = false;
      cleanupListeners();
      suppressNextClickUntil = Date.now() + 350;

      if (!placeholder) return;
      const ph = placeholder;
      const targetRect = ph.getBoundingClientRect();
      draggedEl.setCssStyles({ transition: "top 140ms ease, left 140ms ease" });
      draggedEl.setCssStyles({ top: `${targetRect.top}px` });
      draggedEl.setCssStyles({ left: `${targetRect.left}px` });

      window.setTimeout(() => {
        ph.parentNode?.insertBefore(draggedEl, ph);
        ph.remove();
        draggedEl.classList.remove("is-dragging");
        draggedEl.setCssStyles({ position: "" });
        draggedEl.setCssStyles({ top: "" });
        draggedEl.setCssStyles({ left: "" });
        draggedEl.setCssStyles({ width: draggedEl.dataset.prevWidth ?? "" });
        draggedEl.setCssStyles({ height: draggedEl.dataset.prevHeight ?? "" });
        delete draggedEl.dataset.prevWidth;
        delete draggedEl.dataset.prevHeight;
        draggedEl.setCssStyles({ zIndex: "" });
        draggedEl.setCssStyles({ pointerEvents: "" });
        draggedEl.setCssStyles({ transition: "" });
        draggedEl.setCssStyles({ margin: "" });

        const orderedIds = Array.from(container.querySelectorAll<HTMLElement>(itemSelector)).map(getItemId);
        onReorder(orderedIds);
      }, 145);
    };

    timer = window.setTimeout(() => {
      timer = null;
      startDrag();
    }, longPressMs);

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onUp);
    window.addEventListener("touchcancel", onUp);
  });
}
