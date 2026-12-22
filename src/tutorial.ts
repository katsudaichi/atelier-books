import { Platform, requestUrl } from "obsidian";
import {
  getTutorialVideoRemoteUrl,
  type TutorialMediaId,
} from "./tutorial-media";

export type TutorialScope = "shelf" | "detail";

export interface TutorialStep {
  selector?: string;
  title: string;
  body: string;
  note?: string;
  media: TutorialMediaId;
}

export const SHELF_TUTORIAL_STEPS: TutorialStep[] = [
  {
    title: "本棚ビュー（全体）",
    body: "1冊＝1フォルダのMarkdownとして管理される本棚です。表紙をタップすると本の詳細画面が開き、抜書きやOCRが使えます。",
    note: "設定画面の「チュートリアル」トグルからいつでも再表示できます。",
    media: "shelf_overview",
  },
  {
    selector: '[data-tour="shelf-search"]',
    title: "検索バー",
    body: "タイトル・著者・出版社・タグでリアルタイムに絞り込めます。表示された候補をタップするとその本を直接開けます。",
    media: "shelf_search",
  },
  {
    selector: '[data-tour="shelf-sort"]',
    title: "並び替え・ドラッグ移動",
    body: "自分で決めた順・登録日・タグ・著者・出版社・更新順で並び替え。「自分で決めた順」では表紙をドラッグして自由に移動できます。",
    media: "shelf_sort",
  },
  {
    selector: '[data-tour="shelf-cols"]',
    title: "横並びの冊数",
    body: "1行に表示する本の冊数を切り替えられます（PC：3〜8列／スマホ：2〜5列）。選んだ列数は端末ごとに自動保存されます。",
    media: "shelf_cols",
  },
  {
    selector: '[data-tour="shelf-scan"]',
    title: "ISBNバーコードスキャン",
    body: "本の裏表紙のバーコードをカメラにかざすだけで、タイトル・著者・出版社・目次・書影を自動取得して本棚の先頭に追加します。",
    media: "shelf_scan",
  },
  {
    selector: '[data-tour="shelf-add"]',
    title: "手動で本を追加（＋）",
    body: "バーコードがない本や同人誌・PDFなどは、「＋」から空の本を作成してタイトルや書影を自由に登録できます。",
    media: "shelf_add",
  },
  {
    selector: '.side-dock-ribbon-action[aria-label="書影グラフを開く"]',
    title: "書影グラフ",
    body: "左リボン（またはコマンド）から「書影グラフ」を開くと、本・抜書き・タグのつながりを表紙付きで俯瞰できます。表紙クリックで本へ移動します。",
    media: "shelf_graph",
  },
];

