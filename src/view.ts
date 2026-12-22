import { ItemView, Modal, Notice, Platform, Setting, TFile, WorkspaceLeaf, requestUrl, setIcon } from "obsidian";
import { CoverCropModal } from "./cover-crop-modal";
import {
  BookGraphCanvas,
  DEFAULT_GRAPH_SETTINGS,
  type BookGraphSettings,
  type GraphBookNode,
} from "./graph";
import { isValidIsbn, lookupBookByIsbn, normalizeIsbn } from "./isbn";
import { startInlineIsbnScanner, type InlineIsbnScannerHandle } from "./isbn-scanner";
import { createLiveMarkdownEditor, type LiveEditorHandle } from "./live-editor";
import { OcrScanModal } from "./ocr-modal";
import type { AtelierSyncEngine } from "./p2p-sync";
import { attachSmoothGridReorder, attachSmoothReorder } from "./reorder";
import type { BooksRepository } from "./repository";
import { BookShareModal, JoinSharedBookModal } from "./sync-modal";
import {
  DETAIL_TUTORIAL_STEPS,
  InteractiveTutorial,
  SHELF_TUTORIAL_STEPS,
  type TutorialScope,
} from "./tutorial";
import type {
  AtelierBooksSettings,
  BookRecord,
  BookSortKey,
  EntryType,
  ExcerptRecord,
  ExcerptSortKey,
} from "./types";

export const VIEW_TYPE_ATELIER_BOOKS = "atelier-books-view";
export const VIEW_TYPE_ATELIER_GRAPH = "atelier-graph-view";

const BOOK_SORT_OPTIONS: Array<[BookSortKey, string]> = [
  ["normal", "自分で決めた順"],
  ["newest", "登録が新しい順"],
  ["oldest", "登録が古い順"],
  ["tag", "タグ順"],
  ["author", "著者順"],
  ["publisher", "出版社・判型順"],
  ["updated", "最近編集した順"],
];

const EXCERPT_SORT_OPTIONS: Array<[ExcerptSortKey, string]> = [
  ["normal", "自分で決めた順"],
  ["newest", "追加が新しい順"],
  ["oldest", "追加が古い順"],
  ["page", "ページ順"],
  ["dogeared", "ドッグイヤー優先"],
  ["updated", "最近編集した順"],
];

interface DragManagerLike {
  onDragStart?: (evt: DragEvent, draggable: { type: string; file: TFile; title: string }) => void;
}

function confirmDeleteModal(
  app: import("obsidian").App,
  title: string,
  message: string
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const modal = new (class extends Modal {
      onOpen(): void {
        this.modalEl.addClass("mod-confirmation");
        this.titleEl.setText(title);
        this.contentEl.createEl("p", { text: message });
        const footer = this.contentEl.createDiv({ cls: "modal-button-container" });
        const okBtn = footer.createEl("button", {
          type: "button",
          text: "削除",
          cls: "mod-warning",
        });
        const cancelBtn = footer.createEl("button", {
          type: "button",
          text: "キャンセル",
          cls: "mod-cancel",
        });
        cancelBtn.addEventListener("click", () => {
          settled = true;
          this.close();
          resolve(false);
        });
        okBtn.addEventListener("click", () => {
          settled = true;
          this.close();
          resolve(true);
        });
      }
      onClose(): void {
        if (!settled) resolve(false);
      }
    })(app);
    modal.open();
  });
}

