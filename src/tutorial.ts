import { Platform } from "obsidian";

export type TutorialScope = "shelf" | "detail";

export type DemoKind =
  | "welcome"
  | "shelf-scan"
  | "shelf-add"
  | "shelf-tools"
  | "shelf-graph"
  | "detail-ocr"
  | "detail-pin"
  | "detail-share"
  | "detail-canvas"
  | "detail-cover"
  | "detail-excerpt";

export interface TutorialStep {
  selector?: string;
  title: string;
  body: string;
  note?: string;
  demo: DemoKind;
}

export const SHELF_TUTORIAL_STEPS: TutorialStep[] = [
  {
    title: "Atelier Books へようこそ",
    body: "本棚・抜書き・AI OCR・Canvas・書影グラフを1つにまとめる読書管理プラグインです。",
    note: "設定画面の「チュートリアル」からいつでも再表示できます。",
    demo: "welcome",
  },
  {
    selector: '[data-tour="shelf-scan"]',
    title: "バーコードで本を追加",
    body: "裏表紙のISBNバーコードをカメラにかざすだけで、タイトル・著者・目次・書影を自動取得して本棚に追加します。",
    demo: "shelf-scan",
  },
  {
    selector: '[data-tour="shelf-add"]',
    title: "手動で本を追加",
    body: "バーコードがない本や同人誌・PDFなどは、ここから空の本を作成して自由に登録できます。",
    demo: "shelf-add",
  },
  {
    selector: '[data-tour="shelf-tools"]',
    title: "検索・並び替え・列数調整",
    body: "検索や並び替え、横並び冊数の変更ができます。「自分で決めた順」ではドラッグで自由に並べ替え可能です。",
    demo: "shelf-tools",
  },
  {
    title: "抜書き・AI OCR・書影グラフ",
    body: "本をタップするとAI OCRや抜書き整理、Canvasが使えます。左リボンの「書影グラフ」から本同士のつながりも俯瞰できます。",
    demo: "shelf-graph",
  },
];

export const DETAIL_TUTORIAL_STEPS: TutorialStep[] = [
  {
    selector: '[data-tour="detail-ocr"]',
    title: "AI OCRでページをスキャン",
    body: "本のページを撮影するだけで、縦書き・斜め撮影・書き込みがあっても高精度にテキスト化し、ページ番号も自動認識します。",
    note: "設定画面で無料の Gemini API キーを登録すると利用できます。",
    demo: "detail-ocr",
  },
  {
    selector: '[data-tour="detail-pin"]',
    title: "本棚の先頭にピン留め",
    body: "今読んでいる本をピン留めすると、並び順に関係なく常に本棚の先頭に固定されます。",
    demo: "detail-pin",
  },
  {
    selector: '[data-tour="detail-share"]',
    title: "共同読書（共有本モード）",
    body: "Relay等で共有する本でONにすると、自分の抜書きに #表示名 タグが自動で付き、メンバーごとに色分け・絞り込みできます。",
    demo: "detail-share",
  },
  {
    selector: '[data-tour="detail-canvas"]',
    title: "Canvasで思考を整理",
    body: "この本専用のCanvasを開き、抜書きカードを自由に配置したり線でつないだりして読書ノートを構造化できます。",
    demo: "detail-canvas",
  },
  {
    selector: '[data-tour="detail-cover"]',
    title: "書影の登録・四隅補正",
    body: "書影をタップすると写真から表紙を登録できます。斜めに撮った表紙も四隅を指定してまっすぐ補正できます。",
    demo: "detail-cover",
  },
  {
    selector: '[data-tour="detail-add-excerpt"]',
    title: "抜書き・メモを追加",
    body: "ここから抜書きや感想を追加できます。ページ番号や章（目次から自動補完）、ドッグイヤー、#タグで素早く整理できます。",
    demo: "detail-excerpt",
  },
];

export interface TutorialOptions {
  rootEl: HTMLElement;
  steps: TutorialStep[];
  allowDontShowAgain: boolean;
  onFinish: (dontShowAgain: boolean) => void;
}

function isMobileDevice(): boolean {
  return Platform.isMobile || Platform.isMobileApp || document.body.classList.contains("is-mobile") || window.innerWidth <= 640;
}