export const DETAIL_TUTORIAL_STEPS: TutorialStep[] = [
  {
    selector: '[data-tour="detail-back"]',
    title: "戻るボタン",
    body: "本棚へ戻ります。直前のスクロール位置を覚えているため、本が増えても見ていた場所へそのまま戻れます。",
    media: "detail_back",
  },
  {
    selector: '[data-tour="detail-pin"]',
    title: "ピン留めボタン",
    body: "今読んでいる本をピン留めすると、どの並び順を選んでいても常に本棚の先頭に固定され、表紙右上にピンバッジが付きます。",
    media: "detail_pin",
  },
  {
    selector: '[data-tour="detail-ocr"]',
    title: "AI OCRスキャン",
    body: "ページを撮影するだけで縦書き・斜め撮影・書き込みも高精度にテキスト化し、ページ番号も自動認識。残したい箇所を選んで挿入できます。",
    note: "設定画面で無料の Gemini API キーを登録すると利用できます。",
    media: "detail_ocr",
  },
  {
    selector: '[data-tour="detail-share"]',
    title: "共有マーク（Relay共同読書）",
    body: "Relayで共有フォルダに登録された本には自動で共有マークが付き、新規抜書きに #表示名 タグが自動付与されます。タグを押すとメンバーごとに絞り込めます。",
    media: "detail_share",
  },
  {
    selector: '[data-tour="detail-canvas"]',
    title: "Canvasボタン",
    body: "この本専用のCanvasを開きます。抜書きカードを自由に並べたり線でつないだりして、本の構造や思考を整理できます。",
    media: "detail_canvas",
  },
  {
    selector: '[data-tour="detail-delete"]',
    title: "削除ボタン",
    body: "この本と中の抜書きをまとめてゴミ箱へ移動します。誤操作を防ぐため、必ず確認ダイアログが表示されます。",
    media: "detail_delete",
  },
  {
    selector: '[data-tour="detail-cover"]',
    title: "書影の登録・四隅補正",
    body: "表紙をタップすると写真から書影を登録できます。斜めに撮った表紙も4隅を指定してまっすぐ補正でき、変更時は古い画像も自動削除されます。",
    media: "detail_cover",
  },
  {
    selector: '[data-tour="detail-meta"]',
    title: "書誌情報・ISBN・目次・タグ",
    body: "タイトル・著者・出版社・タグはその場で直接編集できます。ISBN欄から書誌や目次の再取得も可能で、目次は抜書きの章補完に使われます。",
    media: "detail_meta",
  },
  {
    selector: '[data-tour="detail-excerpt-tools"]',
    title: "抜書きの検索・並び替え",
    body: "この本の中の抜書きをキーワードや #タグ で絞り込み。並び順はページ順・ドッグイヤー優先・新しい順などから選べます。",
    media: "detail_excerpt_tools",
  },
  {
    selector: '[data-tour="detail-add-excerpt"]',
    title: "抜書き追加（＋）とカード操作",
    body: "「＋」で新規抜書きを追加。章に数字を入れると目次から自動補完されます。右上角タップでドッグイヤー、各ボタンで出典付きコピー・削除もできます。",
    media: "detail_add_excerpt",
  },
];

export interface TutorialOptions {
  rootEl: HTMLElement;
  steps: TutorialStep[];
  allowDontShowAgain: boolean;
  onFinish: (dontShowAgain: boolean) => void;
}

const blobUrlCache = new Map<string, string>();
const inflightVideoFetches = new Map<string, Promise<string | null>>();

async function loadVideoBlobUrl(mediaId: TutorialMediaId, mobile: boolean): Promise<string | null> {
  const key = `${mobile ? "m" : "p"}:${mediaId}`;
  const cached = blobUrlCache.get(key);
  if (cached) return cached;

  const existing = inflightVideoFetches.get(key);
  if (existing) return existing;

  const promise = (async (): Promise<string | null> => {
    try {
      const res = await requestUrl({
        url: getTutorialVideoRemoteUrl(mediaId, mobile),
        method: "GET",
        throw: false,
      });
      if (res.status < 200 || res.status >= 300 || res.arrayBuffer.byteLength < 1024) {
        return null;
      }
      const blob = new Blob([res.arrayBuffer], { type: "video/mp4" });
      const url = URL.createObjectURL(blob);
      blobUrlCache.set(key, url);
      return url;
    } catch {
      return null;
    } finally {
      inflightVideoFetches.delete(key);
    }
  })();

  inflightVideoFetches.set(key, promise);
  return promise;
}

