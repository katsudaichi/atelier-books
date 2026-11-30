import { App, Modal, Notice, TFile, setIcon } from "obsidian";
import type { BooksRepository } from "./repository";
import type { BookRecord, ExcerptRecord, ExcerptSortKey } from "./types";

export interface CanvasLike {
  file?: TFile;
  tx?: number;
  ty?: number;
  x?: number;
  y?: number;
  nodes?: Map<string, { file?: TFile; nodeEl?: HTMLElement; x: number; y: number; width: number; height: number }>;
  createFileNode?: (opts: {
    file: TFile;
    pos: { x: number; y: number };
    size?: { width: number; height: number };
    save?: boolean;
    focus?: boolean;
  }) => unknown;
  requestSave?: () => void;
  getData?: () => { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
  importData?: (data: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }) => void;
}

const PICKER_SORT_OPTIONS: Array<[ExcerptSortKey, string]> = [
  ["normal", "自分で決めた順"],
  ["newest", "追加が新しい順"],
  ["oldest", "追加が古い順"],
  ["page", "ページ順"],
  ["dogeared", "ドッグイヤー優先"],
  ["updated", "最近編集した順"],
];

function renderHighlightedText(parent: HTMLElement, text: string, query: string): void {
  const q = query.trim();
  if (!q) {
    parent.setText(text);
    return;
  }
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  let pos = 0;
  while (pos < text.length) {
    const idx = lowerText.indexOf(lowerQ, pos);
    if (idx === -1) {
      parent.appendText(text.slice(pos));
      break;
    }
    if (idx > pos) {
      parent.appendText(text.slice(pos, idx));
    }
    parent.createEl("mark", { text: text.slice(idx, idx + q.length), cls: "ab-search-hit" });
    pos = idx + q.length;
  }
}

function estimateCardHeight(text: string): number {
  const clean = text.trim();
  const lines = clean.split(/\r?\n/).reduce((acc, l) => acc + Math.max(1, Math.ceil(l.length / 22)), 0);
  return Math.max(150, Math.min(340, 76 + lines * 24));
}

function randomNodeId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function insertExcerptsIntoCanvas(
  app: App,
  canvas: CanvasLike,
  canvasFile: TFile,
  excerpts: ExcerptRecord[],
  anchorPos?: { x: number; y: number }
): Promise<void> {
  if (excerpts.length === 0) return;

  const colCount = Math.min(3, excerpts.length);
  const cardW = 340;
  const gapX = 28;
  const gapY = 24;

  let baseX = anchorPos?.x ?? (typeof canvas.tx === "number" ? canvas.tx : typeof canvas.x === "number" ? canvas.x : 0);
  let baseY = anchorPos?.y ?? (typeof canvas.ty === "number" ? canvas.ty : typeof canvas.y === "number" ? canvas.y : 0);

  const totalGridW = colCount * cardW + (colCount - 1) * gapX;
  const startX = Math.round(baseX - totalGridW / 2);
  let startY = Math.round(baseY - 100);

  if (canvas.nodes && canvas.nodes.size > 0) {
    let maxBottom = -Infinity;
    let hasOverlap = false;
    for (const node of canvas.nodes.values()) {
      const overlapsX = node.x < startX + totalGridW && node.x + node.width > startX;
      const overlapsY = node.y < startY + 260 && node.y + node.height > startY - 40;
      if (overlapsX && overlapsY) hasOverlap = true;
      if (overlapsX) maxBottom = Math.max(maxBottom, node.y + node.height);
    }
    if (hasOverlap && Number.isFinite(maxBottom)) {
      startY = Math.round(maxBottom + 48);
    }
  }

  const placements: Array<{ excerpt: ExcerptRecord; x: number; y: number; w: number; h: number }> = [];
  let curY = startY;
  for (let i = 0; i < excerpts.length; i += colCount) {
    const rowSlice = excerpts.slice(i, i + colCount);
    const heights = rowSlice.map((ex) => estimateCardHeight(ex.text));
    const rowH = Math.max(...heights);
    rowSlice.forEach((ex, colIdx) => {
      placements.push({
        excerpt: ex,
        x: startX + colIdx * (cardW + gapX),
        y: curY,
        w: cardW,
        h: heights[colIdx],
      });
    });
    curY += rowH + gapY;
  }

  if (typeof canvas.createFileNode === "function") {
    for (const p of placements) {
      canvas.createFileNode({
        file: p.excerpt.file,
        pos: { x: p.x, y: p.y },
        size: { width: p.w, height: p.h },
        save: false,
        focus: false,
      });
    }
    canvas.requestSave?.();
    return;
  }

  const raw = await app.vault.read(canvasFile);
  let parsed: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(raw || '{"nodes":[],"edges":[]}');
    if (!Array.isArray(parsed.nodes)) parsed.nodes = [];
    if (!Array.isArray(parsed.edges)) parsed.edges = [];
  } catch {
    parsed = { nodes: [], edges: [] };
  }

  for (const p of placements) {
    parsed.nodes.push({
      id: randomNodeId(),
      type: "file",
      file: p.excerpt.file.path,
      x: p.x,
      y: p.y,
      width: p.w,
      height: p.h,
    });
  }
  await app.vault.modify(canvasFile, JSON.stringify(parsed, null, "\t"));
}