function renderDemoVisual(stage: HTMLElement, kind: DemoKind, mobile: boolean): void {
  stage.empty();
  stage.toggleClass("is-mobile-frame", mobile);
  stage.toggleClass("is-desktop-frame", !mobile);

  const device = stage.createDiv({ cls: `ab-demo-device ${mobile ? "is-phone" : "is-pc"}` });
  if (mobile) {
    device.createDiv({ cls: "ab-demo-notch" });
  } else {
    const topbar = device.createDiv({ cls: "ab-demo-winbar" });
    topbar.createSpan({ cls: "ab-demo-win-dot" });
    topbar.createSpan({ cls: "ab-demo-win-dot" });
    topbar.createSpan({ cls: "ab-demo-win-dot" });
  }

  const screen = device.createDiv({ cls: `ab-demo-screen ab-demo-${kind}` });

  switch (kind) {
    case "welcome": {
      const cols = mobile ? 3 : 5;
      const grid = screen.createDiv({ cls: "ab-demo-grid" });
      grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
      const count = mobile ? 6 : 10;
      for (let i = 0; i < count; i++) {
        const b = grid.createDiv({ cls: `ab-demo-book c-${(i % 5) + 1}` });
        b.style.animationDelay = `${i * 70}ms`;
      }
      break;
    }

    case "shelf-scan": {
      const scanArea = screen.createDiv({ cls: "ab-demo-scan-box" });
      const barcode = scanArea.createDiv({ cls: "ab-demo-barcode" });
      for (let i = 0; i < 11; i++) {
        barcode.createSpan({ cls: `ab-demo-bar w-${(i % 3) + 1}` });
      }
      scanArea.createDiv({ cls: "ab-demo-laser" });

      const shelf = screen.createDiv({ cls: "ab-demo-mini-shelf" });
      shelf.createDiv({ cls: "ab-demo-book c-accent ab-demo-pop-book" });
      shelf.createDiv({ cls: "ab-demo-book c-2" });
      shelf.createDiv({ cls: "ab-demo-book c-3" });
      if (!mobile) {
        shelf.createDiv({ cls: "ab-demo-book c-4" });
        shelf.createDiv({ cls: "ab-demo-book c-5" });
      }
      break;
    }

    case "shelf-add": {
      const top = screen.createDiv({ cls: "ab-demo-mini-toolbar" });
      top.createSpan({ cls: "ab-demo-pill-bar" });
      top.createSpan({ text: "+", cls: "ab-demo-plus-btn" });

      const card = screen.createDiv({ cls: "ab-demo-new-book-card" });
      card.createDiv({ cls: "ab-demo-new-cover" });
      const lines = card.createDiv({ cls: "ab-demo-new-lines" });
      lines.createDiv({ cls: "ab-demo-type-line l-1" });
      lines.createDiv({ cls: "ab-demo-type-line l-2" });
      break;
    }

    case "shelf-tools": {
      const bar = screen.createDiv({ cls: "ab-demo-mini-toolbar" });
      const search = bar.createDiv({ cls: "ab-demo-search-pill" });
      search.createSpan({ cls: "ab-demo-search-caret" });
      bar.createSpan({ cls: "ab-demo-sort-pill" });

      const row = screen.createDiv({ cls: "ab-demo-reorder-row" });
      row.createDiv({ cls: "ab-demo-book c-1 ab-demo-swap-a" });
      row.createDiv({ cls: "ab-demo-book c-accent ab-demo-swap-b" });
      row.createDiv({ cls: "ab-demo-book c-3" });
      if (!mobile) {
        row.createDiv({ cls: "ab-demo-book c-4" });
      }
      break;
    }

    case "shelf-graph": {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 200 100");
      svg.setAttribute("class", "ab-demo-graph-svg");
      const edges: Array<[number, number, number, number]> = [
        [100, 50, 42, 26],
        [100, 50, 156, 28],
        [100, 50, 50, 78],
        [100, 50, 152, 76],
        [42, 26, 50, 78],
      ];
      for (const [x1, y1, x2, y2] of edges) {
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", String(x1));
        line.setAttribute("y1", String(y1));
        line.setAttribute("x2", String(x2));
        line.setAttribute("y2", String(y2));
        line.setAttribute("class", "ab-demo-graph-edge");
        svg.appendChild(line);
      }
      const nodes: Array<[number, number, number, string]> = [
        [100, 50, 10, "is-main"],
        [42, 26, 7, "is-n1"],
        [156, 28, 7, "is-n2"],
        [50, 78, 6, "is-n3"],
        [152, 76, 6, "is-n4"],
      ];
      for (const [cx, cy, r, cls] of nodes) {
        const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        c.setAttribute("cx", String(cx));
        c.setAttribute("cy", String(cy));
        c.setAttribute("r", String(r));
        c.setAttribute("class", `ab-demo-graph-node ${cls}`);
        svg.appendChild(c);
      }
      screen.appendChild(svg);
      break;
    }

    case "detail-ocr": {
      const wrap = screen.createDiv({ cls: "ab-demo-ocr-wrap" });
      const page = wrap.createDiv({ cls: "ab-demo-vpage" });
      for (let i = 0; i < 4; i++) {
        page.createDiv({ cls: "ab-demo-vline" });
      }
      page.createDiv({ cls: "ab-demo-ocr-beam" });

      const out = wrap.createDiv({ cls: "ab-demo-ocr-out" });
      out.createDiv({ text: "p.42", cls: "ab-demo-ocr-page" });
      out.createDiv({ cls: "ab-demo-stream-line s-1" });
      out.createDiv({ cls: "ab-demo-stream-line s-2" });
      out.createDiv({ cls: "ab-demo-stream-line s-3" });
      break;
    }

    case "detail-pin": {
      const row = screen.createDiv({ cls: "ab-demo-pin-row" });
      const b1 = row.createDiv({ cls: "ab-demo-book c-accent ab-demo-pin-book" });
      b1.createSpan({ cls: "ab-demo-pin-dot" });
      row.createDiv({ cls: "ab-demo-book c-2 ab-demo-pin-other" });
      row.createDiv({ cls: "ab-demo-book c-3" });
      if (!mobile) {
        row.createDiv({ cls: "ab-demo-book c-4" });
      }
      break;
    }

    case "detail-share": {
      const list = screen.createDiv({ cls: "ab-demo-share-list" });
      const c1 = list.createDiv({ cls: "ab-demo-share-card s-a" });
      c1.createDiv({ cls: "ab-demo-mini-line w-80" });
      c1.createSpan({ text: "#あなた", cls: "ab-demo-tag is-purple" });

      const c2 = list.createDiv({ cls: "ab-demo-share-card s-b" });
      c2.createDiv({ cls: "ab-demo-mini-line w-70" });
      c2.createSpan({ text: "#メンバー", cls: "ab-demo-tag is-blue" });
      break;
    }

    case "detail-canvas": {
      const board = screen.createDiv({ cls: "ab-demo-canvas-board" });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 180 86");
      svg.setAttribute("class", "ab-demo-canvas-svg");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", "M 64 30 C 90 30, 90 56, 116 56");
      path.setAttribute("class", "ab-demo-canvas-line");
      svg.appendChild(path);
      board.appendChild(svg);

      const n1 = board.createDiv({ cls: "ab-demo-cnode n-1" });
      n1.createDiv({ cls: "ab-demo-mini-line w-80" });
      n1.createDiv({ cls: "ab-demo-mini-line w-55" });

      const n2 = board.createDiv({ cls: "ab-demo-cnode n-2" });
      n2.createDiv({ cls: "ab-demo-mini-line w-75" });
      n2.createDiv({ cls: "ab-demo-mini-line w-50" });
      break;
    }

    case "detail-cover": {
      const crop = screen.createDiv({ cls: "ab-demo-crop-stage" });
      const quad = crop.createDiv({ cls: "ab-demo-crop-quad" });
      quad.createSpan({ cls: "ab-demo-handle h-tl" });
      quad.createSpan({ cls: "ab-demo-handle h-tr" });
      quad.createSpan({ cls: "ab-demo-handle h-bl" });
      quad.createSpan({ cls: "ab-demo-handle h-br" });
      break;
    }

    case "detail-excerpt": {
      const wrap = screen.createDiv({ cls: "ab-demo-excerpt-wrap" });
      const card = wrap.createDiv({ cls: "ab-demo-excerpt-card" });
      card.createDiv({ cls: "ab-demo-dogear" });
      const meta = card.createDiv({ cls: "ab-demo-excerpt-meta" });
      meta.createSpan({ text: "p.128", cls: "ab-demo-excerpt-page" });
      meta.createSpan({ text: "第2章", cls: "ab-demo-excerpt-ch" });
      card.createDiv({ cls: "ab-demo-stream-line s-1" });
      card.createDiv({ cls: "ab-demo-stream-line s-2" });
      card.createSpan({ text: "#メモ", cls: "ab-demo-tag is-purple" });
      break;
    }
  }
}

