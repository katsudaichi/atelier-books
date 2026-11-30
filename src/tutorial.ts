import { setIcon } from "obsidian";

export type TutorialScope = "shelf" | "detail";

export interface TutorialStep {
  selector?: string;
  icon: string;
  title: string;
  body: string;
  tip?: string;
}

export const SHELF_TUTORIAL_STEPS: TutorialStep[] = [
  {
    icon: "book-open",
    title: "Atelier Books へようこそ",
    body: "本棚・抜書き・AI OCR・Canvas・書影グラフを1つにまとめる読書管理プラグインです。主な使い方を簡単にご案内します。",
    tip: "このガイドは右上の「？」アイコンからいつでも見返せます。",
  },
  {
    selector: '[data-tour="shelf-scan"]',
    icon: "scan-barcode",
    title: "バーコードで本を追加",
    body: "本の裏表紙にあるISBNバーコードをカメラにかざすだけで、タイトル・著者・目次・書影を自動取得して本棚に追加できます。",
  },
  {
    selector: '[data-tour="shelf-add"]',
    icon: "plus",
    title: "手動で本を追加",
    body: "バーコードがない本や同人誌・PDFなどは、ここから空の本を作成してタイトルや書影を自由に登録できます。",
  },
  {
    selector: '[data-tour="shelf-tools"]',
    icon: "sliders-horizontal",
    title: "検索・並び替え・列数調整",
    body: "検索や並び替え、横並び冊数の変更ができます。「自分で決めた順」ではドラッグ＆ドロップで本の並びを自由に変えられます。",
  },
  {
    icon: "sparkles",
    title: "抜書き・AI OCR・書影グラフ",
    body: "本をタップすると、ページ撮影のAI OCRや抜書き整理、本専用のCanvasが使えます。左リボンの「書影グラフ」から本同士のつながりも俯瞰できます。",
    tip: "本の詳細画面にも初回ガイドと「？」アイコンがあります。",
  },
];

export const DETAIL_TUTORIAL_STEPS: TutorialStep[] = [
  {
    selector: '[data-tour="detail-ocr"]',
    icon: "scan-text",
    title: "AI OCRでページをスキャン",
    body: "本のページを撮影するだけで、縦書き・斜め撮影・書き込みがあっても高精度にテキスト化し、ページ番号も自動で認識します。",
    tip: "設定 → Atelier Books で無料の Gemini API キーを登録すると利用できます。",
  },
  {
    selector: '[data-tour="detail-pin"]',
    icon: "pin",
    title: "本棚の先頭にピン留め",
    body: "今読んでいる本をピン留めすると、並び順に関係なく常に本棚の先頭に固定されます。",
  },
  {
    selector: '[data-tour="detail-share"]',
    icon: "users",
    title: "共同読書（共有本モード）",
    body: "Relay等でフォルダを共有する本でONにすると、自分の抜書きに #表示名 タグが自動で付き、メンバーごとに色分け・絞り込みできます。",
  },
  {
    selector: '[data-tour="detail-canvas"]',
    icon: "layout-dashboard",
    title: "Canvasで思考を整理",
    body: "この本専用のCanvasを開き、抜書きカードを自由に配置したり線でつないだりして読書ノートを構造化できます。",
  },
  {
    selector: '[data-tour="detail-cover"]',
    icon: "image",
    title: "書影の登録・四隅補正",
    body: "書影をタップすると写真から表紙を登録できます。斜めに撮った表紙も四隅を指定してまっすぐ補正でき、変更時は古い画像も自動で整理されます。",
  },
  {
    selector: '[data-tour="detail-add-excerpt"]',
    icon: "plus-circle",
    title: "抜書き・メモを追加",
    body: "ここから抜書きや感想を追加できます。ページ番号や章（目次から自動補完）、ドッグイヤー、#タグで素早く整理できます。",
    tip: "このガイドは右上の「？」アイコンからいつでも見返せます。",
  },
];

export interface TutorialOptions {
  rootEl: HTMLElement;
  steps: TutorialStep[];
  allowDontShowAgain: boolean;
  onFinish: (dontShowAgain: boolean) => void;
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
    const titleWrap = head.createDiv({ cls: "ab-tour-title-wrap" });
    const iconBadge = titleWrap.createSpan({ cls: "ab-tour-icon-badge" });
    setIcon(iconBadge, step.icon);
    titleWrap.createSpan({ text: step.title, cls: "ab-tour-title" });

    const closeBtn = head.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-tour-close",
      attr: { "aria-label": "閉じる" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.finish());

    this.cardEl.createDiv({ text: step.body, cls: "ab-tour-body" });

    if (step.tip) {
      const tipEl = this.cardEl.createDiv({ cls: "ab-tour-tip" });
      const tipIcon = tipEl.createSpan({ cls: "ab-tour-tip-icon" });
      setIcon(tipIcon, "info");
      tipEl.createSpan({ text: step.tip });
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
    progress.createSpan({ text: `${this.index + 1} / ${total}`, cls: "ab-tour-counter" });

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
    const cardH = cardRect.height || 200;

    const gap = 14;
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