function isMobileDevice(): boolean {
  return (
    Platform.isMobile ||
    Platform.isMobileApp ||
    document.body.classList.contains("is-mobile") ||
    window.innerWidth <= 640
  );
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
    const el =
      this.opts.rootEl.querySelector<HTMLElement>(step.selector) ??
      document.querySelector<HTMLElement>(step.selector);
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
    const mobile = isMobileDevice();

    this.cardEl.empty();
    this.cardEl.toggleClass("is-mobile", mobile);
    this.cardEl.toggleClass("is-desktop", !mobile);

    const head = this.cardEl.createDiv({ cls: "ab-tour-head" });
    head.createSpan({ text: step.title, cls: "ab-tour-title" });

    const closeBtn = head.createEl("button", {
      type: "button",
      text: "×",
      cls: "ab-tour-close",
      attr: { "aria-label": "閉じる" },
    });
    closeBtn.addEventListener("click", () => this.finish());

    const mediaWrap = this.cardEl.createDiv({
      cls: `ab-tour-media ${mobile ? "is-mobile" : "is-pc"}`,
    });
    const renderToken = this.index;
    const cachedUrl = blobUrlCache.get(`${mobile ? "m" : "p"}:${step.media}`);

    const attachVideo = (blobUrl: string) => {
      if (this.closed || this.index !== renderToken || !mediaWrap.isConnected) return;
      mediaWrap.empty();
      const video = mediaWrap.createEl("video", {
        cls: "ab-tour-video",
        attr: {
          autoplay: "",
          loop: "",
          muted: "",
          playsinline: "",
          "webkit-playsinline": "",
          disablePictureInPicture: "",
        },
      });
      video.muted = true;
      video.loop = true;
      video.autoplay = true;
      video.playsInline = true;
      video.src = blobUrl;
      video.addEventListener("loadeddata", () => this.positionCurrentStep(), { once: true });
      void video.play().catch(() => {
        // Autoplay fallback handled by browser
      });
    };

    if (cachedUrl) {
      attachVideo(cachedUrl);
    } else {
      mediaWrap.addClass("is-loading");
      void loadVideoBlobUrl(step.media, mobile).then((blobUrl) => {
        if (this.closed || this.index !== renderToken || !mediaWrap.isConnected) return;
        mediaWrap.removeClass("is-loading");
        if (blobUrl) {
          attachVideo(blobUrl);
        } else {
          mediaWrap.setCssStyles({ display: "none" });
          this.positionCurrentStep();
        }
      });
    }

    // Silently prefetch next step video so clicking "次へ" plays instantaneously
    if (this.index + 1 < total) {
      void loadVideoBlobUrl(this.opts.steps[this.index + 1].media, mobile);
    }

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
    const margin = 10;

    if (!target) {
      this.spotlightEl.setCssStyles({ display: "none" });
      this.backdropEl.setCssStyles({ display: "block" });
      this.cardEl.addClass("is-centered");
      this.cardEl.setCssStyles({ top: "" });
      this.cardEl.setCssStyles({ left: "" });
      return;
    }

    const rect = target.getBoundingClientRect();
    const pad = 6;
    const sTop = Math.max(4, rect.top - pad);
    const sLeft = Math.max(4, rect.left - pad);
    const sWidth = Math.min(vw - sLeft - 4, rect.width + pad * 2);
    const sHeight = Math.min(vh - sTop - 4, rect.height + pad * 2);

    this.backdropEl.setCssStyles({ display: "none" });
    this.spotlightEl.setCssStyles({ display: "block" });
    this.spotlightEl.setCssStyles({ top: `${sTop}px` });
    this.spotlightEl.setCssStyles({ left: `${sLeft}px` });
    this.spotlightEl.setCssStyles({ width: `${sWidth}px` });
    this.spotlightEl.setCssStyles({ height: `${sHeight}px` });

    this.cardEl.removeClass("is-centered");
    const cardRect = this.cardEl.getBoundingClientRect();
    const cardW = cardRect.width || Math.min(352, vw - margin * 2);
    const cardH = cardRect.height || 360;

    const gap = 10;
    const spaceBelow = vh - (sTop + sHeight) - margin;
    const spaceAbove = sTop - margin;
    const spaceRight = vw - (sLeft + sWidth) - margin;

    let top: number;
    let left: number;

    // If spotlighted target is on the far-left ribbon (e.g. Book Graph icon), place card to its right!
    if (sWidth < 60 && sLeft < 60 && spaceRight >= cardW + gap) {
      left = sLeft + sWidth + gap;
      top = Math.max(margin, Math.min(vh - cardH - margin, sTop + sHeight / 2 - cardH / 2));
    } else {
      if (spaceBelow >= cardH + gap || spaceBelow >= spaceAbove) {
        top = Math.min(vh - cardH - margin, sTop + sHeight + gap);
      } else {
        top = Math.max(margin, sTop - cardH - gap);
      }
      top = Math.max(margin, Math.min(vh - cardH - margin, top));
      const idealLeft = sLeft + sWidth / 2 - cardW / 2;
      left = Math.max(margin, Math.min(vw - cardW - margin, idealLeft));
    }

    this.cardEl.setCssStyles({ top: `${Math.round(top)}px` });
    this.cardEl.setCssStyles({ left: `${Math.round(left)}px` });
  }
}