function parseKanjiNumeral(raw: string): number | null {
  const half = raw.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (/^\d+$/.test(half)) {
    const n = Number.parseInt(half, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const romanMap: Record<string, number> = {
    Ⅰ: 1, Ⅱ: 2, Ⅲ: 3, Ⅳ: 4, Ⅴ: 5, Ⅵ: 6, Ⅶ: 7, Ⅷ: 8, Ⅸ: 9, Ⅹ: 10,
    I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10,
  };
  if (romanMap[raw.toUpperCase()]) return romanMap[raw.toUpperCase()];
  const digits: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  let total = 0;
  let cur = 0;
  for (const ch of raw) {
    if (digits[ch]) {
      cur = digits[ch];
    } else if (ch === "十") {
      total += (cur || 1) * 10;
      cur = 0;
    } else if (ch === "百") {
      total += (cur || 1) * 100;
      cur = 0;
    } else {
      return null;
    }
  }
  const res = total + cur;
  return res > 0 ? res : null;
}

/** Resolve a typed chapter number ("2", "第2章") or keyword ("0", "序", "終", "あとがき") from the book's TOC */
function resolveChapterFromToc(rawInput: string, toc: string): string | null {
  const input = rawInput.trim();
  if (!input || !toc.trim()) return null;

  const lines = toc
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const normInput = input.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

  // 1. Intro / Prologue keywords ("0", "序", "序章", "まえがき", "はじめに", "プロローグ")
  if (/^(?:0|序章?|まえがき|はじめに|プロローグ|導入)$/i.test(normInput)) {
    const hit = lines.find((l) => /^(?:序章|序論|序\b|プロローグ|はじめに|まえがき|イントロダクション)/i.test(l));
    if (hit) return hit;
  }

  // 2. Epilogue / Afterword keywords ("終", "終章", "あとがき", "おわりに", "エピローグ")
  if (/^(?:終章?|あとがき|おわりに|エピローグ|結語|結論)$/i.test(normInput)) {
    const hit = lines.find((l) => /^(?:終章|エピローグ|おわりに|あとがき|結語|結論|結び)/i.test(l));
    if (hit) return hit;
  }

  // 3. Numbered chapter ("2", "２", "第2章", "2章", "二")
  const numMatch = normInput.match(/^(?:第\s*)?([0-9]+|[一二三四五六七八九十百]+)(?:\s*(?:章|部|講))?$/);
  if (!numMatch) return null;
  const targetNum = parseKanjiNumeral(numMatch[1]);
  if (targetNum === null || targetNum <= 0) return null;

  for (const line of lines) {
    const m =
      line.match(/^(?:第\s*)?([0-9０-９]+|[一二三四五六七八九十百]+)\s*(?:章|部|講|日目|回)[\s　.:：・\-]*(.+)$/) ??
      line.match(/^(?:chapter|chap\.?)\s*([0-9０-９]+)[\s　.:：・\-]*(.+)$/i) ??
      line.match(/^([ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]|(?:X|IX|IV|V?I{1,3}))(?:[\s　]+|[.．、:：][\s　]*)(.+)$/) ??
      line.match(/^([0-9０-９]{1,2}|[一二三四五六七八九十]+)(?:[\s　]+|[.．、:：][\s　]*)(?![0-9０-９])(.+)$/);
    if (!m) continue;
    const n = parseKanjiNumeral(m[1]);
    if (n === targetNum) {
      const title = m[2].trim();
      if (title) return `第${targetNum}章 ${title}`;
    }
  }
  return null;
}

function formatExcerptForCopy(
  body: string,
  bookTitle: string,
  page: string,
  chapter: string
): string {
  const cleanBody = body.trim();
  const metaParts: string[] = [];
  if (bookTitle.trim()) metaParts.push(`『${bookTitle.trim()}』`);
  const cleanPage = page.trim().replace(/^[pP]\.?\s*/, "");
  if (cleanPage) metaParts.push(`p.${cleanPage}`);
  if (chapter.trim()) metaParts.push(chapter.trim());
  if (metaParts.length === 0) return cleanBody;
  return cleanBody ? `${cleanBody}\n\n${metaParts.join(" ")}` : metaParts.join(" ");
}

function resolveMemberColor(name: string, explicitColor?: string): string {
  if (explicitColor && /^#[0-9a-fA-F]{3,8}$/.test(explicitColor.trim())) {
    return explicitColor.trim();
  }
  const palette = [
    "#7c6bf0",
    "#3b82f6",
    "#10b981",
    "#f59e0b",
    "#ef4444",
    "#06b6d4",
    "#ec4899",
    "#64748b",
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

function extractInlineTags(text: string): string[] {
  const out = new Set<string>();
  const re = /(?:^|[\s　])#([^\s#.,、。()（）\[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.add(m[1]);
  }
  return [...out];
}

function syncCjkInputWidth(inp: HTMLInputElement, fallback: string): void {
  const str = inp.value || fallback;
  let visual = 0;
  for (const ch of str) {
    visual += /[\u0000-\u00ff]/.test(ch) ? 1 : 2;
  }
  inp.setCssStyles({ width: `${Math.max(visual, 2) + 1.5}ch` });
}

/* ============================================================================
 * 1. Bookshelf + Book Detail View (Independent ribbon button #1)
 * ============================================================================ */
export class AtelierBooksView extends ItemView {
  private selectedBookPath: string | null = null;
  private shelfQuery = "";
  private shelfSort: BookSortKey = "normal";

  private excerptQuery = "";
  private excerptSort: ExcerptSortKey = "normal";

  private activeEditors: LiveEditorHandle[] = [];
  private focusedEditor: LiveEditorHandle | null = null;
  private lastFocusedEditor: LiveEditorHandle | null = null;
  private lastFocusedExcerptId: string | null = null;
  private lastFocusedPageSetter: ((page: string) => void) | null = null;
  private activeBookForAttach: BookRecord | null = null;
  private isPickingFile = false;
  private ocrTargetMode: "editor" | "new-card" = "new-card";
  private pendingFocusExcerptId: string | null = null;
  private ocrFileInputEl: HTMLInputElement | null = null;
  private attachFileInputEl: HTMLInputElement | null = null;
  private activeIsbnScanner: InlineIsbnScannerHandle | null = null;
  private shelfResizeObserver: ResizeObserver | null = null;
  private shelfCoverObserver: IntersectionObserver | null = null;
  private isViewClosed = false;
  private shelfCols: number = Platform.isMobile ? 3 : 5;
  private shelfScrollTop = 0;
  private coverRatioCache = new Map<string, number>();
  private hydratedCoverBooks = new Set<string>();
  private mobileToolbarEl: HTMLElement | null = null;
  private refreshTimer: number | null = null;
  private suppressRefreshUntil = 0;

  // Touch scroll vs focus guard
  private touchStartX = 0;
  private touchStartY = 0;
  private isTouchScrolling = false;
  private wasEditingOnTouchStart = false;
  private activeTutorial: InteractiveTutorial | null = null;
  private autoTutorialTriggered = new Set<TutorialScope>();
  private unsubSyncStatus: (() => void) | null = null;
  private detailShareBtnEl: HTMLButtonElement | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private repo: BooksRepository,
    private syncEngine: AtelierSyncEngine,
    private getSettings: () => AtelierBooksSettings,
    private onSaveSettings: () => Promise<void>,
    private onOcrUsed?: () => void,
    private onDismissTutorial?: (scope: TutorialScope) => void
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_ATELIER_BOOKS;
  }

  getDisplayText(): string {
    return "本棚";
  }

  getIcon(): string {
    return "book-open";
  }

  private isBookRootFilePath(filePath: string): boolean {
    const root = this.repo.getRootPath();
    return filePath === root || filePath.startsWith(`${root}/`);
  }

  async onOpen(): Promise<void> {
    this.isViewClosed = false;
    this.unsubSyncStatus?.();
    this.unsubSyncStatus = this.syncEngine.onStatusChange(() => {
      this.updateLiveShareHeaderBadge();
    });
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf === this.leaf) {
          this.maybeAutoOpenTutorial(this.selectedBookPath ? "detail" : "shelf");
        }
      })
    );

    this.setupScrollFocusGuard();
    this.setupOcrFileInput();
    if (Platform.isMobile || Platform.isMobileApp || document.body.classList.contains("is-mobile")) {
      this.setupMobileToolbarAndKeyboardScroll();
    }

    // Never block Obsidian's "Loading workspace..." boot screen, and ignore the thousands of boot-time vault/cache events
    this.app.workspace.onLayoutReady(() => {
      if (this.isViewClosed) return;
      this.registerEvent(
        this.app.vault.on("create", (f) => {
          if (this.isBookRootFilePath(f.path)) this.scheduleRefresh();
        })
      );
      this.registerEvent(
        this.app.vault.on("delete", (f) => {
          if (this.isBookRootFilePath(f.path)) this.scheduleRefresh();
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", (f, oldPath) => {
          if (this.isBookRootFilePath(f.path) || this.isBookRootFilePath(oldPath)) {
            this.scheduleRefresh();
          }
        })
      );
      this.registerEvent(
        this.app.metadataCache.on("changed", (f) => {
          if (this.isBookRootFilePath(f.path)) this.scheduleRefresh();
        })
      );
      void this.render();
    });
  }

  async onClose(): Promise<void> {
    this.isViewClosed = true;
    this.unsubSyncStatus?.();
    this.unsubSyncStatus = null;
    this.detailShareBtnEl = null;
    this.activeTutorial?.destroy();
    this.activeTutorial = null;
    this.cleanupEditors();
    this.mobileToolbarEl?.remove();
    this.mobileToolbarEl = null;
    this.ocrFileInputEl?.remove();
    this.ocrFileInputEl = null;
    this.attachFileInputEl?.remove();
    this.attachFileInputEl = null;
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private setupOcrFileInput(): void {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.setCssStyles({ display: "none" });
    input.addEventListener("change", () => {
      this.isPickingFile = false;
      const f = input.files?.[0];
      input.value = "";
      if (!f) return;
      this.launchOcrModal(f);
    });
    document.body.appendChild(input);
    this.ocrFileInputEl = input;
  }

  triggerOcrScan(mode: "editor" | "new-card" = "new-card"): void {
    const settings = this.getSettings();
    if (!settings.geminiApiKey.trim()) {
      new Notice("設定 → Atelier Books で Gemini API キーを設定してください");
      return;
    }
    this.ocrTargetMode = mode;
    if (Platform.isMobile) {
      // Single unified modal: starts in live camera stage and seamlessly switches in-place to OCR result!
      this.launchOcrModal(undefined);
      return;
    }
    if (!this.ocrFileInputEl) return;
    this.isPickingFile = true;
    this.ocrFileInputEl.click();
  }

  async openBookAndScan(bookQuery?: string): Promise<void> {
    const books = this.repo.listBooks();
    if (books.length === 0) {
      new Notice("先に本棚へ書籍を1冊追加してください");
      return;
    }
    let target: BookRecord | null = null;
    const q = bookQuery?.trim().toLowerCase();
    if (q) {
      target =
        books.find((b) => b.meta.title.toLowerCase() === q) ??
        books.find((b) => b.meta.title.toLowerCase().includes(q)) ??
        null;
    }
    if (!target && this.selectedBookPath) {
      target = books.find((b) => b.id === this.selectedBookPath) ?? null;
    }
    if (!target) {
      target = [...books].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    }
    if (!target) return;

    if (this.selectedBookPath !== target.id) {
      await this.openBook(target.id);
    }
    this.activeBookForAttach = target;
    this.triggerOcrScan("new-card");
  }

  private launchOcrModal(file?: File): void {
    const settings = this.getSettings();
    const targetMode = this.ocrTargetMode;
    const rawTarget = targetMode === "editor" ? (this.focusedEditor ?? this.lastFocusedEditor) : null;
    const targetEditor = rawTarget && this.activeEditors.includes(rawTarget) ? rawTarget : null;
    const targetPageSetter = targetEditor ? this.lastFocusedPageSetter : null;
    const book = this.activeBookForAttach;

    new OcrScanModal(this.app, {
      file,
      bookTitle: book?.meta.title,
      geminiApiKey: settings.geminiApiKey,
      ellipsis: settings.ocrEllipsis || " |...| ",
      onUsed: () => this.onOcrUsed?.(),
      onInsert: ({ text, pageNumber }) => {
        if (targetEditor) {
          // Set page number FIRST so draft creation immediately captures the detected page!
          if (pageNumber && targetPageSetter) {
            targetPageSetter(pageNumber);
          }
          const existing = targetEditor.getValue().trim();
          targetEditor.insertText(existing ? `\n${text}` : text);
          this.focusedEditor = targetEditor;
          this.lastFocusedEditor = targetEditor;
          return;
        }
        // Top-bar OCR button / Lock Screen Quick OCR: create a new excerpt card with the scanned text
        if (book) {
          const curSettings = this.getSettings();
          const sharedBy = this.repo.isBookShared(book.folder.path)
            ? curSettings.memberName.trim()
            : "";
          this.markSelfMutation();
          void (async () => {
            const existing = await this.repo.listExcerpts(book);
            const lastWithChapter = [...existing]
              .sort((a, b) => b.createdAt - a.createdAt)
              .find((e) => e.chapter.trim().length > 0);
            const created = await this.repo.createExcerpt(book, {
              entryType: "excerpt",
              text,
              page: pageNumber,
              chapter: lastWithChapter?.chapter.trim() ?? "",
              tags: extractInlineTags(text),
              by: sharedBy || undefined,
              byColor: sharedBy ? curSettings.memberColor : undefined,
            });
            this.pendingFocusExcerptId = created.id;
            await this.render();
          })();
        }
      },
    }).open();
  }

  public notifyRemoteBookUpdate(bookPath: string): void {
    if (this.isViewClosed) return;
    if (!this.selectedBookPath || this.selectedBookPath === bookPath) {
      this.scheduleRefresh();
    }
  }

  private updateLiveShareHeaderBadge(): void {
    if (!this.selectedBookPath || !this.detailShareBtnEl || !this.detailShareBtnEl.isConnected) {
      return;
    }
    this.renderShareButtonContent(this.detailShareBtnEl, this.selectedBookPath);
  }

  private renderShareButtonContent(btn: HTMLButtonElement, bookPath: string): void {
    btn.empty();
    const nativeStatus = this.syncEngine.getStatusForBook(bookPath);
    const isLegacyRelay = !nativeStatus && this.repo.isBookRelayShared(bookPath);

    if (nativeStatus) {
      const onlineCount = nativeStatus.onlinePeers.length;
      const isP2P = nativeStatus.p2pCount > 0;
      btn.className = `clickable-icon ab-shared-indicator${onlineCount > 0 ? " is-live-peers" : ""}`;
      const iconSpan = btn.createSpan({ cls: "ab-share-btn-icon" });
      setIcon(iconSpan, "users");
      if (onlineCount > 0) {
        btn.createSpan({
          cls: `ab-share-live-dot${isP2P ? " is-p2p" : ""}`,
        });
        btn.createSpan({
          text: String(onlineCount + 1),
          cls: "ab-share-peer-count",
        });
      }
      btn.setAttribute(
        "aria-label",
        onlineCount > 0
          ? isP2P
            ? `リアルタイムP2P共有中（${onlineCount + 1}人接続中・タップで詳細）`
            : `リアルタイム共有中（${onlineCount + 1}人オンライン・タップで詳細）`
          : "すれ違い自動同期ON（タップで招待コード・接続状況）"
      );
    } else if (isLegacyRelay) {
      btn.className = "clickable-icon ab-shared-indicator";
      setIcon(btn, "users");
      btn.setAttribute("aria-label", "共有中（タップで内蔵リアルタイム共有も設定できます）");
    } else {
      btn.className = "clickable-icon ab-share-trigger";
      setIcon(btn, "users");
      btn.setAttribute("aria-label", "この本をリアルタイム共有（招待コードを発行）");
    }
  }

  private cleanupEditors(): void {
    this.detailShareBtnEl = null;
    if (this.activeIsbnScanner) {
      this.activeIsbnScanner.stop();
      this.activeIsbnScanner = null;
    }
    if (this.shelfResizeObserver) {
      this.shelfResizeObserver.disconnect();
      this.shelfResizeObserver = null;
    }
    if (this.shelfCoverObserver) {
      this.shelfCoverObserver.disconnect();
      this.shelfCoverObserver = null;
    }
    for (const ed of this.activeEditors) ed.destroy();
    this.activeEditors = [];
    this.focusedEditor = null;
    this.lastFocusedEditor = null;
    if (this.mobileToolbarEl) this.mobileToolbarEl.setCssStyles({ display: "none" });
  }

  private markSelfMutation(): void {
    this.suppressRefreshUntil = Date.now() + 1400;
  }

  private scheduleRefresh(): void {
    if (this.isPickingFile) return;
    if (Date.now() < this.suppressRefreshUntil) return;
    const active = document.activeElement as HTMLElement | null;
    if (
      active &&
      this.contentEl.contains(active) &&
      (active.closest(".cm-editor") || active.tagName === "TEXTAREA" || active.tagName === "INPUT")
    ) {
      return;
    }
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.render();
    }, 300);
  }

  private setupScrollFocusGuard(): void {
    const el = this.contentEl;
    this.registerDomEvent(
      el,
      "touchstart",
      (e: TouchEvent) => {
        const t = e.touches[0];
        if (!t) return;
        this.touchStartX = t.clientX;
        this.touchStartY = t.clientY;
        this.isTouchScrolling = false;
        const active = document.activeElement as HTMLElement | null;
        this.wasEditingOnTouchStart = Boolean(
          active &&
            this.contentEl.contains(active) &&
            (active.closest(".cm-editor") || active.tagName === "INPUT" || active.tagName === "TEXTAREA")
        );
      },
      { passive: true }
    );
    this.registerDomEvent(
      el,
      "touchmove",
      (e: TouchEvent) => {
        const t = e.touches[0];
        if (!t) return;
        if (Math.hypot(t.clientX - this.touchStartX, t.clientY - this.touchStartY) > 8) {
          this.isTouchScrolling = true;
        }
      },
      { passive: true }
    );
    this.registerDomEvent(
      el,
      "touchend",
      (e: TouchEvent) => {
        // Only prevent accidental focus if the user was NOT already editing before scrolling!
        if (this.isTouchScrolling && !this.wasEditingOnTouchStart) {
          const target = e.target as HTMLElement | null;
          if (target?.closest(".cm-editor, input, textarea")) {
            e.preventDefault();
            (document.activeElement as HTMLElement | null)?.blur();
          }
        }
        this.isTouchScrolling = false;
      },
      { passive: false }
    );
  }

  /**
   * Exact replica of Obsidian iOS mobile toolbar (horizontally scrollable pill with all Markdown actions
   * + separate round keyboard-dismiss button on the right).
   * Editing stays active until the user taps the keyboard-dismiss button.
   */
  private setupMobileToolbarAndKeyboardScroll(): void {
    const wrap = document.createElement("div");
    wrap.className = "ab-mobile-toolbar-wrap";
    wrap.setCssStyles({ display: "none" });

    const pill = wrap.createDiv({ cls: "ab-mobile-toolbar-pill" });

    // Offscreen file input attached directly to document.body (never inside a hiding toolbar!)
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/*";
    fileInput.className = "ab-offscreen-file-input";

    let pendingAttachTarget: {
      editor: LiveEditorHandle | null;
      bookId: string | null;
      excerptId: string | null;
    } | null = null;
    let pickerCancelTimer: number | null = null;

    const clearPickerGuard = () => {
      if (pickerCancelTimer !== null) {
        window.clearTimeout(pickerCancelTimer);
        pickerCancelTimer = null;
      }
      this.isPickingFile = false;
    };

    fileInput.addEventListener("cancel", () => {
      clearPickerGuard();
    });

    this.registerDomEvent(window, "focus", () => {
      if (!this.isPickingFile) return;
      if (pickerCancelTimer !== null) window.clearTimeout(pickerCancelTimer);
      pickerCancelTimer = window.setTimeout(() => {
        pickerCancelTimer = null;
        if (this.isPickingFile && (!fileInput.files || fileInput.files.length === 0)) {
          this.isPickingFile = false;
        }
      }, 900);
    });

    fileInput.addEventListener("change", () => {
      clearPickerGuard();
      const f = fileInput.files?.[0];
      fileInput.value = "";
      if (!f) return;

      const snap = pendingAttachTarget;
      pendingAttachTarget = null;

      void (async () => {
        const book =
          this.activeBookForAttach ??
          (snap?.bookId ? this.repo.listBooks().find((b) => b.id === snap.bookId) ?? null : null);
        if (!book) return;

        try {
          this.markSelfMutation();
          const embed = await this.repo.saveAttachedImage(book, f);

          const liveEd =
            (snap?.editor && snap.editor.view.dom.isConnected ? snap.editor : null) ??
            (this.focusedEditor && this.focusedEditor.view.dom.isConnected ? this.focusedEditor : null) ??
            (this.lastFocusedEditor && this.lastFocusedEditor.view.dom.isConnected ? this.lastFocusedEditor : null);

          if (liveEd) {
            const doc = liveEd.getValue();
            const needLeadNewline = doc.length > 0 && !doc.endsWith("\n");
            liveEd.insertText(`${needLeadNewline ? "\n" : ""}${embed}\n`);
            this.focusedEditor = liveEd;
            this.lastFocusedEditor = liveEd;
            return;
          }

          // Fallback if editor DOM was recreated while iOS camera/photo picker was open
          const excerpts = await this.repo.listExcerpts(book);
          const targetRec = snap?.excerptId && snap.excerptId !== "__draft__"
            ? excerpts.find((ex) => ex.id === snap.excerptId) ?? null
            : null;

          if (targetRec) {
            const prev = targetRec.text.trimEnd();
            const nextText = prev ? `${prev}\n${embed}\n` : `${embed}\n`;
            this.markSelfMutation();
            await this.repo.updateExcerptBody(targetRec, nextText);
            this.pendingFocusExcerptId = targetRec.id;
            await this.render();
          } else {
            const curSettings = this.getSettings();
            const sharedBy = this.repo.isBookShared(book.folder.path)
              ? curSettings.memberName.trim()
              : "";
            this.markSelfMutation();
            const created = await this.repo.createExcerpt(book, {
              entryType: "excerpt",
              text: embed,
              page: "",
              chapter: "",
              tags: [],
              dogEared: false,
              by: sharedBy || undefined,
              byColor: sharedBy ? curSettings.memberColor : undefined,
            });
            this.pendingFocusExcerptId = created.id;
            await this.render();
          }
        } catch (err) {
          console.error(err);
          new Notice("画像の挿入に失敗しました");
        }
      })();
    });
    document.body.appendChild(fileInput);
    this.attachFileInputEl = fileInput;

    const getEd = (): LiveEditorHandle | null => this.focusedEditor ?? this.lastFocusedEditor;

    const addTool = (
      iconName: string,
      label: string,
      onPress: () => void,
      textFallback?: string
    ) => {
      const btn = pill.createEl("button", {
        type: "button",
        cls: "ab-mt-btn",
        attr: { "aria-label": label },
      });
      if (textFallback) {
        btn.setText(textFallback);
      } else {
        setIcon(btn, iconName);
      }
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onPress();
      });
    };

    // First button: Book Page OCR Scanner (leading icon on mobile toolbar!)
    addTool("scan-text", "ページをスキャン（OCR）", () => this.triggerOcrScan("editor"));

    // Exact Obsidian iOS toolbar order (all 20 buttons wired to active/lastFocused LiveEditor!)
    addTool("undo-2", "元に戻す", () => getEd()?.undo());
    addTool("redo-2", "やり直す", () => getEd()?.redo());
    addTool("brackets", "内部リンク", () => getEd()?.wrapSelection("[[", "]]"), "[ ]");
    addTool("file-text", "埋め込み", () => getEd()?.wrapSelection("![[", "]]"));
    addTool("tag", "タグ", () => getEd()?.insertText("#"));
    addTool("paperclip", "画像を挿入", () => {
      pendingAttachTarget = {
        editor: this.focusedEditor ?? this.lastFocusedEditor,
        bookId: this.activeBookForAttach?.id ?? this.selectedBookPath,
        excerptId: this.lastFocusedExcerptId,
      };
      this.isPickingFile = true;
      fileInput.click();
    });
    addTool("heading", "見出し", () => getEd()?.toggleLinePrefix("## "));
    addTool("bold", "太字", () => getEd()?.wrapSelection("**", "**"));
    addTool("italic", "斜体", () => getEd()?.wrapSelection("*", "*"));
    addTool("strikethrough", "取り消し線", () => getEd()?.wrapSelection("~~", "~~"));
    addTool("highlighter", "マーカー", () => getEd()?.wrapSelection("==", "=="));
    addTool("code-2", "コード", () => getEd()?.wrapSelection("`", "`"));
    addTool("quote", "引用", () => getEd()?.toggleLinePrefix("> "));
    addTool("percent", "コメント", () => getEd()?.wrapSelection("%%", "%%"));
    addTool("link", "リンク", () => getEd()?.wrapSelection("[", "]()"));
    addTool("list", "箇条書き", () => getEd()?.toggleLinePrefix("- "));
    addTool("list-ordered", "番号付きリスト", () => getEd()?.toggleLinePrefix("1. "));
    addTool("check-square", "チェックリスト", () => getEd()?.toggleLinePrefix("- [ ] "));
    addTool("indent-increase", "インデント増", () => getEd()?.toggleLinePrefix("  "));
    addTool("indent-decrease", "インデント減", () => getEd()?.unindentLine());

    // Separate round keyboard-dismiss button on the right (exact Obsidian iOS style)
    const dismissBtn = wrap.createEl("button", {
      type: "button",
      cls: "ab-mobile-kbd-dismiss",
      attr: { "aria-label": "キーボードを閉じる" },
    });
    setIcon(dismissBtn, "keyboard");
    dismissBtn.addEventListener("mousedown", (e) => e.preventDefault());
    dismissBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      (document.activeElement as HTMLElement | null)?.blur();
      wrap.setCssStyles({ display: "none" });
      this.contentEl.setCssStyles({ paddingBottom: "" });
      this.focusedEditor = null;
    });

    document.body.appendChild(wrap);
    this.mobileToolbarEl = wrap;

    const scrollFocusedAboveKeyboard = () => {
      const active = document.activeElement as HTMLElement | null;
      if (!active || !this.contentEl.contains(active)) return;
      const card = (active.closest(".ab-item, .ab-capture, .ab-book-header") as HTMLElement | null) ?? active;
      const vv = window.visualViewport;
      const visibleHeight = vv ? vv.height : window.innerHeight;
      const toolbarH = 60;
      const safeBottom = visibleHeight - toolbarH - 16;
      const rect = card.getBoundingClientRect();

      if (rect.bottom > safeBottom) {
        const delta = Math.min(rect.bottom - safeBottom + 20, Math.max(0, rect.top - 72));
        if (delta > 4) {
          this.contentEl.scrollBy({ top: delta, behavior: "smooth" });
        }
      }
    };

    const updateKeyboardLayout = () => {
      const vv = window.visualViewport;
      if (vv) {
        const vvDiff = Math.max(0, window.innerHeight - (vv.offsetTop + vv.height));
        if (vvDiff > 40) {
          // WebView was NOT resized by iOS; anchor just above the keyboard via bottom offset
          wrap.setCssStyles({ bottom: `${vvDiff + 8}px` });
        } else {
          // WebView WAS resized by Obsidian/Capacitor; sit cleanly at bottom of resized viewport
          wrap.setCssStyles({ bottom: "calc(var(--keyboard-height, 0px) + 8px)" });
        }
        if (wrap.style.display !== "none") {
          this.contentEl.setCssStyles({ paddingBottom: `${Math.max(vvDiff + 120, 260)}px` });
        }
      } else {
        wrap.setCssStyles({ bottom: "calc(var(--keyboard-height, 0px) + 8px)" });
      }
    };

    if (window.visualViewport) {
      const vv = window.visualViewport;
      vv.addEventListener("resize", updateKeyboardLayout);
      vv.addEventListener("scroll", updateKeyboardLayout);
      this.register(() => {
        vv.removeEventListener("resize", updateKeyboardLayout);
        vv.removeEventListener("scroll", updateKeyboardLayout);
      });
    }

    this.registerDomEvent(document, "focusin", (e) => {
      const target = e.target as HTMLElement | null;
      if (!target || !this.contentEl.contains(target)) return;
      if (target.closest(".cm-editor") || target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
        // Show full Markdown/OCR/Image pill ONLY when editing an excerpt/memo body;
        // for search boxes & plain inputs, show only the round keyboard-dismiss button!
        const isExcerptBody = Boolean(target.closest(".ab-cm-host .cm-editor"));
        pill.setCssStyles({ display: isExcerptBody ? "flex" : "none" });
        wrap.setCssStyles({ justifyContent: isExcerptBody ? "" : "flex-end" });
        wrap.setCssStyles({ display: "flex" });
        updateKeyboardLayout();
        window.setTimeout(updateKeyboardLayout, 150);
        window.setTimeout(() => {
          updateKeyboardLayout();
          scrollFocusedAboveKeyboard();
        }, 360);
      }
    });

    this.registerDomEvent(document, "focusout", () => {
      window.setTimeout(() => {
        const active = document.activeElement as HTMLElement | null;
        const stillEditing = Boolean(
          active &&
            this.contentEl.contains(active) &&
            (active.closest(".cm-editor") || active.tagName === "INPUT" || active.tagName === "TEXTAREA")
        );
        if (!stillEditing && !this.isPickingFile) {
          wrap.setCssStyles({ display: "none" });
          this.contentEl.setCssStyles({ paddingBottom: "" });
          this.focusedEditor = null;
        }
      }, 220);
    });
  }

  private attachFileDrag(el: HTMLElement, file: TFile): void {
    el.setAttr("draggable", "true");
    el.addEventListener("dragstart", (evt) => {
      const dm = (this.app as unknown as { dragManager?: DragManagerLike }).dragManager;
      if (dm?.onDragStart) {
        dm.onDragStart(evt, {
          type: "file",
          file,
          title: file.basename,
        });
      }
      evt.dataTransfer?.setData("text/plain", `[[${file.path}]]`);
    });
  }

  async openBook(bookPath: string | null): Promise<void> {
    if (!this.selectedBookPath && bookPath) {
      this.shelfScrollTop = this.contentEl.scrollTop;
    }
    this.selectedBookPath = bookPath;
    this.excerptQuery = "";
    await this.render();
  }

  /** OOUI "+": immediately create a blank book rectangle object in the shelf */
  async createBlankBookObject(): Promise<void> {
    const existingNames = new Set(this.repo.listBooks().map((b) => b.meta.title));
    let title = "無題の本";
    let idx = 2;
    while (existingNames.has(title)) {
      title = `無題の本 ${idx}`;
      idx++;
    }
    this.shelfScrollTop = 0;
    this.contentEl.scrollTop = 0;
    this.markSelfMutation();
    await this.repo.createBook({
      title,
      author: "",
      publisher: "",
      publishedYear: null,
      pageCount: null,
      isbn: "",
      cover: "",
      toc: "",
      tags: [],
      pinned: false,
    });
    await this.render();
  }

  async render(): Promise<void> {
    this.cleanupEditors();
    const container = this.contentEl;
    const wasShelf = container.hasClass("is-shelf");
    if (wasShelf && !this.selectedBookPath && container.scrollTop > 0) {
      this.shelfScrollTop = container.scrollTop;
    }
    container.empty();
    container.addClass("ab-root");
    await this.repo.refreshRelaySharedFolders();

    const books = this.repo.listBooks();
    if (this.selectedBookPath) {
      const activeBook = books.find((b) => b.id === this.selectedBookPath) ?? null;
      if (activeBook) {
        container.removeClass("is-shelf", "is-graph");
        container.addClass("is-detail");
        await this.renderBookDetail(container, activeBook);
        container.scrollTop = 0;
        this.maybeAutoOpenTutorial("detail");
        return;
      }
      this.selectedBookPath = null;
    }

    container.removeClass("is-detail", "is-graph");
    container.addClass("is-shelf");
    this.renderShelf(container, books);

    const targetScroll = this.shelfScrollTop;
    if (targetScroll > 0) {
      container.scrollTop = targetScroll;
      window.requestAnimationFrame(() => {
        if (!this.selectedBookPath) container.scrollTop = targetScroll;
        window.requestAnimationFrame(() => {
          if (!this.selectedBookPath) container.scrollTop = targetScroll;
        });
      });
    }
    this.maybeAutoOpenTutorial("shelf");
  }

  public startTutorial(scope?: TutorialScope, allowDontShowAgain = false): void {
    const resolvedScope: TutorialScope = scope ?? (this.selectedBookPath ? "detail" : "shelf");
    this.activeTutorial?.destroy();
    const steps = resolvedScope === "detail" ? DETAIL_TUTORIAL_STEPS : SHELF_TUTORIAL_STEPS;
    const tour = new InteractiveTutorial({
      rootEl: this.contentEl,
      steps,
      allowDontShowAgain,
      onFinish: (dontShowAgain) => {
        if (this.activeTutorial === tour) {
          this.activeTutorial = null;
        }
        if (dontShowAgain) {
          this.onDismissTutorial?.(resolvedScope);
        }
      },
    });
    this.activeTutorial = tour;
    tour.open();
  }

  public resetAutoTutorial(scope: TutorialScope): void {
    this.autoTutorialTriggered.delete(scope);
  }

  private maybeAutoOpenTutorial(scope: TutorialScope): void {
    if (this.activeTutorial) return;
    if (this.autoTutorialTriggered.has(scope)) return;
    const state = this.getSettings().tutorial;
    const dismissed = scope === "detail" ? Boolean(state?.detailDismissed) : Boolean(state?.shelfDismissed);
    if (dismissed) return;
    this.autoTutorialTriggered.add(scope);
    window.setTimeout(() => {
      if (!this.contentEl.isConnected) return;
      if (scope === "detail" && !this.selectedBookPath) return;
      if (scope === "shelf" && this.selectedBookPath) return;
      this.startTutorial(scope, true);
    }, 320);
  }

  private getShelfColOptions(): number[] {
    return Platform.isMobile ? [2, 3, 4, 5] : [3, 4, 5, 6, 7, 8];
  }

  private loadSavedShelfCols(): number {
    const key = Platform.isMobile ? "ab-shelf-cols-mobile" : "ab-shelf-cols-desktop";
    const opts = this.getShelfColOptions();
    const fallback = Platform.isMobile ? 3 : 5;
    try {
      const saved = Number.parseInt(window.localStorage.getItem(key) ?? "", 10);
      if (opts.includes(saved)) return saved;
    } catch {
      // ignore
    }
    return fallback;
  }

  private saveShelfCols(cols: number): void {
    const key = Platform.isMobile ? "ab-shelf-cols-mobile" : "ab-shelf-cols-desktop";
    try {
      window.localStorage.setItem(key, String(cols));
    } catch {
      // ignore
    }
  }

  private renderShelf(container: HTMLElement, books: BookRecord[]): void {
    this.shelfCols = this.loadSavedShelfCols();

    // Ultra-minimal shelf toolbar: search + sort + cols + scan + "+" + "?"
    const bar = container.createDiv({
      cls: "ab-shelf-bar-minimal",
      attr: { "data-tour": "shelf-tools" },
    });

    const searchWrap = bar.createDiv({
      cls: "ab-shelf-search-wrap",
      attr: { "data-tour": "shelf-search" },
    });
    const searchBox = searchWrap.createDiv({ cls: "ab-search-box" });
    setIcon(searchBox.createSpan({ cls: "ab-search-icon" }), "search");
    const searchInput = searchBox.createEl("input", {
      type: "search",
      placeholder: "検索",
      cls: "ab-ghost-input ab-shelf-search",
      value: this.shelfQuery,
    });
    const shelfSuggest = searchWrap.createDiv({ cls: "ab-suggest-menu ab-shelf-suggest" });
    shelfSuggest.setCssStyles({ display: "none" });

    const renderShelfSuggestions = () => {
      const q = searchInput.value.trim().toLowerCase();
      if (!q) {
        shelfSuggest.setCssStyles({ display: "none" });
        return;
      }
      const hits = books
        .filter((b) =>
          [b.meta.title, b.meta.author, b.meta.publisher, ...b.meta.tags]
            .join(" ")
            .toLowerCase()
            .includes(q)
        )
        .slice(0, 8);
      shelfSuggest.empty();
      if (hits.length === 0) {
        shelfSuggest.setCssStyles({ display: "none" });
        return;
      }
      for (const b of hits) {
        const item = shelfSuggest.createDiv({ cls: "ab-suggest-item" });
        const coverSrc = this.repo.resolveCoverSrc(b.meta.cover, b.indexFile.path, b.meta.isbn);
        if (coverSrc) {
          item.createEl("img", { cls: "ab-suggest-thumb", attr: { src: coverSrc, alt: "" } });
        } else {
          item.createDiv({ cls: "ab-suggest-thumb is-empty" });
        }
        const info = item.createDiv({ cls: "ab-suggest-info" });
        info.createDiv({ text: b.meta.title, cls: "ab-suggest-title" });
        if (b.meta.author) {
          info.createDiv({ text: b.meta.author, cls: "ab-suggest-sub" });
        }
        item.addEventListener("mousedown", (e) => e.preventDefault());
        item.addEventListener("click", () => {
          shelfSuggest.setCssStyles({ display: "none" });
          void this.openBook(b.id);
        });
      }
      shelfSuggest.setCssStyles({ display: "block" });
    };

    searchInput.addEventListener("focus", renderShelfSuggestions);
    searchInput.addEventListener("input", () => {
      this.shelfQuery = searchInput.value;
      renderShelfSuggestions();
      this.renderShelfGrid(gridWrap, books);
    });
    searchInput.addEventListener("blur", () => {
      window.setTimeout(() => {
        shelfSuggest.setCssStyles({ display: "none" });
      }, 160);
    });

    const right = bar.createDiv({ cls: "ab-shelf-tools" });

    const sortSelect = right.createEl("select", {
      cls: "ab-ghost-select",
      attr: { "data-tour": "shelf-sort" },
    });
    for (const [val, label] of BOOK_SORT_OPTIONS) {
      const opt = sortSelect.createEl("option", { value: val, text: label });
      if (val === this.shelfSort) opt.selected = true;
    }
    sortSelect.addEventListener("change", () => {
      this.shelfSort = sortSelect.value as BookSortKey;
      this.renderShelfGrid(gridWrap, books);
    });

    const colsSelect = right.createEl("select", {
      cls: "ab-ghost-select ab-cols-select",
      attr: { "aria-label": "横並びの冊数", "data-tour": "shelf-cols" },
    });
    for (const n of this.getShelfColOptions()) {
      const opt = colsSelect.createEl("option", { value: String(n), text: String(n) });
      if (n === this.shelfCols) opt.selected = true;
    }
    colsSelect.addEventListener("change", () => {
      const next = Number.parseInt(colsSelect.value, 10);
      if (Number.isFinite(next)) {
        this.shelfCols = next;
        this.saveShelfCols(next);
        this.renderShelfGrid(gridWrap, books);
      }
    });

    const joinShareBtn = right.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "招待コードから共有本に参加" },
    });
    setIcon(joinShareBtn, "user-plus");
    joinShareBtn.addEventListener("click", () => {
      new JoinSharedBookModal(
        this.app,
        this.syncEngine,
        this.getSettings,
        this.onSaveSettings,
        (bookPath) => {
          void this.openBook(bookPath);
        }
      ).open();
    });

    const scanAddBtn = right.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "ISBNスキャンで本を追加", "data-tour": "shelf-scan" },
    });
    setIcon(scanAddBtn, "scan-barcode");

    const addBtn = right.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "新しい本を追加", "data-tour": "shelf-add" },
    });
    setIcon(addBtn, "plus");
    addBtn.addEventListener("click", () => void this.createBlankBookObject());

    // Expandable inline ISBN barcode scanner drawer right below the shelf toolbar
    const shelfScannerDrawer = container.createDiv({ cls: "ab-shelf-scanner-drawer" });
    const shelfScannerVideo = shelfScannerDrawer.createEl("video", { cls: "ab-isbn-video" });

    let shelfScannerOpen = false;
    const closeShelfScanner = () => {
      shelfScannerOpen = false;
      shelfScannerDrawer.removeClass("is-open");
      scanAddBtn.removeClass("is-active");
      if (this.activeIsbnScanner) {
        this.activeIsbnScanner.stop();
        this.activeIsbnScanner = null;
      }
    };

    scanAddBtn.addEventListener("click", async () => {
      if (shelfScannerOpen) {
        closeShelfScanner();
        return;
      }
      shelfScannerOpen = true;
      shelfScannerDrawer.addClass("is-open");
      scanAddBtn.addClass("is-active");
      this.activeIsbnScanner = await startInlineIsbnScanner({
        videoEl: shelfScannerVideo,
        onStatus: (msg) => {
          if (
            msg.includes("許可されていません") ||
            msg.includes("見つかりません") ||
            msg.includes("起動できません") ||
            msg.includes("利用できません")
          ) {
            new Notice(msg);
            closeShelfScanner();
          }
        },
        onDetected: async (isbn) => {
          closeShelfScanner();
          this.shelfScrollTop = 0;
          this.contentEl.scrollTop = 0;

          // Immediately insert a book-shaped loading placeholder card at the #1 new-book slot
          let placeholderCard: HTMLElement | null = null;
          const shelfGrid = container.querySelector<HTMLElement>(".ab-grid");
          if (shelfGrid) {
            const cards = Array.from(shelfGrid.querySelectorAll<HTMLElement>(".ab-book"));
            const firstUnpinned = cards.find((el) => !el.querySelector(".ab-cover-pin-badge")) ?? null;
            const refCard = firstUnpinned ?? cards[0] ?? null;
            const refH = refCard ? parseFloat(refCard.style.height) || refCard.getBoundingClientRect().height : 150;
            const cardH = Math.max(110, Math.round(refH));
            const cardW = Math.round(cardH * (2 / 3));

            placeholderCard = document.createElement("div");
            placeholderCard.className = "ab-book is-loading-placeholder";
            placeholderCard.setCssStyles({ width: `${cardW}px` });
            placeholderCard.setCssStyles({ height: `${cardH}px` });
            const coverBox = placeholderCard.createDiv({ cls: "ab-cover is-loading-card" });
            const bar = coverBox.createDiv({ cls: "ab-loading-bar" });
            bar.createDiv({ cls: "ab-loading-bar-fill" });

            if (firstUnpinned) {
              shelfGrid.insertBefore(placeholderCard, firstUnpinned);
            } else {
              shelfGrid.prepend(placeholderCard);
            }
            placeholderCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }

          try {
            const res = await lookupBookByIsbn(isbn);
            const title = res?.title?.trim() || `ISBN ${isbn}`;
            this.markSelfMutation();
            const created = await this.repo.createBook({
              title,
              author: res?.author ?? "",
              publisher: res?.publisher ?? "",
              publishedYear: res?.publishedYear ?? null,
              pageCount: res?.pageCount ?? null,
              isbn: res?.isbn ?? isbn,
              cover: "",
              toc: res?.toc ?? "",
              tags: [],
              pinned: false,
            });
            if (res?.cover) {
              const localCover = await this.repo.downloadAndStoreCompressedCover(created, res.cover);
              created.meta.cover = localCover;
              this.markSelfMutation();
              await this.repo.updateBookMeta(created, { cover: localCover });
            }
            this.markSelfMutation();
            new Notice(`「${title}」を本棚に追加しました`);
            this.shelfScrollTop = 0;
            this.contentEl.scrollTop = 0;
            await this.render();
          } catch {
            placeholderCard?.remove();
            new Notice("書籍情報の取得に失敗しました");
          }
        },
      });
    });

    const gridWrap = container.createDiv({ cls: "ab-shelf-wrap" });
    this.renderShelfGrid(gridWrap, books);
  }

  private renderShelfGrid(container: HTMLElement, books: BookRecord[]): void {
    if (this.shelfResizeObserver) {
      this.shelfResizeObserver.disconnect();
      this.shelfResizeObserver = null;
    }
    if (this.shelfCoverObserver) {
      this.shelfCoverObserver.disconnect();
      this.shelfCoverObserver = null;
    }
    container.empty();

    const q = this.shelfQuery.trim().toLowerCase();
    const filtered = books.filter((b) => {
      if (!q) return true;
      return [b.meta.title, b.meta.author, b.meta.publisher, ...b.meta.tags]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });

    const compareText = (a: string, b: string) => {
      const at = a.trim();
      const bt = b.trim();
      if (!at && bt) return 1;
      if (at && !bt) return -1;
      return at.localeCompare(bt, "ja");
    };

    filtered.sort((a, b) => {
      if (a.meta.pinned !== b.meta.pinned) {
        return a.meta.pinned ? -1 : 1;
      }
      switch (this.shelfSort) {
        case "newest":
          return b.createdAt - a.createdAt;
        case "oldest":
          return a.createdAt - b.createdAt;
        case "tag":
          return compareText(a.meta.tags[0] ?? "", b.meta.tags[0] ?? "") || b.updatedAt - a.updatedAt;
        case "author":
          return compareText(a.meta.author, b.meta.author) || compareText(a.meta.title, b.meta.title);
        case "publisher":
          return compareText(a.meta.publisher, b.meta.publisher) || compareText(a.meta.title, b.meta.title);
        case "updated":
          return b.updatedAt - a.updatedAt;
        case "normal":
        default: {
          if (a.shelfOrder !== null && b.shelfOrder !== null && a.shelfOrder !== b.shelfOrder) {
            return a.shelfOrder - b.shelfOrder;
          }
          // Regulation: any brand-new book without indexed shelfOrder yet ALWAYS goes to the front, never the back
          if (a.shelfOrder === null && b.shelfOrder !== null) return -1;
          if (a.shelfOrder !== null && b.shelfOrder === null) return 1;
          return b.createdAt - a.createdAt;
        }
      }
    });

    if (filtered.length === 0) {
      const empty = container.createDiv({ cls: "ab-empty" });
      empty.createEl("p", {
        text: books.length === 0 ? "右上の + で本を追加できます" : "一致する本がありません",
      });
      return;
    }

    const cols = this.shelfCols;
    const grid = container.createDiv({ cls: "ab-grid" });
    grid.setCssStyles({ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` });

    const cardRatios = new Map<HTMLElement, number>();
    let cachedCellW = 0;
    let cachedTargetH = 150;

    const computeMetrics = (): boolean => {
      const w = grid.clientWidth;
      if (w <= 0) return false;
      const colGap = Platform.isMobile ? 12 : 20;
      cachedCellW = Math.max(40, (w - colGap * (cols - 1)) / cols);
      cachedTargetH = Math.max(68, Math.round(cachedCellW * 1.36));
      return true;
    };

    // O(1) single-card sizing — never thrash all 100+ cards when one cover finishes loading!
    const applyCardSize = (cardEl: HTMLElement) => {
      if (cachedCellW <= 0) return;
      const ratio = cardRatios.get(cardEl) ?? 2 / 3;
      let cardW = Math.round(cachedTargetH * ratio);
      let cardH = cachedTargetH;
      if (cardW > cachedCellW) {
        cardW = Math.floor(cachedCellW);
        cardH = Math.max(40, Math.round(cardW / ratio));
      }
      cardEl.setCssStyles({ width: `${cardW}px` });
      cardEl.setCssStyles({ height: `${cardH}px` });
    };

    const syncGridGeometry = () => {
      if (!computeMetrics()) return;
      const cards = Array.from(grid.querySelectorAll<HTMLElement>(":scope > .ab-book"));
      for (const cardEl of cards) {
        applyCardSize(cardEl);
      }
    };

    const syncEdgeAlignment = () => {
      const cards = Array.from(grid.querySelectorAll<HTMLElement>(":scope > .ab-book"));
      cards.forEach((cardEl, idx) => {
        const colIdx = idx % cols;
        if (colIdx === 0) {
          cardEl.setCssStyles({ justifySelf: "start" });
        } else if (colIdx === cols - 1) {
          cardEl.setCssStyles({ justifySelf: "end" });
        } else {
          cardEl.setCssStyles({ justifySelf: "center" });
        }
      });
    };

    computeMetrics();

    // Viewport-driven lazy cover mounting: even with 5,000+ books, only visible covers decode!
    const eagerCoverLimit = Math.max(36, cols * 7);
    const pendingLazyCards = new Map<HTMLElement, () => void>();
    if (typeof IntersectionObserver !== "undefined" && filtered.length > eagerCoverLimit) {
      this.shelfCoverObserver = new IntersectionObserver(
        (entries, obs) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target as HTMLElement;
            const mount = pendingLazyCards.get(el);
            if (mount) {
              pendingLazyCards.delete(el);
              obs.unobserve(el);
              mount();
            }
          }
        },
        {
          root: this.contentEl,
          rootMargin: "600px 0px",
        }
      );
    }

    for (let idx = 0; idx < filtered.length; idx++) {
      const book = filtered[idx];
      const card = grid.createDiv({
        cls: book.meta.pinned ? "ab-book is-pinned" : "ab-book",
        attr: {
          "data-id": book.id,
          title: book.meta.title,
        },
      });
      const colIdx = idx % cols;
      card.setCssStyles({ justifySelf: colIdx === 0 ? "start" : colIdx === cols - 1 ? "end" : "center" });

      const coverBox = card.createDiv({ cls: "ab-cover" });
      const coverSrc = this.repo.resolveCoverSrc(book.meta.cover, book.indexFile.path, book.meta.isbn);
      const initialRatio = (coverSrc && this.coverRatioCache.get(coverSrc)) || 2 / 3;
      cardRatios.set(card, initialRatio);
      applyCardSize(card);

      if (coverSrc) {
        const mountCoverImg = () => {
          if (!coverBox.isConnected || coverBox.querySelector("img")) return;
          const img = coverBox.createEl("img", {
            cls: "ab-cover-img",
            attr: {
              src: coverSrc,
              alt: book.meta.title,
              decoding: "async",
              draggable: "false",
            },
          });
          const applyNaturalRatio = () => {
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              const r = Math.max(0.45, Math.min(1.5, img.naturalWidth / img.naturalHeight));
              this.coverRatioCache.set(coverSrc, r);
              if (Math.abs((cardRatios.get(card) ?? 0) - r) > 0.01) {
                cardRatios.set(card, r);
                applyCardSize(card);
              }
            }
          };
          if (img.complete && img.naturalWidth > 0) {
            applyNaturalRatio();
          } else {
            img.addEventListener("load", applyNaturalRatio, { once: true });
          }
          img.addEventListener(
            "error",
            () => {
              img.remove();
              coverBox.addClass("is-fallback");
              cardRatios.set(card, 2 / 3);
              this.renderFallbackCover(coverBox, book);
              applyCardSize(card);
            },
            { once: true }
          );
        };

        if (idx < eagerCoverLimit || !this.shelfCoverObserver) {
          mountCoverImg();
        } else {
          pendingLazyCards.set(card, mountCoverImg);
          this.shelfCoverObserver.observe(card);
        }
      } else {
        coverBox.addClass("is-fallback");
        this.renderFallbackCover(coverBox, book);
        this.hydrateMissingCoverFromIsbn(book, (hydratedSrc) => {
          if (!coverBox.isConnected) return;
          coverBox.empty();
          coverBox.removeClass("is-fallback");
          const img = coverBox.createEl("img", {
            cls: "ab-cover-img",
            attr: {
              src: hydratedSrc,
              alt: book.meta.title,
              loading: "lazy",
              decoding: "async",
              draggable: "false",
            },
          });
          img.addEventListener(
            "load",
            () => {
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                const r = Math.max(0.45, Math.min(1.5, img.naturalWidth / img.naturalHeight));
                this.coverRatioCache.set(hydratedSrc, r);
                cardRatios.set(card, r);
                applyCardSize(card);
              }
            },
            { once: true }
          );
        });
      }

      if (book.meta.pinned) {
        const pinBadge = card.createDiv({
          cls: "ab-cover-pin-badge",
          attr: { "aria-label": "ピン留め中" },
        });
        setIcon(pinBadge, "pin");
      }

      if (this.repo.isBookShared(book.folder.path)) {
        const nativeSt = this.syncEngine.getStatusForBook(book.folder.path);
        const isLive = Boolean(nativeSt && nativeSt.onlinePeers.length > 0);
        const sharedBadge = card.createDiv({
          cls: `ab-cover-shared-badge${isLive ? " is-live" : ""}`,
          attr: { "aria-label": isLive ? "リアルタイム共有・オンライン接続中" : "リアルタイム共有中" },
        });
        setIcon(sharedBadge, "users");
      }

      card.addEventListener("click", () => void this.openBook(book.id));
    }

    if (cachedCellW <= 0) {
      window.requestAnimationFrame(syncGridGeometry);
    }
    if (typeof ResizeObserver !== "undefined") {
      let resizeRaf = 0;
      this.shelfResizeObserver = new ResizeObserver(() => {
        if (resizeRaf) return;
        resizeRaf = window.requestAnimationFrame(() => {
          resizeRaf = 0;
          syncGridGeometry();
        });
      });
      this.shelfResizeObserver.observe(grid);
    }

    if (this.shelfSort === "normal") {
      attachSmoothGridReorder({
        container: grid,
        itemSelector: ".ab-book:not(.is-pinned)",
        getItemId: (el) => el.dataset.id ?? "",
        onReorder: () => {
          syncEdgeAlignment();
          syncGridGeometry();
          const allOrderedIds = Array.from(grid.querySelectorAll<HTMLElement>(":scope > .ab-book"))
            .map((el) => el.dataset.id ?? "")
            .filter(Boolean);
          this.markSelfMutation();
          void this.repo.saveBookOrder(books, allOrderedIds);
        },
      });
    }
  }

  /**
   * Auto-hydrate a missing local cover image from ISBN into `Books/.covers/<isbn>.jpg`
   * (OUTSIDE any Relay-shared book folder so Relay free tier never deletes or conflicts with it!).
   */
  private hydrateMissingCoverFromIsbn(book: BookRecord, onReady: (src: string) => void): void {
    const normIsbn = normalizeIsbn(book.meta.isbn);
    if (!isValidIsbn(normIsbn)) return;
    if (this.hydratedCoverBooks.has(book.id)) return;
    const isMissingLocalCover =
      Boolean(book.meta.cover.trim()) || this.repo.isBookRelayShared(book.folder.path);
    if (!isMissingLocalCover) return;

    this.hydratedCoverBooks.add(book.id);
    void (async () => {
      try {
        const res = await lookupBookByIsbn(normIsbn);
        if (!res?.cover) return;
        const cachedSrc = await this.repo.downloadCoverToLocalCache(normIsbn, res.cover);
        if (cachedSrc) onReady(cachedSrc);
      } catch {
        // ignore network errors silently
      }
    })();
  }

  private renderFallbackCover(parent: HTMLElement, book: BookRecord): void {
    const fallback = parent.createDiv({ cls: "ab-cover-fallback" });
    fallback.createDiv({ text: book.meta.title, cls: "ab-cover-fallback-title" });
    if (book.meta.author) {
      fallback.createDiv({ text: book.meta.author, cls: "ab-cover-fallback-author" });
    }
  }

  private async renderBookDetail(container: HTMLElement, book: BookRecord): Promise<void> {
    this.activeBookForAttach = book;
    const excerpts = await this.repo.listExcerpts(book);

    const nav = container.createDiv({ cls: "ab-detail-nav" });
    const backBtn = nav.createEl("button", {
      cls: "clickable-icon ab-back-btn",
      attr: { "data-tour": "detail-back" },
    });
    setIcon(backBtn.createSpan(), "arrow-left");
    backBtn.createSpan({ text: "戻る" });
    backBtn.addEventListener("click", () => void this.openBook(null));

    const navRight = nav.createDiv({ cls: "ab-nav-actions" });

    const pinBtn = navRight.createEl("button", {
      cls: `clickable-icon ab-pin-toggle${book.meta.pinned ? " is-active" : ""}`,
      attr: {
        "aria-label": book.meta.pinned
          ? "ピン留め中（タップで解除）"
          : "本棚の先頭にピン留め",
        "data-tour": "detail-pin",
      },
    });
    setIcon(pinBtn, "pin");
    pinBtn.addEventListener("click", async () => {
      const nextPinned = !Boolean(book.meta.pinned);
      book.meta.pinned = nextPinned;
      pinBtn.toggleClass("is-active", nextPinned);
      pinBtn.setAttribute(
        "aria-label",
        nextPinned ? "ピン留め中（タップで解除）" : "本棚の先頭にピン留め"
      );
      this.markSelfMutation();
      await this.repo.updateBookMeta(book, { pinned: nextPinned });
      new Notice(nextPinned ? "本棚の先頭にピン留めしました" : "ピン留めを解除しました");
    });

    const scanBtn = navRight.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "ページをスキャン（OCR）", "data-tour": "detail-ocr" },
    });
    setIcon(scanBtn, "scan-text");
    scanBtn.addEventListener("click", () => this.triggerOcrScan("new-card"));

    const shareBtn = navRight.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-share-trigger",
      attr: {
        "aria-label": "この本をリアルタイム共有",
        "data-tour": "detail-share",
      },
    });
    this.detailShareBtnEl = shareBtn;
    this.renderShareButtonContent(shareBtn, book.folder.path);
    shareBtn.addEventListener("click", () => {
      new BookShareModal(
        this.app,
        book,
        this.syncEngine,
        this.getSettings,
        this.onSaveSettings,
        () => {
          if (this.detailShareBtnEl && this.detailShareBtnEl.isConnected) {
            this.renderShareButtonContent(this.detailShareBtnEl, book.folder.path);
          }
        }
      ).open();
    });

    const canvasBtn = navRight.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "この本のCanvasを開く", "data-tour": "detail-canvas" },
    });
    setIcon(canvasBtn, "layout-dashboard");
    canvasBtn.addEventListener("click", async () => {
      const canvasFile = await this.repo.openOrCreateBookCanvas(book);
      await this.app.workspace.getLeaf("tab").openFile(canvasFile);
    });

    const deleteBookBtn = navRight.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "この本を削除", "data-tour": "detail-delete" },
    });
    setIcon(deleteBookBtn, "trash-2");
    deleteBookBtn.addEventListener("click", async () => {
      const ok = await confirmDeleteModal(
        this.app,
        "本を削除",
        `「${book.meta.title}」と中の抜書きをすべてゴミ箱に移動しますか？`
      );
      if (!ok) return;
      this.markSelfMutation();
      await this.repo.deleteBook(book);
      new Notice(`「${book.meta.title}」をゴミ箱に移動しました`);
      await this.openBook(null);
    });

    // Book Header (tap cover thumbnail to choose & 4-corner perspective crop cover photo!)
    const header = container.createDiv({ cls: "ab-book-header" });
    const thumb = header.createDiv({
      cls: "ab-book-thumb is-editable",
      attr: { title: "タップして書影を設定 / ドラッグでCanvasへ", "data-tour": "detail-cover" },
    });
    this.attachFileDrag(thumb, book.indexFile);

    const renderThumbContent = () => {
      thumb.empty();
      thumb.removeClass("is-fallback");
      const coverSrc = this.repo.resolveCoverSrc(book.meta.cover, book.indexFile.path, book.meta.isbn);
      if (coverSrc) {
        thumb.setCssStyles({ width: "64px" });
        const img = thumb.createEl("img", { attr: { src: coverSrc, alt: book.meta.title } });
        const syncThumbWidth = () => {
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const ratio = img.naturalWidth / img.naturalHeight;
            const w = Math.max(44, Math.min(116, Math.round(94 * ratio)));
            thumb.setCssStyles({ width: `${w}px` });
          }
        };
        if (img.complete && img.naturalWidth > 0) {
          syncThumbWidth();
        } else {
          img.addEventListener("load", syncThumbWidth);
        }
        img.addEventListener("error", () => {
          img.remove();
          thumb.addClass("is-fallback");
          thumb.setCssStyles({ width: "64px" });
          this.renderFallbackCover(thumb, book);
        });
      } else {
        thumb.addClass("is-fallback");
        thumb.setCssStyles({ width: "64px" });
        this.renderFallbackCover(thumb, book);
        this.hydrateMissingCoverFromIsbn(book, () => {
          if (thumb.isConnected) renderThumbContent();
        });
      }
    };
    renderThumbContent();

    const openCoverCropper = (source: Blob) => {
      new CoverCropModal(this.app, {
        source,
        onConfirm: async (blob) => {
          this.markSelfMutation();
          const savedPath = await this.repo.saveBookCoverBlob(book, blob);
          book.meta.cover = savedPath;
          await this.repo.updateBookMeta(book, { cover: savedPath });
          renderThumbContent();
          new Notice("書影を登録しました");
        },
      }).open();
    };

    const loadExistingCoverBlob = async (): Promise<Blob | null> => {
      const raw = book.meta.cover.trim();
      if (!raw) return null;
      try {
        if (/^https?:\/\//i.test(raw)) {
          const res = await requestUrl({ url: raw, method: "GET", throw: false });
          if (res.status >= 200 && res.status < 300 && res.arrayBuffer.byteLength > 0) {
            const ct = res.headers["content-type"] || res.headers["Content-Type"] || "image/jpeg";
            return new Blob([res.arrayBuffer], { type: ct });
          }
          return null;
        }
        const cleaned = raw.replace(/^!?\[\[|\]\]$/g, "").split("|")[0].trim();
        const file = this.app.metadataCache.getFirstLinkpathDest(cleaned, book.indexFile.path);
        if (file instanceof TFile) {
          const buf = await this.app.vault.readBinary(file);
          return new Blob([buf], { type: "image/jpeg" });
        }
      } catch {
        // fallback to picking a new file
      }
      return null;
    };

    const coverFileInput = document.createElement("input");
    coverFileInput.type = "file";
    coverFileInput.accept = "image/*";
    coverFileInput.setCssStyles({ display: "none" });
    container.appendChild(coverFileInput);
    coverFileInput.addEventListener("change", () => {
      this.isPickingFile = false;
      const f = coverFileInput.files?.[0];
      coverFileInput.value = "";
      if (!f) return;
      openCoverCropper(f);
    });
    thumb.addEventListener("click", async () => {
      if (book.meta.cover.trim()) {
        const existingBlob = await loadExistingCoverBlob();
        if (existingBlob) {
          openCoverCropper(existingBlob);
          return;
        }
      }
      this.isPickingFile = true;
      coverFileInput.click();
    });

    const hmeta = header.createDiv({
      cls: "ab-book-header-meta",
      attr: { "data-tour": "detail-meta" },
    });

    let metaSaveTimer: number | null = null;
    const scheduleMetaSave = (patch: Partial<BookRecord["meta"]>) => {
      Object.assign(book.meta, patch);
      if (metaSaveTimer !== null) window.clearTimeout(metaSaveTimer);
      metaSaveTimer = window.setTimeout(() => {
        metaSaveTimer = null;
        this.markSelfMutation();
        void this.repo.updateBookMeta(book, book.meta).then(() => {
          this.selectedBookPath = book.id;
        });
      }, 450);
    };

    // Inline ISBN field ABOVE title + right-edge camera button that expands pure camera viewfinder!
    const isbnWrap = hmeta.createDiv({ cls: "ab-isbn-wrap" });
    const isbnRow = isbnWrap.createDiv({ cls: "ab-isbn-row" });
    const isbnInput = isbnRow.createEl("input", {
      type: "text",
      cls: "ab-isbn-input",
      value: book.meta.isbn,
      placeholder: "ISBN",
      attr: { inputmode: "numeric", autocomplete: "off" },
    });
    const isbnCamBtn = isbnRow.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-isbn-cam-btn",
      attr: { "aria-label": "ISBNバーコードをスキャン" },
    });
    setIcon(isbnCamBtn, "scan-barcode");

    const scannerDrawer = isbnWrap.createDiv({ cls: "ab-isbn-scanner-drawer" });
    const scannerVideo = scannerDrawer.createEl("video", { cls: "ab-isbn-video" });

    let scannerOpen = false;
    let isLookingUp = false;
    let lastLookedUpIsbn = normalizeIsbn(book.meta.isbn);

    const closeScanner = () => {
      scannerOpen = false;
      scannerDrawer.removeClass("is-open");
      isbnCamBtn.removeClass("is-active");
      if (this.activeIsbnScanner) {
        this.activeIsbnScanner.stop();
        this.activeIsbnScanner = null;
      }
    };

    const titleInput = hmeta.createEl("input", {
      type: "text",
      cls: "ab-book-h1-input",
      value: book.meta.title,
      placeholder: "タイトル",
    });
    titleInput.addEventListener("input", () => scheduleMetaSave({ title: titleInput.value }));

    const metaLine = hmeta.createDiv({ cls: "ab-book-meta-edit" });
    const makeMetaField = (
      value: string,
      placeholder: string,
      extraCls: string,
      onChange: (v: string) => void
    ) => {
      const inp = metaLine.createEl("input", {
        type: "text",
        cls: `ab-meta-inline ${extraCls}`,
        value,
        placeholder,
      });
      inp.addEventListener("input", () => {
        onChange(inp.value);
        syncCjkInputWidth(inp, placeholder);
      });
      syncCjkInputWidth(inp, placeholder);
      return inp;
    };
    const addSep = () => metaLine.createSpan({ text: "·", cls: "ab-meta-sep" });

    const authorInput = makeMetaField(book.meta.author, "著者", "ab-meta-shrink", (v) =>
      scheduleMetaSave({ author: v })
    );
    addSep();
    const publisherInput = makeMetaField(book.meta.publisher, "出版社", "ab-meta-shrink", (v) =>
      scheduleMetaSave({ publisher: v })
    );
    addSep();
    const yearInput = makeMetaField(
      book.meta.publishedYear ? String(book.meta.publishedYear) : "",
      "出版年",
      "ab-meta-fixed",
      (v) => {
        const n = Number.parseInt(v, 10);
        scheduleMetaSave({ publishedYear: Number.isFinite(n) ? n : null });
      }
    );
    addSep();
    const pagesWrap = metaLine.createSpan({ cls: "ab-meta-pages-wrap" });
    const pagesInput = pagesWrap.createEl("input", {
      type: "text",
      cls: "ab-meta-inline ab-meta-fixed",
      value: book.meta.pageCount ? String(book.meta.pageCount) : "",
      placeholder: "頁数",
    });
    pagesInput.addEventListener("input", () => {
      const n = Number.parseInt(pagesInput.value, 10);
      scheduleMetaSave({ pageCount: Number.isFinite(n) ? n : null });
      syncCjkInputWidth(pagesInput, "頁数");
    });
    syncCjkInputWidth(pagesInput, "頁数");
    pagesWrap.createSpan({ text: "p", cls: "ab-meta-unit" });

    const tagEditorHost = hmeta.createDiv({ cls: "ab-book-tags-editor" });
    const tagEd = createLiveMarkdownEditor({
      parent: tagEditorHost,
      value: book.meta.tags.map((t) => `#${t}`).join(" "),
      placeholderText: "#タグ",
      onChange: (val) => {
        scheduleMetaSave({ tags: extractInlineTags(val) });
      },
    });
    tagEditorHost.addEventListener("focusin", () => {
      this.focusedEditor = tagEd;
      this.lastFocusedEditor = tagEd;
    });
    this.activeEditors.push(tagEd);

    // Collapsible Table of Contents (目次) accordion directly below book header
    const tocAccordion = container.createDiv({ cls: "ab-toc-accordion" });
    const tocToggle = tocAccordion.createEl("button", {
      type: "button",
      cls: "ab-toc-toggle",
      attr: { "aria-expanded": "false" },
    });
    const tocChevron = tocToggle.createSpan({ cls: "ab-toc-chevron" });
    setIcon(tocChevron, "chevron-right");
    tocToggle.createSpan({ text: "目次", cls: "ab-toc-label" });

    const tocBody = tocAccordion.createDiv({ cls: "ab-toc-body" });
    const tocTextarea = tocBody.createEl("textarea", {
      cls: "ab-toc-editor",
      placeholder: "目次を入力…",
    });
    tocTextarea.value = book.meta.toc || "";
    const autoSizeToc = () => {
      tocTextarea.setCssStyles({ height: "auto" });
      tocTextarea.setCssStyles({ height: `${Math.max(72, tocTextarea.scrollHeight)}px` });
    };
    tocTextarea.addEventListener("input", () => {
      autoSizeToc();
      scheduleMetaSave({ toc: tocTextarea.value });
    });

    tocToggle.addEventListener("click", () => {
      const nextOpen = !tocAccordion.hasClass("is-open");
      tocAccordion.toggleClass("is-open", nextOpen);
      tocToggle.setAttr("aria-expanded", String(nextOpen));
      if (nextOpen) {
        window.requestAnimationFrame(autoSizeToc);
      }
    });

    // Multi-API ISBN lookup wired directly into all inline fields, cover thumbnail, and TOC!
    const runIsbnLookup = async (rawIsbn: string, forceOverwrite = false) => {
      const norm = normalizeIsbn(rawIsbn);
      if (!isValidIsbn(norm) || isLookingUp) return;
      isLookingUp = true;
      lastLookedUpIsbn = norm;
      isbnInput.value = norm;
      isbnRow.addClass("is-loading");
      try {
        const res = await lookupBookByIsbn(norm);
        if (!res) {
          new Notice("ISBNから書籍情報が見つかりませんでした");
          return;
        }
        const patch: Partial<BookRecord["meta"]> = { isbn: res.isbn };
        if (res.title && (forceOverwrite || !book.meta.title || book.meta.title.startsWith("無題の本"))) {
          patch.title = res.title;
          titleInput.value = res.title;
        }
        if (res.author) {
          patch.author = res.author;
          authorInput.value = res.author;
          syncCjkInputWidth(authorInput, "著者");
        }
        if (res.publisher) {
          patch.publisher = res.publisher;
          publisherInput.value = res.publisher;
          syncCjkInputWidth(publisherInput, "出版社");
        }
        if (res.publishedYear) {
          patch.publishedYear = res.publishedYear;
          yearInput.value = String(res.publishedYear);
          syncCjkInputWidth(yearInput, "出版年");
        }
        if (res.pageCount) {
          patch.pageCount = res.pageCount;
          pagesInput.value = String(res.pageCount);
          syncCjkInputWidth(pagesInput, "頁数");
        }
        if (res.toc && (forceOverwrite || !book.meta.toc.trim())) {
          patch.toc = res.toc;
          tocTextarea.value = res.toc;
          if (tocAccordion.hasClass("is-open")) autoSizeToc();
        }

        // 1. Update title/meta FIRST so folder rename (e.g. 無題の本 -> 実タイトル) finishes before saving cover.jpg!
        Object.assign(book.meta, patch);
        this.markSelfMutation();
        await this.repo.updateBookMeta(book, book.meta);
        this.selectedBookPath = book.id;

        // 2. Now download & store compressed cover into the final renamed book folder
        if (res.cover && (forceOverwrite || !book.meta.cover)) {
          const localCover = await this.repo.downloadAndStoreCompressedCover(book, res.cover);
          if (localCover) {
            book.meta.cover = localCover;
            this.markSelfMutation();
            await this.repo.updateBookMeta(book, { cover: localCover });
          }
        }

        renderThumbContent();
        new Notice(
          res.toc
            ? `書籍情報・目次を取得しました（${res.sources.join(" / ")}）`
            : `書籍情報を取得しました（${res.sources.join(" / ")}）`
        );
      } finally {
        isLookingUp = false;
        isbnRow.removeClass("is-loading");
      }
    };

    isbnInput.addEventListener("input", () => {
      const val = isbnInput.value.trim();
      scheduleMetaSave({ isbn: val });
      const norm = normalizeIsbn(val);
      if (norm.length === 13 && (norm.startsWith("978") || norm.startsWith("979")) && norm !== lastLookedUpIsbn) {
        void runIsbnLookup(norm, true);
      }
    });
    const commitIsbnLookup = () => {
      const norm = normalizeIsbn(isbnInput.value);
      if (isValidIsbn(norm) && norm !== lastLookedUpIsbn) {
        void runIsbnLookup(norm, true);
      }
    };
    isbnInput.addEventListener("change", commitIsbnLookup);
    isbnInput.addEventListener("blur", commitIsbnLookup);
    isbnInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void runIsbnLookup(isbnInput.value, true);
      }
    });

    isbnCamBtn.addEventListener("click", async () => {
      if (scannerOpen) {
        closeScanner();
        return;
      }
      scannerOpen = true;
      scannerDrawer.addClass("is-open");
      isbnCamBtn.addClass("is-active");
      this.activeIsbnScanner = await startInlineIsbnScanner({
        videoEl: scannerVideo,
        onStatus: (msg) => {
          if (msg.includes("許可されていません") || msg.includes("見つかりません") || msg.includes("起動できません") || msg.includes("利用できません")) {
            new Notice(msg);
            closeScanner();
          }
        },
        onDetected: (isbn) => {
          closeScanner();
          isbnInput.value = isbn;
          scheduleMetaSave({ isbn });
          void runIsbnLookup(isbn, true);
        },
      });
    });

    // Search & sort bar placed ABOVE new excerpt capture (same layout as Bookshelf, no filter tabs)
    const searchBar = container.createDiv({
      cls: "ab-detail-search-bar",
      attr: { "data-tour": "detail-excerpt-tools" },
    });
    const searchBox = searchBar.createDiv({ cls: "ab-search-box" });
    setIcon(searchBox.createSpan({ cls: "ab-search-icon" }), "search");
    const qInput = searchBox.createEl("input", {
      type: "search",
      placeholder: "この本の中を検索",
      cls: "ab-ghost-input ab-shelf-search",
      value: this.excerptQuery,
    });
    qInput.addEventListener("input", () => {
      this.excerptQuery = qInput.value;
      this.renderExcerptStream(streamWrap, book, excerpts);
    });

    const sortSel = searchBar.createEl("select", { cls: "ab-ghost-select" });
    for (const [val, label] of EXCERPT_SORT_OPTIONS) {
      const opt = sortSel.createEl("option", { value: val, text: label });
      if (val === this.excerptSort) opt.selected = true;
    }
    sortSel.addEventListener("change", () => {
      this.excerptSort = sortSel.value as ExcerptSortKey;
      this.renderExcerptStream(streamWrap, book, excerpts);
    });

    // Centered "+" button above the topmost excerpt card
    const addRow = container.createDiv({ cls: "ab-add-excerpt-row" });
    const addBtn = addRow.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-add-excerpt-btn",
      attr: { "aria-label": "抜書きを追加", "data-tour": "detail-add-excerpt" },
    });
    setIcon(addBtn, "plus");

    const streamWrap = container.createDiv({ cls: "ab-stream" });
    this.renderExcerptStream(streamWrap, book, excerpts);

    addBtn.addEventListener("click", () => {
      // If an empty unsaved draft card is already open at the top, just focus it
      const existingDraft = streamWrap.querySelector(".ab-item.is-draft-empty .cm-content") as HTMLElement | null;
      if (existingDraft) {
        existingDraft.focus();
        return;
      }
      this.spawnDraftExcerptCard(streamWrap, book, excerpts);
    });
  }

  private spawnDraftExcerptCard(
    streamWrap: HTMLElement,
    book: BookRecord,
    excerpts: ExcerptRecord[]
  ): void {
    // Remove empty state notice if present
    streamWrap.querySelector(".ab-empty")?.remove();

    let savedRecord: ExcerptRecord | null = null;
    let creatingPromise: Promise<ExcerptRecord> | null = null;
    let currentType: EntryType = "excerpt";
    let currentDogEared = false;
    let currentPage = "";
    // Auto-inherit the chapter from the most recent excerpt in this book
    const latestWithChapter = [...excerpts]
      .sort((a, b) => b.createdAt - a.createdAt)
      .find((e) => e.chapter.trim().length > 0);
    let currentChapter = latestWithChapter?.chapter.trim() ?? "";
    let pendingBody = "";
    let saveTimer: number | null = null;
    let blurHideTimer: number | null = null;
    let discarded = false;

    const row = document.createElement("div");
    row.className = "ab-item is-focused is-draft-empty";
    streamWrap.prepend(row);

    const dogCorner = row.createEl("button", {
      type: "button",
      cls: "ab-dogear-corner",
      attr: {
        "aria-label": "ドッグイヤー",
        "aria-pressed": "false",
      },
    });
    dogCorner.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      dogCorner.blur();
      currentDogEared = !row.hasClass("is-dogeared");
      row.toggleClass("is-dogeared", currentDogEared);
      dogCorner.setAttr("aria-pressed", String(currentDogEared));
      if (savedRecord) {
        savedRecord.dogEared = currentDogEared;
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(savedRecord, { dogEared: currentDogEared });
      }
    });

    const metaRow = row.createDiv({ cls: "ab-item-meta" });

    metaRow.createSpan({
      cls: "ab-drag-handle ab-reorder-handle",
      text: "⋮⋮",
      attr: { "aria-label": "上下にドラッグして並び替え" },
    });

    const typeBtn = metaRow.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-type-icon-btn",
    });
    setIcon(typeBtn, "pen-line");
    const syncTypeIcon = () => {
      typeBtn.setAttr(
        "aria-label",
        currentType === "memo" ? "メモ（タップで抜書きに戻す）" : "メモにする"
      );
      typeBtn.toggleClass("is-memo", currentType === "memo");
    };
    syncTypeIcon();
    typeBtn.addEventListener("mousedown", (e) => e.preventDefault());
    typeBtn.addEventListener("click", async () => {
      currentType = currentType === "excerpt" ? "memo" : "excerpt";
      syncTypeIcon();
      if (savedRecord) {
        savedRecord.entryType = currentType;
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(savedRecord, { entryType: currentType });
      }
    });

    const pageWrap = metaRow.createDiv({ cls: "ab-page-field" });
    const pagePrefix = pageWrap.createSpan({ text: "p.", cls: "ab-page-prefix" });
    const pageInput = pageWrap.createEl("input", {
      type: "text",
      placeholder: "p.",
      cls: "ab-inline-field ab-inline-page",
    });
    const syncDraftPagePrefix = () => {
      const cleaned = pageInput.value.replace(/^[pP]\.?\s*/, "");
      if (cleaned !== pageInput.value) pageInput.value = cleaned;
      currentPage = cleaned;
      pagePrefix.toggleClass("is-visible", cleaned.trim().length > 0);
    };
    syncDraftPagePrefix();
    pageInput.addEventListener("input", syncDraftPagePrefix);
    pageInput.addEventListener("change", async () => {
      syncDraftPagePrefix();
      if (savedRecord) {
        savedRecord.page = currentPage.trim();
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(savedRecord, { page: currentPage });
      }
    });

    const chapterInput = metaRow.createEl("input", {
      type: "text",
      placeholder: "章",
      value: currentChapter,
      cls: "ab-inline-field ab-inline-chapter",
    });
    chapterInput.addEventListener("input", () => {
      currentChapter = chapterInput.value;
    });
    chapterInput.addEventListener("change", async () => {
      const resolved = resolveChapterFromToc(chapterInput.value, book.meta.toc);
      if (resolved) chapterInput.value = resolved;
      currentChapter = chapterInput.value;
      if (savedRecord) {
        savedRecord.chapter = currentChapter.trim();
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(savedRecord, { chapter: currentChapter });
      }
    });

    const actions = metaRow.createDiv({ cls: "ab-item-actions ab-item-actions-inset" });

    const copyBtn = actions.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "抜書きをコピー" },
    });
    setIcon(copyBtn, "copy");
    let copyResetTimer: number | null = null;
    copyBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    copyBtn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    copyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const textToCopy = formatExcerptForCopy(
        ed.getValue(),
        book.meta.title,
        currentPage,
        currentChapter
      );
      try {
        await navigator.clipboard.writeText(textToCopy);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = textToCopy;
        ta.setCssStyles({ position: "fixed" });
        ta.setCssStyles({ opacity: "0" });
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      setIcon(copyBtn, "check");
      copyBtn.addClass("is-active");
      if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
      copyResetTimer = window.setTimeout(() => {
        copyResetTimer = null;
        setIcon(copyBtn, "copy");
        copyBtn.removeClass("is-active");
      }, 1400);
    });

    const delBtn = actions.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "削除" },
    });
    setIcon(delBtn, "trash-2");
    delBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    delBtn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (savedRecord) {
        const ok = await confirmDeleteModal(
          this.app,
          "抜書きを削除",
          "この抜書きをゴミ箱に移動しますか？"
        );
        if (!ok) return;
      }
      discarded = true;
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      if (savedRecord) {
        this.markSelfMutation();
        await this.repo.deleteExcerpt(savedRecord);
        const idx = excerpts.indexOf(savedRecord);
        if (idx >= 0) excerpts.splice(idx, 1);
        new Notice("ゴミ箱に移動しました");
      }
      ed.destroy();
      row.remove();
      if (excerpts.length === 0) {
        this.renderExcerptStream(streamWrap, book, excerpts);
      }
    });

    const editorHost = row.createDiv({ cls: "ab-cm-host" });

    const ensureCreatedOrSave = async (val: string) => {
      if (discarded) return;
      const trimmed = val.trim();
      if (!trimmed) return;

      if (!savedRecord) {
        if (!creatingPromise) {
          const settings = this.getSettings();
          const sharedBy = this.repo.isBookShared(book.folder.path)
            ? settings.memberName.trim()
            : "";
          this.markSelfMutation();
          creatingPromise = this.repo
            .createExcerpt(book, {
              entryType: currentType,
              text: trimmed,
              page: currentPage,
              chapter: currentChapter,
              tags: extractInlineTags(trimmed),
              dogEared: currentDogEared,
              by: sharedBy || undefined,
              byColor: sharedBy ? settings.memberColor : undefined,
            })
            .then((rec) => {
              savedRecord = rec;
              row.dataset.id = rec.id;
              row.removeClass("is-draft-empty");
              if (this.lastFocusedEditor === ed) {
                this.lastFocusedExcerptId = rec.id;
              }
              excerpts.unshift(rec);
              return rec;
            })
            .finally(() => {
              creatingPromise = null;
            });
        }
        const rec = await creatingPromise;
        if (pendingBody.trim() && pendingBody.trim() !== rec.text) {
          rec.text = pendingBody;
          this.markSelfMutation();
          await this.repo.updateExcerptBody(rec, pendingBody);
        }
        return;
      }

      savedRecord.text = val;
      this.markSelfMutation();
      await this.repo.updateExcerptBody(savedRecord, val);
    };

    const ed = createLiveMarkdownEditor({
      parent: editorHost,
      value: "",
      placeholderText: "抜書きやメモをそのまま書く…",
      submitOnEnter: false,
      resolveImageSrc: (target) => this.repo.resolveCoverSrc(target, book.indexFile.path),
      onImageFile: (file) => this.repo.saveAttachedImage(book, file),
      onChange: (val) => {
        pendingBody = val;
        if (saveTimer !== null) window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => {
          saveTimer = null;
          void ensureCreatedOrSave(val);
        }, 380);
      },
      onBlur: (val) => {
        if (val.trim()) {
          if (saveTimer !== null) {
            window.clearTimeout(saveTimer);
            saveTimer = null;
          }
          void ensureCreatedOrSave(val);
        }
      },
    });

    row.addEventListener("focusin", () => {
      if (blurHideTimer !== null) {
        window.clearTimeout(blurHideTimer);
        blurHideTimer = null;
      }
      row.addClass("is-focused");
      this.focusedEditor = ed;
      this.lastFocusedEditor = ed;
      this.lastFocusedExcerptId = savedRecord?.id ?? "__draft__";
      this.lastFocusedPageSetter = (p: string) => {
        if (!pageInput.value.trim() && p) {
          pageInput.value = p;
          syncDraftPagePrefix();
          currentPage = pageInput.value.trim();
          if (savedRecord) {
            savedRecord.page = currentPage;
            this.markSelfMutation();
            void this.repo.updateExcerptMeta(savedRecord, { page: currentPage });
          } else if (creatingPromise) {
            const pVal = currentPage;
            void creatingPromise.then((rec) => {
              rec.page = pVal;
              this.markSelfMutation();
              return this.repo.updateExcerptMeta(rec, { page: pVal });
            });
          }
        }
      };
    });

    row.addEventListener("focusout", () => {
      if (blurHideTimer !== null) window.clearTimeout(blurHideTimer);
      blurHideTimer = window.setTimeout(() => {
        blurHideTimer = null;
        if (discarded) return;
        const active = document.activeElement as Node | null;
        if (active && row.contains(active)) return;
        row.removeClass("is-focused");

        if (this.isPickingFile || document.querySelector(".ab-ocr-modal, .ab-cam-modal")) return;

        // If user closed keyboard without typing anything, discard empty draft without saving
        if (!savedRecord && !creatingPromise && !ed.getValue().trim()) {
          discarded = true;
          ed.destroy();
          row.remove();
          if (excerpts.length === 0) {
            this.renderExcerptStream(streamWrap, book, excerpts);
          }
        }
      }, 240);
    });

    this.activeEditors.push(ed);
    ed.view.focus();
  }

  private renderExcerptStream(
    container: HTMLElement,
    book: BookRecord,
    excerpts: ExcerptRecord[]
  ): void {
    container.empty();
    const q = this.excerptQuery.trim().toLowerCase();

    const filtered = excerpts.filter((e) => {
      if (!q) return true;
      return [e.text, e.page, e.chapter, ...e.tags].join(" ").toLowerCase().includes(q);
    });

    filtered.sort((a, b) => {
      switch (this.excerptSort) {
        case "newest":
          return b.createdAt - a.createdAt;
        case "oldest":
          return a.createdAt - b.createdAt;
        case "page": {
          const ap = a.pageNumber ?? Number.MAX_SAFE_INTEGER;
          const bp = b.pageNumber ?? Number.MAX_SAFE_INTEGER;
          if (ap !== bp) return ap - bp;
          return b.createdAt - a.createdAt;
        }
        case "dogeared":
          if (a.dogEared !== b.dogEared) return a.dogEared ? -1 : 1;
          return b.createdAt - a.createdAt;
        case "updated":
          return b.updatedAt - a.updatedAt;
        case "normal":
        default:
          if (a.order !== null && b.order !== null && a.order !== b.order) {
            return a.order - b.order;
          }
          if (a.order !== null && b.order === null) return -1;
          if (a.order === null && b.order !== null) return 1;
          return b.createdAt - a.createdAt;
      }
    });

    container.toggleClass("is-reorder-disabled", this.excerptSort !== "normal");

    if (filtered.length === 0) {
      const empty = container.createDiv({ cls: "ab-empty" });
      empty.createEl("p", { text: "上の ＋ ボタンから抜書きやメモを追加できます" });
      return;
    }

    for (const item of filtered) {
      const row = container.createDiv({
        cls: `ab-item ${item.dogEared ? "is-dogeared" : ""}`,
        attr: { "data-id": item.id },
      });

      const dogCorner = row.createEl("button", {
        type: "button",
        cls: "ab-dogear-corner",
        attr: {
          "aria-label": "ドッグイヤー",
          "aria-pressed": String(item.dogEared),
        },
      });
      dogCorner.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        dogCorner.blur();
        const next = !row.hasClass("is-dogeared");
        row.toggleClass("is-dogeared", next);
        dogCorner.setAttr("aria-pressed", String(next));
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(item, { dogEared: next });
      });

      const metaRow = row.createDiv({ cls: "ab-item-meta" });

      metaRow.createSpan({
        cls: "ab-drag-handle ab-reorder-handle",
        text: "⋮⋮",
        attr: { "aria-label": "上下にドラッグして並び替え" },
      });

      let currentType: EntryType = item.entryType;
      const typeBtn = metaRow.createEl("button", {
        type: "button",
        cls: "clickable-icon ab-type-icon-btn",
      });
      setIcon(typeBtn, "pen-line");
      const syncTypeIcon = () => {
        typeBtn.setAttr(
          "aria-label",
          currentType === "memo" ? "メモ（タップで抜書きに戻す）" : "メモにする"
        );
        typeBtn.toggleClass("is-memo", currentType === "memo");
      };
      syncTypeIcon();
      typeBtn.addEventListener("mousedown", (e) => e.preventDefault());
      typeBtn.addEventListener("click", async () => {
        currentType = currentType === "excerpt" ? "memo" : "excerpt";
        syncTypeIcon();
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(item, { entryType: currentType });
      });

      const pageWrap = metaRow.createDiv({ cls: "ab-page-field" });
      const pagePrefix = pageWrap.createSpan({ text: "p.", cls: "ab-page-prefix" });
      const pageInput = pageWrap.createEl("input", {
        type: "text",
        placeholder: "p.",
        value: item.page.replace(/^[pP]\.?\s*/, ""),
        cls: "ab-inline-field ab-inline-page",
      });
      const syncItemPagePrefix = () => {
        const cleaned = pageInput.value.replace(/^[pP]\.?\s*/, "");
        if (cleaned !== pageInput.value) pageInput.value = cleaned;
        pagePrefix.toggleClass("is-visible", cleaned.trim().length > 0);
      };
      syncItemPagePrefix();
      pageInput.addEventListener("input", syncItemPagePrefix);
      pageInput.addEventListener("change", async () => {
        syncItemPagePrefix();
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(item, { page: pageInput.value });
        row.dataset.id = item.id;
      });

      const chapterInput = metaRow.createEl("input", {
        type: "text",
        placeholder: "章",
        value: item.chapter,
        cls: "ab-inline-field ab-inline-chapter",
      });
      chapterInput.addEventListener("change", async () => {
        const resolved = resolveChapterFromToc(chapterInput.value, book.meta.toc);
        if (resolved) chapterInput.value = resolved;
        item.chapter = chapterInput.value.trim();
        this.markSelfMutation();
        await this.repo.updateExcerptMeta(item, { chapter: chapterInput.value });
      });

      const actions = metaRow.createDiv({ cls: "ab-item-actions ab-item-actions-inset" });

      const copyBtn = actions.createEl("button", {
        type: "button",
        cls: "clickable-icon",
        attr: { "aria-label": "抜書きをコピー" },
      });
      setIcon(copyBtn, "copy");
      let copyResetTimer: number | null = null;
      copyBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      copyBtn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      copyBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const textToCopy = formatExcerptForCopy(
          item.text,
          book.meta.title,
          pageInput.value,
          chapterInput.value
        );
        try {
          await navigator.clipboard.writeText(textToCopy);
        } catch {
          const ta = document.createElement("textarea");
          ta.value = textToCopy;
          ta.setCssStyles({ position: "fixed" });
          ta.setCssStyles({ opacity: "0" });
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        }
        setIcon(copyBtn, "check");
        copyBtn.addClass("is-active");
        if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
        copyResetTimer = window.setTimeout(() => {
          copyResetTimer = null;
          setIcon(copyBtn, "copy");
          copyBtn.removeClass("is-active");
        }, 1400);
      });

      const delBtn = actions.createEl("button", {
        type: "button",
        cls: "clickable-icon",
        attr: { "aria-label": "削除" },
      });
      setIcon(delBtn, "trash-2");
      delBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      delBtn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      delBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const ok = await confirmDeleteModal(
          this.app,
          "抜書きを削除",
          "この抜書きをゴミ箱に移動しますか？"
        );
        if (!ok) return;
        this.markSelfMutation();
        await this.repo.deleteExcerpt(item);
        const idx = excerpts.indexOf(item);
        if (idx >= 0) excerpts.splice(idx, 1);
        row.remove();
        new Notice("ゴミ箱に移動しました");
      });

      const editorHost = row.createDiv({ cls: "ab-cm-host" });
      let saveTimer: number | null = null;
      let blurTimer: number | null = null;
      let lastSavedBody = item.text;
      const saveBody = async (val: string) => {
        if (saveTimer !== null) {
          window.clearTimeout(saveTimer);
          saveTimer = null;
        }
        if (val === lastSavedBody) return;
        lastSavedBody = val;
        item.text = val;
        this.markSelfMutation();
        await this.repo.updateExcerptBody(item, val);
        row.dataset.id = item.id;
      };

      const ed = createLiveMarkdownEditor({
        parent: editorHost,
        value: item.text,
        highlightQuery: this.excerptQuery,
        resolveImageSrc: (target) => this.repo.resolveCoverSrc(target, item.file.path),
        onImageFile: (file) => this.repo.saveAttachedImage(book, file),
        onChange: (val) => {
          item.text = val;
          if (saveTimer !== null) window.clearTimeout(saveTimer);
          saveTimer = window.setTimeout(() => void saveBody(val), 450);
        },
        onBlur: (val) => void saveBody(val),
      });
      row.addEventListener("focusin", () => {
        if (blurTimer !== null) {
          window.clearTimeout(blurTimer);
          blurTimer = null;
        }
        row.addClass("is-focused");
        this.focusedEditor = ed;
        this.lastFocusedEditor = ed;
        this.lastFocusedExcerptId = item.id;
        this.lastFocusedPageSetter = (p: string) => {
          if (!pageInput.value.trim() && p) {
            pageInput.value = p;
            syncItemPagePrefix();
            this.markSelfMutation();
            void this.repo.updateExcerptMeta(item, { page: pageInput.value });
          }
        };
      });
      row.addEventListener("focusout", () => {
        if (blurTimer !== null) window.clearTimeout(blurTimer);
        blurTimer = window.setTimeout(() => {
          blurTimer = null;
          const active = document.activeElement as Node | null;
          if (active && row.contains(active)) return;
          row.removeClass("is-focused");
        }, 180);
      });
      this.activeEditors.push(ed);

      if (this.pendingFocusExcerptId && this.pendingFocusExcerptId === item.id) {
        this.pendingFocusExcerptId = null;
        row.addClass("is-focused");
        this.focusedEditor = ed;
        this.lastFocusedEditor = ed;
        this.lastFocusedExcerptId = item.id;
        window.requestAnimationFrame(() => {
          const endPos = ed.view.state.doc.length;
          ed.view.dispatch({ selection: { anchor: endPos } });
          ed.view.focus();
          row.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      }

      if (item.by) {
        const tagFooter = row.createDiv({ cls: "ab-item-tags" });
        const color = resolveMemberColor(item.by, item.byColor);
        const pill = tagFooter.createEl("span", {
          cls: "ab-member-tag",
          text: `#${item.by}`,
          attr: { role: "button", title: `${item.by} の抜書きで絞り込む` },
        });
        pill.style.setProperty("--ab-member-color", color);
        pill.addEventListener("click", (e) => {
          e.stopPropagation();
          const targetQ = item.by ?? "";
          this.excerptQuery = this.excerptQuery.trim() === targetQ ? "" : targetQ;
          void this.render();
        });
      }
    }

    if (this.excerptSort === "normal") {
      attachSmoothReorder({
        container,
        itemSelector: ".ab-item",
        handleSelector: ".ab-reorder-handle",
        getItemId: (el) => el.dataset.id ?? "",
        onReorder: (orderedIds) => {
          this.markSelfMutation();
          void this.repo.saveExcerptOrder(excerpts, orderedIds);
        },
      });
    }
  }
}

