import { App, Notice, Plugin, PluginSettingTab, Setting, WorkspaceLeaf } from "obsidian";
import { registerCanvasIntegration } from "./canvas-integration";
import { AtelierSyncEngine, DEFAULT_SYNC_RELAYS } from "./p2p-sync";
import { BooksRepository } from "./repository";
import { JoinSharedBookModal } from "./sync-modal";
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
  syncEngine!: AtelierSyncEngine;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.repo = new BooksRepository(this.app, () => this.settings.booksRootFolder);
    this.syncEngine = new AtelierSyncEngine(
      this.app,
      this.repo,
      () => this.settings,
      () => this.saveSettings(),
      (bookPath) => {
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_ATELIER_BOOKS)) {
          if (leaf.view instanceof AtelierBooksView) {
            leaf.view.notifyRemoteBookUpdate(bookPath);
          }
        }
      }
    );
    this.repo.setNativeShareChecker((bookPath) => this.syncEngine.isBookShared(bookPath));

    this.registerView(
      VIEW_TYPE_ATELIER_BOOKS,
      (leaf: WorkspaceLeaf) =>
        new AtelierBooksView(
          leaf,
          this.repo,
          this.syncEngine,
          () => this.settings,
          () => this.saveSettings(),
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

    this.addCommand({
      id: "join-shared-book",
      name: "招待コードから共有本に参加",
      callback: () => {
        new JoinSharedBookModal(
          this.app,
          this.syncEngine,
          () => this.settings,
          () => this.saveSettings(),
          (bookPath) => {
            void (async () => {
              const shelf = await this.activateBooksView();
              await shelf?.openBook(bookPath);
            })();
          }
        ).open();
      },
    });

    this.registerObsidianProtocolHandler("atelier-ocr", async (params) => {
      const shelf = await this.activateBooksView();
      await shelf?.openBookAndScan(params.book);
    });

    this.registerObsidianProtocolHandler("atelier-share", async (params) => {
      if (!params.code) return;
      try {
        const { bookPath } = await this.syncEngine.joinSharedBook(params.code);
        new Notice("共有書籍を本棚に追加しました");
        const shelf = await this.activateBooksView();
        await shelf?.openBook(bookPath);
      } catch (err) {
        new Notice(err instanceof Error ? err.message : "共有書籍への参加に失敗しました");
      }
    });

    this.addSettingTab(new AtelierBooksSettingTab(this.app, this));
    registerCanvasIntegration(this, this.repo);

    this.app.workspace.onLayoutReady(() => {
      this.syncEngine.startAfterLayoutReady();

      this.registerEvent(
        this.app.vault.on("create", (f) => this.syncEngine.handleVaultCreateOrModify(f.path))
      );
      this.registerEvent(
        this.app.vault.on("modify", (f) => this.syncEngine.handleVaultCreateOrModify(f.path))
      );
      this.registerEvent(
        this.app.vault.on("delete", (f) => this.syncEngine.handleVaultDelete(f.path))
      );
      this.registerEvent(
        this.app.vault.on("rename", (f, oldPath) =>
          this.syncEngine.handleVaultRename(f.path, oldPath)
        )
      );
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          this.syncEngine.flushAllOnAppHide();
        } else if (document.visibilityState === "visible") {
          this.syncEngine.handleAppWake();
        }
      });
      this.registerDomEvent(window, "pagehide", () => {
        this.syncEngine.flushAllOnAppHide();
      });
      this.registerDomEvent(window, "online", () => {
        this.syncEngine.handleAppWake();
      });
    });
  }

  onunload(): void {
    this.syncEngine?.destroy();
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

    new Setting(containerEl).setName("共同読書・リアルタイム共有").setHeading();

    const sharedCount = Object.keys(this.plugin.settings.sharedBooks ?? {}).length;
    new Setting(containerEl)
      .setName("内蔵リアルタイム共有（P2P ＋ 暗号化分散リレー）")
      .setDesc(
        sharedCount > 0
          ? `現在 ${sharedCount} 冊を共有中。同時接続中は直接P2Pで高速同期・裏側補完し、アプリを閉じている間もAES-256暗号化リレー経由ですれ違い同期されます（外部プラグイン不要）。`
          : "外部プラグインやアカウント登録なしで、書籍フォルダ（抜書き・画像・書影・Canvas）を招待コードだけでリアルタイム＆すれ違い共有できます。"
      )
      .addButton((btn) => {
        btn.setButtonText("招待コードから参加");
        btn.setCta();
        btn.onClick(() => {
          new JoinSharedBookModal(
            this.app,
            this.plugin.syncEngine,
            () => this.plugin.settings,
            () => this.plugin.saveSettings(),
            (bookPath) => {
              void (async () => {
                const shelf = await this.plugin.activateBooksView();
                await shelf?.openBook(bookPath);
              })();
            }
          ).open();
        });
      });

    new Setting(containerEl)
      .setName("自分の表示名（共有本のタグ・接続表示用）")
      .setDesc("共有している書籍で抜書きを作成すると #表示名 タグが自動で付き、同時接続メンバーにも表示されます。")
      .addText((text) =>
        text
          .setPlaceholder("例: かつ")
          .setValue(this.plugin.settings.memberName)
          .onChange(async (value) => {
            this.plugin.settings.memberName = value.trim().replace(/^#+/, "");
            await this.plugin.saveSettings();
            this.plugin.syncEngine.broadcastMemberProfileChanged();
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
        this.plugin.syncEngine.broadcastMemberProfileChanged();
      });
    }
    colorSetting.addColorPicker((picker) => {
      picker
        .setValue(this.plugin.settings.memberColor || "#7c6bf0")
        .onChange(async (value) => {
          this.plugin.settings.memberColor = value;
          updateActiveSwatch(value);
          await this.plugin.saveSettings();
          this.plugin.syncEngine.broadcastMemberProfileChanged();
        });
      colorPickerComp = picker;
    });
    updateActiveSwatch(this.plugin.settings.memberColor || "#7c6bf0");

    new Setting(containerEl)
      .setName("分散リレーサーバー（上級者向け・通常変更不要）")
      .setDesc(`空欄の場合は検証済みの公開分散リレー（${DEFAULT_SYNC_RELAYS.slice(0, 3).join(", ")} 等）を自動併用します。`)
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SYNC_RELAYS.join(", "))
          .setValue((this.plugin.settings.customRelays ?? []).join(", "))
          .onChange(async (value) => {
            const urls = value
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter((s) => /^wss?:\/\//i.test(s));
            this.plugin.settings.customRelays = urls.length > 0 ? urls : undefined;
            await this.plugin.saveSettings();
          })
      );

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
