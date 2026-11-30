import { App, Plugin, PluginSettingTab, Setting, WorkspaceLeaf } from "obsidian";
import { registerCanvasIntegration } from "./canvas-integration";
import { BooksRepository } from "./repository";
import { TutorialScope } from "./tutorial";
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
      (leaf: WorkspaceLeaf) =>
        new AtelierBooksView(
          leaf,
          this.repo,
          () => this.settings,
          () => void this.recordOcrUsage(),
          (scope) => void this.dismissTutorial(scope)
        )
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

    this.addCommand({
      id: "show-atelier-tutorial",
      name: "使い方チュートリアルを表示",
      callback: () => {
        void (async () => {
          const shelf = await this.activateBooksView();
          shelf?.startTutorial();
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

  getNormalizedOcrUsage(): {
    geminiDate: string;
    geminiCount: number;
    geminiDailyLimit: number;
  } {
    // Gemini free-tier daily quota resets at midnight Pacific Time
    let geminiDate: string;
    try {
      geminiDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Los_Angeles",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
    } catch {
      geminiDate = new Date().toISOString().slice(0, 10);
    }
    const cur = this.settings.ocrUsage;
    const geminiDailyLimit = cur?.geminiDailyLimit && cur.geminiDailyLimit > 0 ? cur.geminiDailyLimit : 250;
    return {
      geminiDate,
      geminiCount: cur?.geminiDate === geminiDate ? cur.geminiCount : 0,
      geminiDailyLimit,
    };
  }

  async recordOcrUsage(): Promise<void> {
    const usage = this.getNormalizedOcrUsage();
    usage.geminiCount += 1;
    this.settings.ocrUsage = usage;
    await this.saveSettings();
  }

  async dismissTutorial(scope: TutorialScope): Promise<void> {
    const cur = this.settings.tutorial ?? {};
    if (scope === "shelf") {
      cur.shelfDismissed = true;
    } else {
      cur.detailDismissed = true;
    }
    this.settings.tutorial = cur;
    await this.saveSettings();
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

    const renderUsageBar = (
      parent: HTMLElement,
      label: string,
      used: number,
      limit: number,
      note: string
    ) => {
      const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
      const box = parent.createDiv({ cls: "ab-usage-box" });
      const head = box.createDiv({ cls: "ab-usage-head" });
      head.createSpan({ text: label, cls: "ab-usage-label" });
      head.createSpan({
        text: `${used} / ${limit.toLocaleString()} 回（${pct}%）`,
        cls: "ab-usage-stat",
      });
      const track = box.createDiv({ cls: "ab-usage-bar" });
      const fill = track.createDiv({
        cls: `ab-usage-bar-fill${pct >= 95 ? " is-full" : pct >= 80 ? " is-warn" : ""}`,
      });
      fill.setCssStyles({ width: `${pct}%` });
      box.createDiv({ text: note, cls: "ab-usage-note" });
    };

    const usage = this.plugin.getNormalizedOcrUsage();

    new Setting(containerEl)
      .setName("Gemini API キー（OCRスキャン用）")
      .setDesc("Google AI Studioで無料発行可能。斜め撮影・影・ペン書き込み・脚注除外・ページ番号認識に対応した高速OCRを使います。")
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

    renderUsageBar(
      containerEl,
      "本日の使用量（無料枠目安）",
      usage.geminiCount,
      usage.geminiDailyLimit,
      "※1日あたりの上限は米国太平洋時間 0:00（日本時間 16〜17時頃）にリセットされます"
    );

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

    const pluginMgr = (
      this.app as unknown as {
        plugins?: {
          manifests?: Record<string, unknown>;
          enabledPlugins?: Set<string>;
        };
      }
    ).plugins;
    const relayInstalled = Boolean(pluginMgr?.manifests && "system3-relay" in pluginMgr.manifests);
    const relayEnabled = Boolean(pluginMgr?.enabledPlugins?.has("system3-relay"));

    const openRelayStore = () => {
      const a = document.createElement("a");
      a.href = "obsidian://show-plugin?id=system3-relay";
      a.click();
    };

    new Setting(containerEl)
      .setName("Relay プラグイン連携（共同読書用・任意）")
      .setDesc(
        relayEnabled
          ? "✓ Relay は有効になっています。書籍フォルダを共有して複数人でリアルタイムに抜書き・Canvasを共同編集できます。"
          : relayInstalled
            ? "Relay はインストール済みですが無効になっています。コミュニティプラグイン設定から有効化してください。"
            : "複数人で書籍フォルダをリアルタイム共有するには、公式プラグイン「Relay」の導入がおすすめです（ワンタップでインストール画面を開きます）。"
      )
      .addButton((btn) => {
        btn.setButtonText(
          relayEnabled ? "Relay を見る" : relayInstalled ? "Relay を開く" : "Relay をインストール"
        );
        if (!relayEnabled) btn.setCta();
        btn.onClick(() => openRelayStore());
      });

    new Setting(containerEl)
      .setName("自分の表示名（共有本のタグ用）")
      .setDesc("Relayでフォルダを共有している書籍で抜書きを作成すると、タグ欄に #表示名 が自動で付きます（短いニックネーム推奨）。")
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
      btn.setCssStyles({ backgroundColor: hex });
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

    new Setting(containerEl).setName("チュートリアル").setHeading();

    const notifyTutorialReset = (scope: TutorialScope) => {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_ATELIER_BOOKS)) {
        if (leaf.view instanceof AtelierBooksView) {
          leaf.view.resetAutoTutorial(scope);
        }
      }
    };

    new Setting(containerEl)
      .setName("本棚のチュートリアルを表示")
      .setDesc("ONにして本棚を開くと、操作ガイドが表示されます。")
      .addToggle((toggle) =>
        toggle
          .setValue(!Boolean(this.plugin.settings.tutorial?.shelfDismissed))
          .onChange(async (value) => {
            const cur = this.plugin.settings.tutorial ?? {};
            cur.shelfDismissed = !value;
            this.plugin.settings.tutorial = cur;
            await this.plugin.saveSettings();
            if (value) notifyTutorialReset("shelf");
          })
      );

    new Setting(containerEl)
      .setName("本の詳細のチュートリアルを表示")
      .setDesc("ONにして本の詳細ページを開くと、操作ガイドが表示されます。")
      .addToggle((toggle) =>
        toggle
          .setValue(!Boolean(this.plugin.settings.tutorial?.detailDismissed))
          .onChange(async (value) => {
            const cur = this.plugin.settings.tutorial ?? {};
            cur.detailDismissed = !value;
            this.plugin.settings.tutorial = cur;
            await this.plugin.saveSettings();
            if (value) notifyTutorialReset("detail");
          })
      );
  }
}