/* ============================================================================
 * 2. Full-screen Book Graph View (Independent ribbon button #2, Obsidian Graph style)
 * ============================================================================ */
export class AtelierGraphView extends ItemView {
  private graphInstance: BookGraphCanvas | null = null;
  private graphSettings: BookGraphSettings = { ...DEFAULT_GRAPH_SETTINGS };
  private settingsOpen = false;
  private refreshTimer: number | null = null;
  private saveSettingsTimer: number | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private repo: BooksRepository,
    private onOpenBookInShelf: (bookId: string) => Promise<void>,
    private getSavedGraphSettings?: () => Partial<BookGraphSettings> | undefined,
    private onSaveGraphSettings?: (settings: Omit<BookGraphSettings, "search">) => void
  ) {
    super(leaf);
    const saved = this.getSavedGraphSettings?.();
    if (saved) {
      this.graphSettings = { ...DEFAULT_GRAPH_SETTINGS, ...saved, search: "" };
    }
  }

  private persistGraphSettings(): void {
    if (!this.onSaveGraphSettings) return;
    if (this.saveSettingsTimer !== null) window.clearTimeout(this.saveSettingsTimer);
    this.saveSettingsTimer = window.setTimeout(() => {
      this.saveSettingsTimer = null;
      const { search: _omit, ...toSave } = this.graphSettings;
      this.onSaveGraphSettings?.(toSave);
    }, 250);
  }

  getViewType(): string {
    return VIEW_TYPE_ATELIER_GRAPH;
  }

  getDisplayText(): string {
    return "書影グラフ";
  }

  getIcon(): string {
    return "git-fork";
  }

  private isGraphClosed = false;

  private isBookRootFilePath(filePath: string): boolean {
    const root = this.repo.getRootPath();
    return filePath === root || filePath.startsWith(`${root}/`);
  }

  async onOpen(): Promise<void> {
    this.isGraphClosed = false;
    this.app.workspace.onLayoutReady(() => {
      if (this.isGraphClosed) return;
      this.registerEvent(
        this.app.vault.on("create", (f) => {
          if (this.isBookRootFilePath(f.path)) this.scheduleRefresh();
        })
      );
      this.registerEvent(
        this.app.vault.on("delete", (f) => {
          if (this.isBookRootFilePath(f.path)) this.scheduleRefresh();
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", (f, oldPath) => {
          if (this.isBookRootFilePath(f.path) || this.isBookRootFilePath(oldPath)) {
            this.scheduleRefresh();
          }
        })
      );
      this.registerEvent(
        this.app.metadataCache.on("changed", (f) => {
          if (this.isBookRootFilePath(f.path)) this.scheduleRefresh();
        })
      );
      void this.render();
    });
  }

  async onClose(): Promise<void> {
    this.isGraphClosed = true;
    if (this.graphInstance) {
      this.graphInstance.destroy();
      this.graphInstance = null;
    }
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.saveSettingsTimer !== null) {
      window.clearTimeout(this.saveSettingsTimer);
      this.saveSettingsTimer = null;
      const { search: _omit, ...toSave } = this.graphSettings;
      this.onSaveGraphSettings?.(toSave);
    }
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshGraphData();
    }, 350);
  }

  private async buildGraphNodes(): Promise<GraphBookNode[]> {
    const books = this.repo.listBooks();
    const titleToId = new Map<string, string>();
    for (const b of books) {
      titleToId.set(b.meta.title, b.id);
      titleToId.set(b.indexFile.basename, b.id);
    }

    const nodes: GraphBookNode[] = [];
    const batchSize = 24;
    for (let start = 0; start < books.length; start += batchSize) {
      const slice = books.slice(start, start + batchSize);
      const batchNodes = await Promise.all(
        slice.map(async (b): Promise<GraphBookNode> => {
          const excerpts = await this.repo.listExcerpts(b);
          const bookLinks = new Set<string>();

          const indexCache = this.app.metadataCache.getFileCache(b.indexFile);
          for (const l of indexCache?.links ?? []) {
            const targetId = titleToId.get(l.link.split("|")[0].trim());
            if (targetId && targetId !== b.id) bookLinks.add(targetId);
          }

          const graphExcerpts = excerpts.map((e) => {
            const linkedBookIds = e.linkedTargets
              .map((t) => titleToId.get(t))
              .filter((id): id is string => Boolean(id && id !== b.id));
            for (const id of linkedBookIds) bookLinks.add(id);

            return {
              id: e.id,
              text: e.text.replace(/[=*~`#]/g, ""),
              page: e.page,
              entryType: e.entryType,
              dogEared: e.dogEared,
              tags: e.tags,
              linkedBookIds,
            };
          });

          return {
            id: b.id,
            title: b.meta.title,
            author: b.meta.author,
            coverSrc: this.repo.resolveCoverSrc(b.meta.cover, b.indexFile.path, b.meta.isbn),
            tags: b.meta.tags,
            links: [...bookLinks],
            excerpts: graphExcerpts,
          };
        })
      );
      nodes.push(...batchNodes);
    }
    return nodes;
  }

  private async refreshGraphData(): Promise<void> {
    if (!this.graphInstance) return;
    const nodes = await this.buildGraphNodes();
    this.graphInstance.updateNodes(nodes);
  }

  async render(): Promise<void> {
    if (this.graphInstance) {
      this.graphInstance.destroy();
      this.graphInstance = null;
    }

    const container = this.contentEl;
    container.empty();
    container.addClass("ab-root", "is-graph-fullscreen");

    const stage = container.createDiv({ cls: "ab-graph-stage-full" });

    // Top-right borderless gear button (exact Obsidian Graph View style)
    const controlsWrap = stage.createDiv({ cls: "ab-graph-floating-controls" });
    const gearBtn = controlsWrap.createEl("button", {
      cls: "clickable-icon ab-graph-gear-btn",
      attr: { "aria-label": "グラフ設定" },
    });
    setIcon(gearBtn, "settings");

    // Native-style collapsible Graph Settings Panel (replaces gear button when open, with ↺ and ×)
    const panel = stage.createDiv({ cls: "ab-graph-settings-panel graph-controls" });
    panel.setCssStyles({ display: this.settingsOpen ? "block" : "none" });
    controlsWrap.setCssStyles({ display: this.settingsOpen ? "none" : "flex" });

    // Prevent touch/pointer events inside settings panel from panning the graph canvas underneath
    for (const evName of ["pointerdown", "touchstart", "wheel"] as const) {
      panel.addEventListener(evName, (e) => e.stopPropagation(), { passive: true });
    }

    const togglePanel = (open: boolean) => {
      this.settingsOpen = open;
      panel.setCssStyles({ display: open ? "block" : "none" });
      controlsWrap.setCssStyles({ display: open ? "none" : "flex" });
    };

    gearBtn.addEventListener("click", () => togglePanel(true));

    this.renderSettingsPanel(panel, () => togglePanel(false));

    const nodes = await this.buildGraphNodes();
    this.graphInstance = new BookGraphCanvas(
      stage,
      nodes,
      {
        onOpenBook: (bookId) => {
          void this.onOpenBookInShelf(bookId);
        },
      },
      this.graphSettings
    );
  }

  private renderSettingsPanel(panel: HTMLElement, onClose: () => void): void {
    panel.empty();

    const triggerHaptic = () => {
      if (typeof navigator !== "undefined" && "vibrate" in navigator) {
        try {
          navigator.vibrate(4);
        } catch {
          // ignore
        }
      }
    };

    // Floating top-right reset (↺) and close (×) buttons inside the panel (exact Obsidian Graph style)
    const topRightTools = panel.createDiv({ cls: "ab-gs-corner-tools" });
    const resetBtn = topRightTools.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "デフォルトに戻す" },
    });
    setIcon(resetBtn, "rotate-ccw");
    resetBtn.addEventListener("click", () => {
      this.graphSettings = { ...DEFAULT_GRAPH_SETTINGS };
      this.graphInstance?.updateSettings(this.graphSettings);
      this.graphInstance?.resetView();
      this.persistGraphSettings();
      this.renderSettingsPanel(panel, onClose);
    });

    const closeBtn = topRightTools.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "閉じる" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", onClose);

    const addSection = (title: string, defaultOpen: boolean): HTMLElement => {
      const det = panel.createEl("details", {
        cls: "ab-gs-section",
        attr: defaultOpen ? { open: "" } : {},
      });
      const summary = det.createEl("summary", { cls: "ab-gs-summary" });
      const chev = summary.createSpan({ cls: "ab-gs-chev" });
      setIcon(chev, "chevron-right");
      summary.createSpan({ text: title });
      return det.createDiv({ cls: "ab-gs-body" });
    };

    const addNativeSlider = (
      parent: HTMLElement,
      label: string,
      value: number,
      min: number,
      max: number,
      step: number,
      _decimals: number,
      onChange: (v: number) => void
    ) => {
      const wrap = parent.createDiv({ cls: "ab-gs-native-slider" });
      wrap.createDiv({ text: label, cls: "ab-gs-slider-name" });
      const settingHolder = wrap.createDiv({ cls: "ab-gs-slider-holder" });
      new Setting(settingHolder).addSlider((slider) => {
        const syncFill = (v: number) => {
          const pct = Math.max(0, Math.min(100, ((v - min) / Math.max(0.0001, max - min)) * 100));
          slider.sliderEl.style.setProperty("--slider-percentage", `${pct}%`);
          slider.sliderEl.setCssStyles({ background: `linear-gradient(to right, var(--interactive-accent) ${pct}%, var(--background-modifier-border) ${pct}%)` });
        };
        slider
          .setLimits(min, max, step)
          .setValue(value)
          .setDynamicTooltip()
          .setInstant(true)
          .onChange((v) => {
            syncFill(v);
            triggerHaptic();
            onChange(v);
          });
        syncFill(value);
        slider.sliderEl.addEventListener("input", () => {
          syncFill(Number.parseFloat(slider.sliderEl.value));
        });
        slider.sliderEl.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true });
        slider.sliderEl.addEventListener("touchmove", (e) => e.stopPropagation(), { passive: true });
        slider.sliderEl.addEventListener("pointerdown", (e) => e.stopPropagation());
      });
    };

    // 1. フィルタ (exact Obsidian Graph View section)
    const filterSec = addSection("フィルタ", true);
    const searchHolder = filterSec.createDiv({ cls: "ab-gs-search-holder" });
    new Setting(searchHolder).addSearch((search) => {
      search
        .setPlaceholder("ファイルを検索...")
        .setValue(this.graphSettings.search)
        .onChange((v) => {
          this.graphSettings.search = v;
          this.graphInstance?.updateSettings({ search: v });
        });
    });

    new Setting(filterSec).setName("タグ").addToggle((toggle) => {
      toggle.setValue(this.graphSettings.showTags).onChange((v) => {
        this.graphSettings.showTags = v;
        this.graphInstance?.updateSettings({ showTags: v });
        this.persistGraphSettings();
      });
    });

    new Setting(filterSec).setName("オーファン").addToggle((toggle) => {
      toggle.setValue(this.graphSettings.showOrphans).onChange((v) => {
        this.graphSettings.showOrphans = v;
        this.graphInstance?.updateSettings({ showOrphans: v });
        this.persistGraphSettings();
      });
    });

    // 2. 表示
    const displaySec = addSection("表示", false);
    addNativeSlider(
      displaySec,
      "テキストフェードの閾値",
      this.graphSettings.textFadeThreshold,
      0.15,
      1.8,
      0.05,
      2,
      (v) => {
        this.graphSettings.textFadeThreshold = v;
        this.graphInstance?.updateSettings({ textFadeThreshold: v });
        this.persistGraphSettings();
      }
    );
    addNativeSlider(
      displaySec,
      "ノードの大きさ",
      this.graphSettings.nodeSize,
      0.4,
      2.0,
      0.05,
      2,
      (v) => {
        this.graphSettings.nodeSize = v;
        this.graphInstance?.updateSettings({ nodeSize: v });
        this.persistGraphSettings();
      }
    );
    addNativeSlider(
      displaySec,
      "リンクの太さ",
      this.graphSettings.linkThickness,
      0.2,
      3.0,
      0.05,
      2,
      (v) => {
        this.graphSettings.linkThickness = v;
        this.graphInstance?.updateSettings({ linkThickness: v });
        this.persistGraphSettings();
      }
    );

    // 3. 力の強さ
    const forceSec = addSection("力の強さ", false);
    addNativeSlider(
      forceSec,
      "中心の力",
      this.graphSettings.centerForce,
      0,
      2.0,
      0.05,
      2,
      (v) => {
        this.graphSettings.centerForce = v;
        this.graphInstance?.updateSettings({ centerForce: v });
        this.persistGraphSettings();
      }
    );
    addNativeSlider(
      forceSec,
      "反発力",
      this.graphSettings.repelForce,
      0.2,
      3.0,
      0.05,
      2,
      (v) => {
        this.graphSettings.repelForce = v;
        this.graphInstance?.updateSettings({ repelForce: v });
        this.persistGraphSettings();
      }
    );
    addNativeSlider(
      forceSec,
      "リンクの力",
      this.graphSettings.linkForce,
      0.1,
      2.5,
      0.05,
      2,
      (v) => {
        this.graphSettings.linkForce = v;
        this.graphInstance?.updateSettings({ linkForce: v });
        this.persistGraphSettings();
      }
    );
    addNativeSlider(
      forceSec,
      "リンクの距離",
      this.graphSettings.linkDistance,
      80,
      420,
      5,
      0,
      (v) => {
        this.graphSettings.linkDistance = v;
        this.graphInstance?.updateSettings({ linkDistance: v });
        this.persistGraphSettings();
      }
    );
  }
}
