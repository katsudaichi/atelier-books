import { Notice, Platform, Plugin, TFile, setIcon } from "obsidian";
import { CanvasExcerptPickerModal, type CanvasLike } from "./canvas-picker-modal";
import type { BooksRepository } from "./repository";

interface CanvasNodeLike {
  file?: TFile;
  nodeEl?: HTMLElement;
  x: number;
  y: number;
  width: number;
  height: number;
  isEditing?: boolean;
  startEditing?: () => void;
  setIsEditing?: (editing: boolean) => void;
  stopEditing?: () => void;
  moveTo?: (pos: { x: number; y: number }) => void;
  moveAndResize?: (bbox: { x: number; y: number; width: number; height: number }) => void;
  render?: () => void;
  child?: {
    getMode?: () => string;
    setState?: (state: Record<string, unknown>, result: Record<string, unknown>) => Promise<void>;
    editor?: { focus?: () => void };
  };
}

interface CanvasViewLike {
  getViewType?: () => string;
  file?: TFile;
  canvas?: Omit<CanvasLike, "nodes"> & {
    removeNode?: (node: unknown) => void;
    requestFrame?: () => void;
    nodes?: Map<string, CanvasNodeLike>;
  };
  containerEl?: HTMLElement;
  addAction?: (icon: string, title: string, cb: () => void) => HTMLElement;
}

function getActiveCanvasContext(plugin: Plugin): {
  canvas: CanvasLike;
  file: TFile;
} | null {
  const leaf = plugin.app.workspace.getMostRecentLeaf();
  const view = leaf?.view as CanvasViewLike | undefined;
  if (view?.getViewType?.() === "canvas" && view.canvas && view.file) {
    return { canvas: view.canvas, file: view.file };
  }
  const canvasLeaves = plugin.app.workspace.getLeavesOfType("canvas");
  for (const l of canvasLeaves) {
    const v = l.view as CanvasViewLike | undefined;
    if (v?.canvas && v.file) {
      return { canvas: v.canvas, file: v.file };
    }
  }
  return null;
}

function isBookExcerptFile(plugin: Plugin, repo: BooksRepository, file: TFile): boolean {
  const rootPrefix = `${repo.getRootPath()}/`;
  if (!file.path.startsWith(rootPrefix)) return false;
  const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
  return fm?.type === "excerpt" || fm?.type === "memo";
}

