import { App, Plugin, PluginSettingTab, Setting, WorkspaceLeaf } from "obsidian";
import { registerCanvasIntegration } from "./canvas-integration";
import { BooksRepository } from "./repository";
import { AtelierBooksSettings, DEFAULT_SETTINGS } from "./types";
import {
  AtelierBooksView,
  AtelierGraphView,
  VIEW_TYPE_ATELIER_BOOKS,
  VIEW_TYPE_ATELIER_GRAPH,
} from "./view";

export default class AtelierBooksPlugin extends Plugin {
  settings: AtelierBooksSettings = { ...DEFAULT_SETTINGS };
  repo!: BooksRepository;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.repo = new BooksRepository(this.app, () => this.settings.booksRootFolder);

    this.registerView(
      VIEW_TYPE_ATELIER_BOOKS,
      (leaf: WorkspaceLeaf) => new AtelierBooksView(leaf, this.repo, () => this.settings)
    );

    this.registerView(
      VIEW_TYPE_ATELIER_GRAPH,
      (leaf: WorkspaceLeaf) =>
        new AtelierGraphView(
          leaf,
          this.repo,
          async (bookId) => {
            const shelf = await this.activateBooksView();
            await shelf?.openBook(bookId);
          },
          () => this.settings.graphSettings,
          (next) => {
            this.settings.graphSettings = next;
            void this.saveSettings();
          }
        )
    );

    // Separate ribbon buttons: Bookshelf & Book Graph
    this.addRibbonIcon("book-open", "本棚を開く", () => {
      void this.activateBooksView();
    });

    this.addRibbonIcon("git-fork", "書影グラフを開く", () => {
      void this.activateGraphView();
    });

    this.addCommand({
      id: "open-atelier-books",
      name: "本棚を開く",
      callback: () => {
        void this.activateBooksView();
      },
    });

    this.addCommand({
      id: "open-atelier-graph",
      name: "書影グラフを開く",
      callback: () => {
        void this.activateGraphView();
      },
    });

    this.addCommand({
      id: "quick-ocr-scan",
      name: "クイックOCRスキャン（読書中の本）",
      callback: () => {
        void (async () => {
          const shelf = await this.activateBooksView();
          await shelf?.openBookAndScan();
        })();
      },
    });

    this.registerObsidianProtocolHandler("atelier-ocr", async (params) => {
      const shelf = await this.activateBooksView();
      await shelf?.openBookAndScan(params.book);
    });

    this.addSettingTab(new AtelierBooksSettingTab(this.app, this));
    registerCanvasIntegration(this, this.repo);
  }

  onunload(): void {
    // Obsidian detaches registered views automatically on unload.
  }

  async activateBooksView(): Promise<AtelierBooksView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ATELIER_BOOKS)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({
        type: VIEW_TYPE_ATELIER_BOOKS,
        active: true,
      });
    }
    workspace.revealLeaf(leaf);
    return leaf.view instanceof AtelierBooksView ? leaf.view : null;
  }

  async activateGraphView(): Promise<AtelierGraphView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ATELIER_GRAPH)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({
        type: VIEW_TYPE_ATELIER_GRAPH,
        active: true,
      });
    }
    workspace.revealLeaf(leaf);
    return leaf.view instanceof AtelierGraphView ? leaf.view : null;
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}

class AtelierBooksSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: AtelierBooksPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("書籍フォルダ")
      .setDesc("1冊＝1ディレクトリとして管理するルートフォルダのパス")
      .addText((text) =>
        text
          .setPlaceholder("Books")
          .setValue(this.plugin.settings.booksRootFolder)
          .onChange(async (value) => {
            this.plugin.settings.booksRootFolder = value.trim() || "Books";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Gemini API キー（高精度OCR・おすすめ）")
      .setDesc("Google AI Studioで無料発行可能。斜め撮影・影・ペン書き込み・脚注除外・ページ番号認識に強い高精度OCR（Gemini 2.5 Flash）を使います。")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Gemini APIキーを入力")
          .setValue(this.plugin.settings.geminiApiKey)
          .onChange(async (value) => {
            this.plugin.settings.geminiApiKey = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Google Cloud Vision API キー（OCRフォールバック用）")
      .setDesc("月1,000ページまで無料。Geminiキー未設定時、またはGemini無料枠上限時に自動でフォールバックします。")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("APIキーを入力")
          .setValue(this.plugin.settings.googleVisionApiKey)
          .onChange(async (value) => {
            this.plugin.settings.googleVisionApiKey = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("複数箇所スキャン時の中略記号")
      .setDesc("スキャン画面で離れた箇所を複数選択したときに間に挟む記号（例:  |...|  や …… ）")
      .addText((text) =>
        text
          .setPlaceholder(" |...| ")
          .setValue(this.plugin.settings.ocrEllipsis)
          .onChange(async (value) => {
            this.plugin.settings.ocrEllipsis = value || " |...| ";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("共同読書・共有設定").setHeading();

    new Setting(containerEl)
      .setName("自分の表示名（共有本のタグ用）")
      .setDesc("共有本モードONの書籍で抜書きを作成すると、タグ欄に #表示名 が自動で付きます（短いニックネーム推奨）。")
      .addText((text) =>
        text
          .setPlaceholder("例: かつ")
          .setValue(this.plugin.settings.memberName)
          .onChange(async (value) => {
            this.plugin.settings.memberName = value.trim().replace(/^#+/, "");
            await this.plugin.saveSettings();
          })
      );

    const swatchColors = [
      "#7c6bf0", // Purple
      "#3b82f6", // Blue
      "#10b981", // Emerald
      "#f59e0b", // Amber
      "#ef4444", // Rose
      "#06b6d4", // Cyan
      "#ec4899", // Pink
      "#64748b", // Slate
    ];
    const colorSetting = new Setting(containerEl)
      .setName("自分のメンバーカラー")
      .setDesc("共有本の抜書きカードやキャンバス上のタグ表示に使う色");

    const swatchRow = colorSetting.controlEl.createDiv({ cls: "ab-color-swatches" });
    const updateActiveSwatch = (hex: string) => {
      for (const el of Array.from(swatchRow.querySelectorAll<HTMLElement>(".ab-color-swatch"))) {
        el.toggleClass("is-active", el.dataset.color?.toLowerCase() === hex.toLowerCase());
      }
    };
    let colorPickerComp: { setValue: (v: string) => unknown } | null = null;
    for (const hex of swatchColors) {
      const btn = swatchRow.createEl("button", {
        type: "button",
        cls: "ab-color-swatch",
        attr: { "aria-label": hex, "data-color": hex },
      });
      btn.style.backgroundColor = hex;
      btn.addEventListener("click", async () => {
        this.plugin.settings.memberColor = hex;
        colorPickerComp?.setValue(hex);
        updateActiveSwatch(hex);
        await this.plugin.saveSettings();
      });
    }
    colorSetting.addColorPicker((picker) => {
      picker
        .setValue(this.plugin.settings.memberColor || "#7c6bf0")
        .onChange(async (value) => {
          this.plugin.settings.memberColor = value;
          updateActiveSwatch(value);
          await this.plugin.saveSettings();
        });
      colorPickerComp = picker;
    });
    updateActiveSwatch(this.plugin.settings.memberColor || "#7c6bf0");
  }
}