export class InteractiveTutorial {
  private index = 0;
  private dontShowAgain = true;
  private overlayEl: HTMLElement | null = null;
  private backdropEl: HTMLElement | null = null;
  private spotlightEl: HTMLElement | null = null;
  private cardEl: HTMLElement | null = null;
  private closed = false;

  private onKeyDown = (e: KeyboardEvent) => {
    if (this.closed) return;
    if (e.key === "Escape") {
      e.preventDefault();
      this.finish();
    } else if (e.key === "ArrowRight" || e.key === "Enter") {
      e.preventDefault();
      this.next();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      this.prev();
    }
  };

  private onRelayout = () => {
    if (this.closed) return;
    this.positionCurrentStep();
  };

  constructor(private opts: TutorialOptions) {}

  open(): void {
    if (this.opts.steps.length === 0) return;

    const overlay = document.body.createDiv({ cls: "ab-tour-overlay" });
    this.overlayEl = overlay;
    this.backdropEl = overlay.createDiv({ cls: "ab-tour-backdrop" });
    this.spotlightEl = overlay.createDiv({ cls: "ab-tour-spotlight" });
    this.cardEl = overlay.createDiv({ cls: "ab-tour-card" });

    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("resize", this.onRelayout);
    window.addEventListener("scroll", this.onRelayout, true);

    this.renderStep();
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("resize", this.onRelayout);
    window.removeEventListener("scroll", this.onRelayout, true);
    this.overlayEl?.remove();
    this.overlayEl = null;
    this.backdropEl = null;
    this.spotlightEl = null;
    this.cardEl = null;
  }