function decorateCanvasExcerptNodes(
  plugin: Plugin,
  repo: BooksRepository,
  view: CanvasViewLike
): void {
  const canvas = view.canvas;
  if (!canvas?.nodes) return;

  for (const node of canvas.nodes.values()) {
    const file = node.file;
    const nodeEl = node.nodeEl;
    if (!file || !nodeEl) continue;

    if (!isBookExcerptFile(plugin, repo, file)) {
      nodeEl.removeClass("ab-canvas-excerpt", "is-dogeared", "is-memo");
      continue;
    }

    const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const dogEared = Boolean(fm.dogEared);
    const isMemo = fm.type === "memo";
    const page = fm.page !== undefined && fm.page !== null ? String(fm.page).trim().replace(/^[pP]\.?\s*/, "") : "";
    const chapter = fm.chapter !== undefined && fm.chapter !== null ? String(fm.chapter).trim() : "";
    const byName = typeof fm.by === "string" && fm.by.trim() ? fm.by.trim() : "";
    const byColor = typeof fm.byColor === "string" && fm.byColor.trim() ? fm.byColor.trim() : "";

    nodeEl.addClass("ab-canvas-excerpt");
    nodeEl.toggleClass("is-dogeared", dogEared);
    nodeEl.toggleClass("is-memo", isMemo);

    const contentEl = nodeEl.querySelector<HTMLElement>(".canvas-node-content");
    if (!contentEl) continue;

    // Ensure crisp dog-ear fold & compact meta header + remove-from-canvas "×" button
    let headerEl = contentEl.querySelector<HTMLElement>(":scope > .ab-cn-header");
    if (!headerEl) {
      headerEl = document.createElement("div");
      headerEl.className = "ab-cn-header";
      contentEl.prepend(headerEl);
    }

    const metaKey = `${isMemo ? "m" : "e"}|${page}|${chapter}|${byName}|${byColor}`;
    if (headerEl.dataset.metaKey !== metaKey) {
      headerEl.dataset.metaKey = metaKey;
      headerEl.empty();

      const metaLeft = headerEl.createDiv({ cls: "ab-cn-meta-left" });
      if (isMemo) {
        const mIcon = metaLeft.createSpan({ cls: "ab-cn-memo-icon" });
        setIcon(mIcon, "pen-line");
      }
      if (page) {
        metaLeft.createSpan({ text: `p.${page}`, cls: "ab-cn-page" });
      }
      if (chapter) {
        metaLeft.createSpan({ text: chapter, cls: "ab-cn-chapter" });
      }
      if (byName) {
        const memberPill = metaLeft.createSpan({ cls: "ab-cn-member-tag", text: `#${byName}` });
        const fallbackColors = ["#7c6bf0", "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#06b6d4", "#ec4899", "#64748b"];
        let h = 0;
        for (let i = 0; i < byName.length; i++) h = (h * 31 + byName.charCodeAt(i)) >>> 0;
        const resolvedColor = /^#[0-9a-fA-F]{3,8}$/.test(byColor) ? byColor : fallbackColors[h % fallbackColors.length];
        memberPill.style.setProperty("--ab-member-color", resolvedColor);
      }

      const removeBtn = headerEl.createEl("button", {
        type: "button",
        cls: "clickable-icon ab-cn-remove-btn",
        attr: { "aria-label": "Canvasから外す" },
      });
      setIcon(removeBtn, "x");
      removeBtn.addEventListener("pointerdown", (ev: PointerEvent) => ev.stopPropagation());
      removeBtn.addEventListener("click", (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof canvas.removeNode === "function") {
          canvas.removeNode(node);
          canvas.requestSave?.();
        }
      });
    }

    // Force-hide inline title & YAML properties in BOTH reading & edit modes (beats any Obsidian app.css specificity!)
    const hideSelectors =
      ".inline-title, .metadata-container, .frontmatter-container, .metadata-properties-heading, .metadata-content";
    const hiddenTargets = nodeEl.querySelectorAll<HTMLElement>(hideSelectors);
    for (const el of Array.from(hiddenTargets)) {
      el.classList.add("ab-cn-hidden");
    }

    // Physical top-right dog-ear corner element
    let dogEl = nodeEl.querySelector<HTMLElement>(":scope > .ab-cn-dogear");
    if (dogEared && !dogEl) {
      dogEl = document.createElement("div");
      dogEl.className = "ab-cn-dogear";
      nodeEl.appendChild(dogEl);
    } else if (!dogEared && dogEl) {
      dogEl.remove();
    }

    const hideAndAlign = () => {
      for (const el of Array.from(nodeEl.querySelectorAll<HTMLElement>(hideSelectors))) {
        el.classList.add("ab-cn-hidden");
      }
      // Also hide any leading empty `.cm-line` right after hidden YAML frontmatter
      const lines = Array.from(nodeEl.querySelectorAll<HTMLElement>(".markdown-source-view.mod-cm6 .cm-content > .cm-line"));
      for (const line of lines) {
        if (line.classList.contains("HyperMD-frontmatter")) continue;
        if ((line.textContent ?? "").trim() === "") {
          line.classList.add("ab-cn-hidden");
        }
        break;
      }
      const scroller = nodeEl.querySelector<HTMLElement>(".markdown-source-view .cm-scroller");
      if (scroller) scroller.scrollTop = 0;
    };

    const enterEditReady = () => {
      if (nodeEl.dataset.abAutoEdit === "1") return;
      if (!nodeEl.classList.contains("is-focused")) return;
      if (nodeEl.dataset.abPointerDown === "1") return;
      const suppressUntil = Number(nodeEl.dataset.abSuppressEditUntil ?? "0");
      if (Date.now() < suppressUntil) return;
      nodeEl.dataset.abAutoEdit = "1";
      if (!node.isEditing && typeof node.startEditing === "function") {
        node.startEditing();
      }
      window.requestAnimationFrame(hideAndAlign);
      window.setTimeout(hideAndAlign, 80);
      window.setTimeout(hideAndAlign, 220);
    };

    // Bind touch/pointer gesture handler once per excerpt node:
    // - Short tap 1 -> enters edit-ready state AFTER finger lifts (so Tap 2 opens keyboard cleanly)
    // - Long-press (280ms+) on ANY excerpt card (selected or unselected) -> smoothly moves/drags the card, NEVER opens keyboard!
    if (nodeEl.dataset.abGestureBound !== "1") {
      nodeEl.dataset.abGestureBound = "1";
      let pressTimer: number | null = null;
      let startX = 0;
      let startY = 0;
      let startTime = 0;
      let moved = false;
      let isDraggingNode = false;
      let startNodeX = 0;
      let startNodeY = 0;
      let dragScale = 1;

      const clearPressTimer = () => {
        if (pressTimer !== null) {
          window.clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      const isKeyboardEditingInside = (): boolean => {
        const ae = document.activeElement;
        if (!(ae instanceof HTMLElement) || !nodeEl.contains(ae)) return false;
        return ae.isContentEditable || ae.tagName === "TEXTAREA" || ae.tagName === "INPUT";
      };

      nodeEl.addEventListener(
        "touchstart",
        (ev: TouchEvent) => {
          if (ev.touches.length !== 1) {
            clearPressTimer();
            return;
          }
          const target = ev.target as HTMLElement | null;
          if (target?.closest(".ab-cn-remove-btn")) return;

          const t = ev.touches[0];
          nodeEl.dataset.abPointerDown = "1";
          startX = t.clientX;
          startY = t.clientY;
          startTime = Date.now();
          moved = false;
          isDraggingNode = false;

          // If the user is NOT actively typing with keyboard open inside this card,
          // holding for 280ms converts the gesture into a Canvas node drag (and blocks iOS keyboard/selection)
          if (!isKeyboardEditingInside()) {
            clearPressTimer();
            pressTimer = window.setTimeout(() => {
              pressTimer = null;
              if (moved) return;
              isDraggingNode = true;
              nodeEl.dataset.abSuppressEditUntil = String(Date.now() + 800);
              nodeEl.addClass("ab-cn-dragging");

              // Blur any editor & clear selection so iOS never pops up keyboard or loupe
              const ae = document.activeElement;
              if (ae instanceof HTMLElement && nodeEl.contains(ae)) {
                ae.blur();
              }
              window.getSelection()?.removeAllRanges();
              if (node.isEditing) {
                if (typeof node.setIsEditing === "function") node.setIsEditing(false);
                else if (typeof node.stopEditing === "function") node.stopEditing();
                nodeEl.dataset.abAutoEdit = "0";
              }

              startNodeX = node.x;
              startNodeY = node.y;
              const rect = nodeEl.getBoundingClientRect();
              dragScale = node.width > 0 && rect.width > 0 ? rect.width / node.width : 1;
            }, 280);
          }
        },
        { capture: true, passive: true }
      );

      nodeEl.addEventListener(
        "touchmove",
        (ev: TouchEvent) => {
          if (ev.touches.length !== 1) return;
          const t = ev.touches[0];
          const dx = t.clientX - startX;
          const dy = t.clientY - startY;

          if (isDraggingNode) {
            ev.preventDefault();
            ev.stopPropagation();
            const nx = startNodeX + dx / dragScale;
            const ny = startNodeY + dy / dragScale;
            if (typeof node.moveTo === "function") {
              node.moveTo({ x: nx, y: ny });
            } else if (typeof node.moveAndResize === "function") {
              node.moveAndResize({ x: nx, y: ny, width: node.width, height: node.height });
            } else {
              node.x = nx;
              node.y = ny;
              node.render?.();
            }
            canvas.requestFrame?.();
            return;
          }

          if (Math.hypot(dx, dy) > 8) {
            moved = true;
            clearPressTimer();
          }
        },
        { capture: true, passive: false }
      );

      const finishTouch = (ev: TouchEvent) => {
        clearPressTimer();
        nodeEl.dataset.abPointerDown = "0";

        if (isDraggingNode) {
          ev.preventDefault();
          ev.stopPropagation();
          isDraggingNode = false;
          nodeEl.removeClass("ab-cn-dragging");
          nodeEl.dataset.abSuppressEditUntil = String(Date.now() + 500);
          const ae = document.activeElement;
          if (ae instanceof HTMLElement && nodeEl.contains(ae)) {
            ae.blur();
          }
          window.getSelection()?.removeAllRanges();
          canvas.requestSave?.();
          return;
        }

        const elapsed = Date.now() - startTime;
        if (!moved && elapsed < 260) {
          // Short tap completed -> allow Tap 1 to enter edit-ready mode cleanly
          window.setTimeout(enterEditReady, 50);
        } else {
          // Long hold or drag -> do NOT auto-enter editing
          nodeEl.dataset.abSuppressEditUntil = String(Date.now() + 400);
        }
      };

      nodeEl.addEventListener("touchend", finishTouch, { capture: true, passive: false });
      nodeEl.addEventListener("touchcancel", finishTouch, { capture: true, passive: false });

      // Desktop mouse/pointer support: defer auto-edit until pointerup so mouse drags never trigger edit
      nodeEl.addEventListener(
        "pointerdown",
        (ev: PointerEvent) => {
          if (ev.pointerType === "touch") return;
          nodeEl.dataset.abPointerDown = "1";
          startX = ev.clientX;
          startY = ev.clientY;
          startTime = Date.now();
          moved = false;
        },
        { capture: true }
      );
      nodeEl.addEventListener(
        "pointerup",
        (ev: PointerEvent) => {
          if (ev.pointerType === "touch") return;
          nodeEl.dataset.abPointerDown = "0";
          const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
          if (dist < 6 && Date.now() - startTime < 260) {
            window.setTimeout(enterEditReady, 40);
          } else {
            nodeEl.dataset.abSuppressEditUntil = String(Date.now() + 350);
          }
        },
        { capture: true }
      );
    }

    const isFocused = nodeEl.classList.contains("is-focused");
    if (isFocused && nodeEl.dataset.abAutoEdit !== "1") {
      enterEditReady();
    } else if (!isFocused && nodeEl.dataset.abAutoEdit === "1") {
      nodeEl.dataset.abAutoEdit = "0";
    }
  }
}

export function registerCanvasIntegration(plugin: Plugin, repo: BooksRepository): void {
  const openPickerForCanvas = (
    canvas: CanvasLike,
    canvasFile: TFile,
    anchorPos?: { x: number; y: number }
  ) => {
    new CanvasExcerptPickerModal(plugin.app, {
      repo,
      canvas,
      canvasFile,
      anchorPos,
    }).open();
  };

  // 1. Inject "抜書きを追加" directly into Obsidian's native Canvas long-press / right-click menu
  const injectIntoCanvasMenu = (menuEl: HTMLElement) => {
    if (menuEl.querySelector(".ab-canvas-menu-item")) return;
    const ctx = getActiveCanvasContext(plugin);
    if (!ctx) return;

    const items = Array.from(menuEl.querySelectorAll<HTMLElement>(".menu-item"));
    const isCanvasBgMenu = items.some((el) => {
      const txt = el.textContent ?? "";
      return (
        txt.includes("カードを追加") ||
        txt.includes("保管庫からノートを追加") ||
        txt.includes("Add card") ||
        txt.includes("Add note from vault")
      );
    });
    if (!isCanvasBgMenu) return;

    const anchorItem =
      items.find((el) => {
        const txt = el.textContent ?? "";
        return txt.includes("保管庫からノートを追加") || txt.includes("Add note from vault");
      }) ?? items[0];
    if (!anchorItem || !anchorItem.parentElement) return;

    const menuItem = document.createElement("div");
    menuItem.className = "menu-item tappable ab-canvas-menu-item";
    const iconEl = menuItem.createDiv({ cls: "menu-item-icon" });
    setIcon(iconEl, "book-open");
    menuItem.createDiv({ cls: "menu-item-title", text: "抜書きを追加" });

    menuItem.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      // Dismiss native menu cleanly before opening modal
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      menuEl.remove();
      openPickerForCanvas(ctx.canvas, ctx.file);
    });

    anchorItem.parentElement.insertBefore(menuItem, anchorItem.nextSibling);
  };

  const menuObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of Array.from(m.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.classList.contains("menu")) {
          window.requestAnimationFrame(() => injectIntoCanvasMenu(node));
        } else {
          const nested = node.querySelector<HTMLElement>(".menu");
          if (nested) {
            window.requestAnimationFrame(() => injectIntoCanvasMenu(nested));
          }
        }
      }
    }
  });
  menuObserver.observe(document.body, { childList: true, subtree: false });
  plugin.register(() => menuObserver.disconnect());

  // 2. Command Palette / Mobile Quick Action ("抜書きをCanvasに追加")
  plugin.addCommand({
    id: "insert-excerpts-to-canvas",
    name: "抜書きをCanvasに追加",
    callback: () => {
      const ctx = getActiveCanvasContext(plugin);
      if (!ctx) {
        new Notice("Canvasを開いた状態で実行してください");
        return;
      }
      openPickerForCanvas(ctx.canvas, ctx.file);
    },
  });

  // 3. Inject header action + style excerpt file cards whenever a Canvas view is active
  const wiredViews = new WeakSet<object>();

  const enhanceAllCanvasViews = () => {
    const leaves = plugin.app.workspace.getLeavesOfType("canvas");
    for (const leaf of leaves) {
      const view = leaf.view as CanvasViewLike | undefined;
      if (!view) continue;
      if (!wiredViews.has(view)) {
        wiredViews.add(view);
        if (typeof view.addAction === "function") {
          view.addAction("book-open", "抜書きを追加", () => {
            if (view.canvas && view.file) {
              openPickerForCanvas(view.canvas, view.file);
            }
          });
        }
        if (view.containerEl) {
          view.containerEl.addEventListener("pointerup", () => {
            window.requestAnimationFrame(() => decorateCanvasExcerptNodes(plugin, repo, view));
          });
        }
      }
      decorateCanvasExcerptNodes(plugin, repo, view);
    }
  };

  let canvasMetaTimer: number | null = null;

  plugin.app.workspace.onLayoutReady(() => {
    plugin.registerEvent(
      plugin.app.workspace.on("active-leaf-change", () => {
        if (plugin.app.workspace.getLeavesOfType("canvas").length === 0) return;
        window.setTimeout(enhanceAllCanvasViews, 150);
      })
    );
    plugin.registerEvent(
      plugin.app.workspace.on("layout-change", () => {
        if (plugin.app.workspace.getLeavesOfType("canvas").length === 0) return;
        window.setTimeout(enhanceAllCanvasViews, 200);
      })
    );
    plugin.registerEvent(
      plugin.app.metadataCache.on("changed", (file) => {
        if (plugin.app.workspace.getLeavesOfType("canvas").length === 0) return;
        if (!file.path.startsWith(`${repo.getRootPath()}/`)) return;
        if (canvasMetaTimer !== null) window.clearTimeout(canvasMetaTimer);
        canvasMetaTimer = window.setTimeout(() => {
          canvasMetaTimer = null;
          enhanceAllCanvasViews();
        }, 200);
      })
    );

    // Periodic lightweight sync while a Canvas tab is open so newly added/scrolled nodes get styled immediately
    const intervalId = window.setInterval(() => {
      const active = plugin.app.workspace.getMostRecentLeaf()?.view as CanvasViewLike | undefined;
      if (active?.getViewType?.() === "canvas") {
        decorateCanvasExcerptNodes(plugin, repo, active);
      }
    }, 600);
    plugin.register(() => {
      window.clearInterval(intervalId);
      if (canvasMetaTimer !== null) window.clearTimeout(canvasMetaTimer);
    });

    if (plugin.app.workspace.getLeavesOfType("canvas").length > 0) {
      window.setTimeout(enhanceAllCanvasViews, 250);
    }
  });

  // 4. Mobile keyboard-dismiss button for ALL plugin modals (Canvas picker, OCR, etc.)
  if (Platform.isMobile) {
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "ab-mobile-kbd-dismiss ab-modal-kbd-dismiss";
    dismissBtn.setAttribute("aria-label", "キーボードを閉じる");
    dismissBtn.setCssStyles({ display: "none" });
    setIcon(dismissBtn, "keyboard");
    document.body.appendChild(dismissBtn);

    const updateModalKbdPos = () => {
      if (window.visualViewport) {
        const vv = window.visualViewport;
        const vvDiff = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
        if (vvDiff > 80) {
          dismissBtn.setCssStyles({ bottom: `${vvDiff + 8}px` });
        } else {
          dismissBtn.setCssStyles({ bottom: "calc(var(--keyboard-height, 0px) + 8px)" });
        }
      } else {
        dismissBtn.setCssStyles({ bottom: "calc(var(--keyboard-height, 0px) + 8px)" });
      }
    };

    dismissBtn.addEventListener("mousedown", (e) => e.preventDefault());
    dismissBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      (document.activeElement as HTMLElement | null)?.blur();
      dismissBtn.setCssStyles({ display: "none" });
    });

    const isInPluginModal = (el: HTMLElement | null): boolean =>
      Boolean(
        el &&
          el.closest(".ab-canvas-picker-modal, .ab-ocr-modal, .ab-crop-modal") &&
          (el.tagName === "INPUT" || el.tagName === "TEXTAREA")
      );

    plugin.registerDomEvent(document, "focusin", (e) => {
      const target = e.target as HTMLElement | null;
      if (isInPluginModal(target)) {
        dismissBtn.setCssStyles({ display: "flex" });
        updateModalKbdPos();
        window.setTimeout(updateModalKbdPos, 180);
        window.setTimeout(updateModalKbdPos, 380);
      }
    });

    plugin.registerDomEvent(document, "focusout", () => {
      window.setTimeout(() => {
        const active = document.activeElement as HTMLElement | null;
        if (!isInPluginModal(active)) {
          dismissBtn.setCssStyles({ display: "none" });
        }
      }, 200);
    });

    if (window.visualViewport) {
      const vv = window.visualViewport;
      vv.addEventListener("resize", updateModalKbdPos);
      vv.addEventListener("scroll", updateModalKbdPos);
      plugin.register(() => {
        vv.removeEventListener("resize", updateModalKbdPos);
        vv.removeEventListener("scroll", updateModalKbdPos);
      });
    }

    plugin.register(() => dismissBtn.remove());
  }
}