export class CanvasExcerptPickerModal extends Modal {
  private books: BookRecord[] = [];
  private selectedBookId: string | null = null;
  private query = "";
  private sortKey: ExcerptSortKey = "normal";
  private selectedIds = new Set<string>();
  private excerptMap = new Map<string, ExcerptRecord>();
  private existingPaths = new Set<string>();

  private listEl: HTMLElement | null = null;

  constructor(
    app: App,
    private options: {
      repo: BooksRepository;
      canvas: CanvasLike;
      canvasFile: TFile;
      anchorPos?: { x: number; y: number };
    }
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.modalEl.addClass("ab-canvas-picker-modal");
    this.contentEl.empty();
    this.contentEl.addClass("ab-canvas-picker-content");

    this.books = this.options.repo.listBooks();

    // Detect if this canvas belongs to a specific book folder -> pre-filter to that book!
    const canvasFolderPath = this.options.canvasFile.parent?.path ?? "";
    const matchingBook = this.books.find((b) => b.id === canvasFolderPath) ?? null;
    this.selectedBookId = matchingBook ? matchingBook.id : null;

    if (this.options.canvas.nodes) {
      for (const n of this.options.canvas.nodes.values()) {
        if (n.file?.path) this.existingPaths.add(n.file.path);
      }
    }

    // 1. Header: Book Autocomplete Combobox ONLY (starts from left edge -> generous space & clean suggestions!)
    const header = this.contentEl.createDiv({ cls: "ab-ocr-header" });
    const left = header.createDiv({ cls: "ab-ocr-header-left ab-cp-header-left" });

    // Type-to-search Book filter with live suggestions dropdown (scales to 10,000+ books!)
    const bookCombo = left.createDiv({ cls: "ab-book-combo" });
    const bookInput = bookCombo.createEl("input", {
      type: "text",
      placeholder: "すべての本（書名で絞り込み）",
      value: matchingBook ? matchingBook.meta.title : "",
      cls: "ab-ghost-input ab-cp-book-input",
    });
    const bookClearBtn = bookCombo.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-cp-book-clear",
      attr: { "aria-label": "本の絞り込みを解除" },
    });
    setIcon(bookClearBtn, "x");
    const syncClearBtn = () => {
      bookClearBtn.setCssStyles({ display: this.selectedBookId || bookInput.value.trim() ? "inline-flex" : "none" });
    };
    syncClearBtn();

    const suggestMenu = bookCombo.createDiv({ cls: "ab-suggest-menu" });
    suggestMenu.setCssStyles({ display: "none" });

    const hideSuggestions = () => {
      suggestMenu.setCssStyles({ display: "none" });
    };

    // 2. Second row: compact Icon+Count Insert button on LEFT + Excerpt search + Sort on right!
    const searchRow = this.contentEl.createDiv({ cls: "ab-cp-search-row" });

    const insertBtn = searchRow.createEl("button", {
      type: "button",
      cls: "mod-cta ab-cp-insert-icon-btn",
      attr: { "aria-label": "選択した抜書きを挿入" },
    });
    setIcon(insertBtn.createSpan({ cls: "ab-ocr-btn-icon" }), "check");
    const insertCountEl = insertBtn.createSpan({ cls: "ab-cp-insert-count", text: "" });
    insertBtn.disabled = true;

    const searchBox = searchRow.createDiv({ cls: "ab-search-box ab-cp-search-box" });
    setIcon(searchBox.createSpan({ cls: "ab-search-icon" }), "search");
    const searchInput = searchBox.createEl("input", {
      type: "search",
      placeholder: "抜書きを検索…",
      cls: "ab-ghost-input ab-cp-search-input",
    });

    const sortSel = searchRow.createEl("select", { cls: "ab-ghost-select" });
    for (const [val, label] of PICKER_SORT_OPTIONS) {
      const opt = sortSel.createEl("option", { value: val, text: label });
      if (val === this.sortKey) opt.selected = true;
    }

    const updateInsertButton = () => {
      const count = this.selectedIds.size;
      insertBtn.disabled = count === 0;
      insertCountEl.setText(count > 0 ? String(count) : "");
    };

    insertBtn.addEventListener("click", async () => {
      const chosen = [...this.selectedIds]
        .map((id) => this.excerptMap.get(id))
        .filter((e): e is ExcerptRecord => Boolean(e));
      if (chosen.length === 0) return;
      insertBtn.disabled = true;
      try {
        await insertExcerptsIntoCanvas(
          this.app,
          this.options.canvas,
          this.options.canvasFile,
          chosen,
          this.options.anchorPos
        );
        new Notice(`${chosen.length}件の抜書きをCanvasに追加しました`);
        this.close();
      } catch (err) {
        console.error(err);
        new Notice("Canvasへの追加に失敗しました");
        updateInsertButton();
      }
    });

    const renderBookSuggestions = () => {
      const q = bookInput.value.trim().toLowerCase();
      const matches = this.books
        .filter((b) => {
          if (!q) return true;
          return [b.meta.title, b.meta.author, b.meta.publisher, ...b.meta.tags]
            .join(" ")
            .toLowerCase()
            .includes(q);
        })
        .slice(0, 12);

      suggestMenu.empty();
      if (matches.length === 0) {
        suggestMenu.createDiv({ text: "一致する本がありません", cls: "ab-suggest-empty" });
      } else {
        for (const b of matches) {
          const item = suggestMenu.createDiv({ cls: "ab-suggest-item" });
          const coverSrc = this.options.repo.resolveCoverSrc(b.meta.cover, b.indexFile.path);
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
            this.selectedBookId = b.id;
            bookInput.value = b.meta.title;
            syncClearBtn();
            hideSuggestions();
            void this.renderList(updateInsertButton);
          });
        }
      }
      suggestMenu.setCssStyles({ display: "block" });
    };

    bookInput.addEventListener("focus", () => renderBookSuggestions());
    bookInput.addEventListener("input", () => {
      if (!bookInput.value.trim()) {
        this.selectedBookId = null;
        void this.renderList(updateInsertButton);
      }
      syncClearBtn();
      renderBookSuggestions();
    });
    bookInput.addEventListener("blur", () => {
      window.setTimeout(hideSuggestions, 160);
    });
    bookClearBtn.addEventListener("mousedown", (e) => e.preventDefault());
    bookClearBtn.addEventListener("click", () => {
      this.selectedBookId = null;
      bookInput.value = "";
      syncClearBtn();
      hideSuggestions();
      void this.renderList(updateInsertButton);
    });

    searchInput.addEventListener("input", () => {
      this.query = searchInput.value;
      void this.renderList(updateInsertButton);
    });
    sortSel.addEventListener("change", () => {
      this.sortKey = sortSel.value as ExcerptSortKey;
      void this.renderList(updateInsertButton);
    });

    this.listEl = this.contentEl.createDiv({ cls: "ab-cp-list" });
    await this.renderList(updateInsertButton);
  }

  private async renderList(onSelectionChange: () => void): Promise<void> {
    if (!this.listEl) return;
    this.listEl.empty();

    const targetBooks = this.selectedBookId
      ? this.books.filter((b) => b.id === this.selectedBookId)
      : this.books;

    const rows: Array<{ book: BookRecord; excerpt: ExcerptRecord }> = [];
    for (const book of targetBooks) {
      const list = await this.options.repo.listExcerpts(book);
      for (const ex of list) {
        this.excerptMap.set(ex.id, ex);
        rows.push({ book, excerpt: ex });
      }
    }

    const q = this.query.trim().toLowerCase();
    const filtered = rows.filter(({ book, excerpt }) => {
      if (!q) return true;
      return [book.meta.title, excerpt.text, excerpt.page, excerpt.chapter, ...excerpt.tags]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });

    filtered.sort((aRow, bRow) => {
      const a = aRow.excerpt;
      const b = bRow.excerpt;
      switch (this.sortKey) {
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
          if (this.selectedBookId) {
            if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
            if (a.order !== null && b.order === null) return -1;
            if (a.order === null && b.order !== null) return 1;
          }
          return b.createdAt - a.createdAt;
      }
    });

    if (filtered.length === 0) {
      this.listEl.createDiv({
        text: "表示できる抜書きがありません",
        cls: "ab-empty",
      });
      return;
    }

    const showBookName = !this.selectedBookId;

    for (const { book, excerpt } of filtered) {
      const isChecked = this.selectedIds.has(excerpt.id);
      const isPlaced = this.existingPaths.has(excerpt.file.path);

      const card = this.listEl.createDiv({
        cls: `ab-cp-item ${isChecked ? "is-checked" : ""} ${excerpt.dogEared ? "is-dogeared" : ""}`,
      });

      const checkCol = card.createDiv({ cls: "ab-cp-check" });
      const checkBox = checkCol.createEl("input", { type: "checkbox" });
      checkBox.checked = isChecked;

      const bodyCol = card.createDiv({ cls: "ab-cp-body" });
      const meta = bodyCol.createDiv({ cls: "ab-cp-meta" });
      if (excerpt.entryType === "memo") {
        const mIcon = meta.createSpan({ cls: "ab-cp-memo-icon" });
        setIcon(mIcon, "pen-line");
      }
      if (showBookName) {
        const bookSpan = meta.createSpan({ cls: "ab-cp-book-tag" });
        renderHighlightedText(bookSpan, book.meta.title, this.query);
      }
      if (excerpt.page) {
        meta.createSpan({ text: `p.${excerpt.page.replace(/^[pP]\.?\s*/, "")}`, cls: "ab-cp-meta-chip" });
      }
      if (excerpt.chapter) {
        const chapSpan = meta.createSpan({ cls: "ab-cp-meta-chip" });
        renderHighlightedText(chapSpan, excerpt.chapter, this.query);
      }
      if (isPlaced) {
        meta.createSpan({ text: "配置済み", cls: "ab-cp-placed-badge" });
      }

      const textEl = bodyCol.createDiv({ cls: "ab-cp-text" });
      renderHighlightedText(textEl, excerpt.text.trim() || "(空の抜書き)", this.query);

      const toggle = () => {
        if (this.selectedIds.has(excerpt.id)) {
          this.selectedIds.delete(excerpt.id);
          card.removeClass("is-checked");
          checkBox.checked = false;
        } else {
          this.selectedIds.add(excerpt.id);
          card.addClass("is-checked");
          checkBox.checked = true;
        }
        onSelectionChange();
      };

      card.addEventListener("click", (e) => {
        if (e.target === checkBox) return;
        toggle();
      });
      checkBox.addEventListener("change", () => {
        if (checkBox.checked) {
          this.selectedIds.add(excerpt.id);
          card.addClass("is-checked");
        } else {
          this.selectedIds.delete(excerpt.id);
          card.removeClass("is-checked");
        }
        onSelectionChange();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