  private finish(): void {
    const dismiss = this.opts.allowDontShowAgain ? this.dontShowAgain : false;
    this.destroy();
    this.opts.onFinish(dismiss);
  }

  private next(): void {
    if (this.index + 1 >= this.opts.steps.length) {
      this.finish();
      return;
    }
    this.index += 1;
    this.renderStep();
  }

  private prev(): void {
    if (this.index <= 0) return;
    this.index -= 1;
    this.renderStep();
  }

  private findTarget(step: TutorialStep): HTMLElement | null {
    if (!step.selector) return null;
    const el = this.opts.rootEl.querySelector<HTMLElement>(step.selector);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return el;
  }

  private renderStep(): void {
    if (!this.cardEl || this.closed) return;

    const step = this.opts.steps[this.index];
    const total = this.opts.steps.length;
    const isFirst = this.index === 0;
    const isLast = this.index === total - 1;

    this.cardEl.empty();

    const head = this.cardEl.createDiv({ cls: "ab-tour-head" });
    head.createSpan({ text: step.title, cls: "ab-tour-title" });

    const closeBtn = head.createEl("button", {
      type: "button",
      text: "×",
      cls: "ab-tour-close",
      attr: { "aria-label": "閉じる" },
    });
    closeBtn.addEventListener("click", () => this.finish());

    const demoStage = this.cardEl.createDiv({ cls: "ab-tour-demo" });
    renderDemoVisual(demoStage, step.demo, isMobileDevice());

    this.cardEl.createDiv({ text: step.body, cls: "ab-tour-body" });

    if (step.note) {
      this.cardEl.createDiv({ text: step.note, cls: "ab-tour-note" });
    }

    if (this.opts.allowDontShowAgain) {
      const checkRow = this.cardEl.createEl("label", { cls: "ab-tour-check-row" });
      const cb = checkRow.createEl("input", { type: "checkbox" });
      cb.checked = this.dontShowAgain;
      cb.addEventListener("change", () => {
        this.dontShowAgain = cb.checked;
      });
      checkRow.createSpan({ text: "次回から自動で表示しない" });
    }

    const footer = this.cardEl.createDiv({ cls: "ab-tour-footer" });

    const progress = footer.createDiv({ cls: "ab-tour-progress" });
    const dots = progress.createDiv({ cls: "ab-tour-dots" });
    for (let i = 0; i < total; i++) {
      const dot = dots.createEl("button", {
        type: "button",
        cls: `ab-tour-dot${i === this.index ? " is-active" : ""}`,
        attr: { "aria-label": `ステップ ${i + 1}` },
      });
      dot.addEventListener("click", () => {
        this.index = i;
        this.renderStep();
      });
    }
    progress.createSpan({ text: `${this.index + 1}/${total}`, cls: "ab-tour-counter" });

    const actions = footer.createDiv({ cls: "ab-tour-actions" });
    if (!isLast) {
      const skipBtn = actions.createEl("button", {
        type: "button",
        text: "スキップ",
        cls: "ab-tour-btn is-ghost",
      });
      skipBtn.addEventListener("click", () => this.finish());
    }
    if (!isFirst) {
      const prevBtn = actions.createEl("button", {
        type: "button",
        text: "戻る",
        cls: "ab-tour-btn",
      });
      prevBtn.addEventListener("click", () => this.prev());
    }
    const nextBtn = actions.createEl("button", {
      type: "button",
      text: isLast ? "完了" : "次へ",
      cls: "ab-tour-btn is-primary",
    });
    nextBtn.addEventListener("click", () => this.next());

    const target = this.findTarget(step);
    if (target) {
      const rect = target.getBoundingClientRect();
      if (rect.top < 12 || rect.bottom > window.innerHeight - 12) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        window.setTimeout(() => this.positionCurrentStep(), 240);
      }
    }
    this.positionCurrentStep();
  }

  private positionCurrentStep(): void {
    if (!this.cardEl || !this.spotlightEl || !this.backdropEl || this.closed) return;
    const step = this.opts.steps[this.index];
    const target = this.findTarget(step);

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;

    if (!target) {
      this.spotlightEl.style.display = "none";
      this.backdropEl.style.display = "block";
      this.cardEl.addClass("is-centered");
      this.cardEl.style.top = "";
      this.cardEl.style.left = "";
      return;
    }

    const rect = target.getBoundingClientRect();
    const pad = 6;
    const sTop = Math.max(4, rect.top - pad);
    const sLeft = Math.max(4, rect.left - pad);
    const sWidth = Math.min(vw - sLeft - 4, rect.width + pad * 2);
    const sHeight = Math.min(vh - sTop - 4, rect.height + pad * 2);

    this.backdropEl.style.display = "none";
    this.spotlightEl.style.display = "block";
    this.spotlightEl.style.top = `${sTop}px`;
    this.spotlightEl.style.left = `${sLeft}px`;
    this.spotlightEl.style.width = `${sWidth}px`;
    this.spotlightEl.style.height = `${sHeight}px`;

    this.cardEl.removeClass("is-centered");
    const cardRect = this.cardEl.getBoundingClientRect();
    const cardW = cardRect.width || Math.min(340, vw - margin * 2);
    const cardH = cardRect.height || 300;

    const gap = 12;
    const spaceBelow = vh - (sTop + sHeight) - margin;
    const spaceAbove = sTop - margin;

    let top: number;
    if (spaceBelow >= cardH + gap || spaceBelow >= spaceAbove) {
      top = Math.min(vh - cardH - margin, sTop + sHeight + gap);
    } else {
      top = Math.max(margin, sTop - cardH - gap);
    }
    top = Math.max(margin, Math.min(vh - cardH - margin, top));

    const idealLeft = sLeft + sWidth / 2 - cardW / 2;
    const left = Math.max(margin, Math.min(vw - cardW - margin, idealLeft));

    this.cardEl.style.top = `${Math.round(top)}px`;
    this.cardEl.style.left = `${Math.round(left)}px`;
  }
}
