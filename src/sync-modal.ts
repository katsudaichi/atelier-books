import { App, Modal, Notice, setIcon } from "obsidian";
import type { AtelierSyncEngine, RoomSyncStatus } from "./p2p-sync";
import type { AtelierBooksSettings, BookRecord } from "./types";

function formatRelativeTime(ts: number | null): string {
  if (!ts) return "未同期";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return "たった今";
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分前`;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.className = "ab-offscreen-file-input";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      return true;
    } catch {
      return false;
    }
  }
}

export class BookShareModal extends Modal {
  private unsub: (() => void) | null = null;
  private isBusy = false;

  constructor(
    app: App,
    private book: BookRecord,
    private syncEngine: AtelierSyncEngine,
    private getSettings: () => AtelierBooksSettings,
    private saveSettings: () => Promise<void>,
    private onChanged?: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("ab-sync-modal");
    this.renderContent();
    this.unsub = this.syncEngine.onStatusChange(() => {
      if (!this.isBusy && this.contentEl.isConnected) {
        this.renderStatusDynamicParts();
      }
    });
  }

  onClose(): void {
    this.unsub?.();
    this.unsub = null;
    this.contentEl.empty();
  }

  private statusHostEl: HTMLElement | null = null;

  private renderContent(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.statusHostEl = null;

    const status = this.syncEngine.getStatusForBook(this.book.id);
    if (!status) {
      this.titleEl.setText("この本をリアルタイム共有");
      this.renderUnsharedState(contentEl);
    } else {
      this.titleEl.setText("リアルタイム共有中");
      this.renderSharedState(contentEl, status);
    }
  }

  private renderUnsharedState(parent: HTMLElement): void {
    const desc = parent.createDiv({ cls: "ab-sync-desc" });
    desc.createEl("p", {
      text: `「${this.book.meta.title}」の抜書き・画像・書影・Canvas をメンバーと暗号化共有します。`,
    });

    const points = parent.createDiv({ cls: "ab-sync-points" });
    const addPoint = (icon: string, title: string, sub: string) => {
      const row = points.createDiv({ cls: "ab-sync-point" });
      const ic = row.createDiv({ cls: "ab-sync-point-icon" });
      setIcon(ic, icon);
      const body = row.createDiv({ cls: "ab-sync-point-body" });
      body.createDiv({ text: title, cls: "ab-sync-point-title" });
      body.createDiv({ text: sub, cls: "ab-sync-point-sub" });
    };
    addPoint(
      "zap",
      "同時接続中は直接P2Pで高速同期",
      "開いているメンバー同士は直接つながり、高画質画像や過去データも裏側で自動補完します。"
    );
    addPoint(
      "cloud-upload",
      "アプリを閉じていても「すれ違い自動同期」",
      "編集内容はAES-256で暗号化され分散リレーに一時保持されるため、後から開いた相手にも自動で届きます。"
    );

    const settings = this.getSettings();
    const fieldWrap = parent.createDiv({ cls: "ab-sync-field" });
    fieldWrap.createEl("label", {
      text: "自分の表示名（抜書きの #名前 タグ・接続表示用）",
      cls: "ab-sync-label",
    });
    const nameInput = fieldWrap.createEl("input", {
      type: "text",
      cls: "ab-sync-input",
      placeholder: "例: かつ",
      value: settings.memberName,
    });

    const actions = parent.createDiv({ cls: "ab-sync-actions" });
    const cancelBtn = actions.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-ghost",
      text: "キャンセル",
    });
    cancelBtn.addEventListener("click", () => this.close());

    const startBtn = actions.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-primary",
      text: "共有を開始して招待コードをコピー",
    });
    startBtn.addEventListener("click", async () => {
      if (this.isBusy) return;
      this.isBusy = true;
      startBtn.disabled = true;
      startBtn.setText("暗号化ルームを作成中…");
      try {
        const nextName = nameInput.value.trim().replace(/^#+/, "");
        if (nextName !== settings.memberName) {
          settings.memberName = nextName;
          await this.saveSettings();
        }
        const created = await this.syncEngine.shareBook(this.book.id, this.book.meta.title);
        await copyTextToClipboard(created.inviteCode);
        new Notice("共有を開始し、招待コードをコピーしました");
        this.onChanged?.();
        this.isBusy = false;
        this.renderContent();
      } catch (err) {
        console.error(err);
        new Notice("共有の開始に失敗しました");
        this.isBusy = false;
        startBtn.disabled = false;
        startBtn.setText("共有を開始して招待コードをコピー");
      }
    });
  }

  private renderSharedState(parent: HTMLElement, initialStatus: RoomSyncStatus): void {
    this.statusHostEl = parent.createDiv({ cls: "ab-sync-status-card" });
    this.populateStatusCard(this.statusHostEl, initialStatus);

    const codeSection = parent.createDiv({ cls: "ab-sync-field" });
    codeSection.createEl("label", {
      text: "招待コード（共有したい相手に送ってください）",
      cls: "ab-sync-label",
    });
    const codeRow = codeSection.createDiv({ cls: "ab-sync-code-row" });
    const codeInput = codeRow.createEl("input", {
      type: "text",
      cls: "ab-sync-input ab-sync-code-input",
      value: initialStatus.inviteCode,
      attr: { readonly: "true" },
    });
    codeInput.addEventListener("click", () => codeInput.select());

    const copyBtn = codeRow.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-primary",
      text: "コピー",
    });
    copyBtn.addEventListener("click", async () => {
      const ok = await copyTextToClipboard(initialStatus.inviteCode);
      if (ok) {
        copyBtn.setText("コピー済");
        new Notice("招待コードをコピーしました");
        window.setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.setText("コピー");
        }, 1600);
      }
    });

    const footer = parent.createDiv({ cls: "ab-sync-footer-row" });
    const unshareBtn = footer.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-danger-ghost",
      text: "この端末での共有を解除",
    });
    unshareBtn.addEventListener("click", async () => {
      if (this.isBusy) return;
      this.isBusy = true;
      await this.syncEngine.unshareBook(this.book.id);
      new Notice("共有を解除しました（ローカルの書籍データはそのまま残ります）");
      this.isBusy = false;
      this.onChanged?.();
      this.close();
    });

    const rightBtns = footer.createDiv({ cls: "ab-sync-footer-right" });
    const resyncBtn = rightBtns.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-ghost",
      text: "今すぐ再同期",
    });
    resyncBtn.addEventListener("click", async () => {
      if (this.isBusy) return;
      this.isBusy = true;
      resyncBtn.disabled = true;
      resyncBtn.setText("同期中…");
      try {
        await this.syncEngine.forceResyncBook(this.book.id);
      } finally {
        this.isBusy = false;
        if (resyncBtn.isConnected) {
          resyncBtn.disabled = false;
          resyncBtn.setText("今すぐ再同期");
        }
        this.renderStatusDynamicParts();
      }
    });

    const closeBtn = rightBtns.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-ghost",
      text: "閉じる",
    });
    closeBtn.addEventListener("click", () => this.close());
  }

  private renderStatusDynamicParts(): void {
    if (!this.statusHostEl || !this.statusHostEl.isConnected) return;
    const status = this.syncEngine.getStatusForBook(this.book.id);
    if (!status) return;
    this.statusHostEl.empty();
    this.populateStatusCard(this.statusHostEl, status);
  }

  private populateStatusCard(host: HTMLElement, status: RoomSyncStatus): void {
    const top = host.createDiv({ cls: "ab-sync-status-head" });
    const dot = top.createSpan({
      cls:
        status.p2pCount > 0
          ? "ab-sync-dot is-p2p"
          : status.onlinePeers.length > 0
            ? "ab-sync-dot is-online"
            : status.connectedRelays > 0
              ? "ab-sync-dot is-relay"
              : "ab-sync-dot is-offline",
    });
    void dot;

    let headline = "";
    if (status.p2pCount > 0) {
      headline = `リアルタイムP2P接続中（他 ${status.onlinePeers.length} 人オンライン）`;
    } else if (status.onlinePeers.length > 0) {
      headline = `リアルタイム接続中（他 ${status.onlinePeers.length} 人オンライン）`;
    } else if (status.connectedRelays > 0) {
      headline = `すれ違い自動同期ON（分散リレー ${status.connectedRelays} 台待機中）`;
    } else {
      headline = "リレー接続を待機中（オフライン編集は自動保存されます）";
    }
    top.createSpan({ text: headline, cls: "ab-sync-status-title" });

    const meta = host.createDiv({ cls: "ab-sync-status-meta" });
    const syncParts = [`最終同期: ${formatRelativeTime(status.lastSyncedAt)}`];
    if (status.syncingBlobs > 0) {
      syncParts.push(`画像を裏側で同期中 (${status.syncingBlobs})`);
    }
    meta.setText(syncParts.join("  ·  "));

    const peersRow = host.createDiv({ cls: "ab-sync-peers" });
    const mySettings = this.getSettings();
    const myChip = peersRow.createSpan({ cls: "ab-sync-peer-chip is-self" });
    const myDot = myChip.createSpan({ cls: "ab-sync-peer-dot" });
    myDot.setCssStyles({ backgroundColor: mySettings.memberColor || "#7c6bf0" });
    myChip.createSpan({
      text: `${mySettings.memberName.trim() || "自分"}（この端末）`,
    });

    for (const p of status.onlinePeers) {
      const chip = peersRow.createSpan({ cls: "ab-sync-peer-chip" });
      const pDot = chip.createSpan({ cls: "ab-sync-peer-dot" });
      pDot.setCssStyles({ backgroundColor: p.color || "#3b82f6" });
      chip.createSpan({
        text: p.p2pConnected ? `${p.name} (P2P)` : p.name,
      });
    }
  }
}

export class JoinSharedBookModal extends Modal {
  private isJoining = false;

  constructor(
    app: App,
    private syncEngine: AtelierSyncEngine,
    private getSettings: () => AtelierBooksSettings,
    private saveSettings: () => Promise<void>,
    private onJoined?: (bookPath: string) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("ab-sync-modal");
    this.titleEl.setText("招待コードから共有本に参加");

    const { contentEl } = this;
    contentEl.empty();

    const desc = contentEl.createDiv({ cls: "ab-sync-desc" });
    desc.createEl("p", {
      text: "共有相手から受け取った招待コード（abshare1:...）を貼り付けると、本棚に書籍・抜書き・画像・Canvas が自動追加され同期が始まります。",
    });

    const codeField = contentEl.createDiv({ cls: "ab-sync-field" });
    codeField.createEl("label", { text: "招待コード", cls: "ab-sync-label" });
    const codeRow = codeField.createDiv({ cls: "ab-sync-code-row" });
    const codeInput = codeRow.createEl("input", {
      type: "text",
      cls: "ab-sync-input ab-sync-code-input",
      placeholder: "abshare1:...",
      attr: { autocomplete: "off", spellcheck: "false" },
    });

    const pasteBtn = codeRow.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-ghost",
      text: "貼り付け",
    });
    pasteBtn.addEventListener("click", async () => {
      try {
        const clip = await navigator.clipboard.readText();
        if (clip.trim()) {
          codeInput.value = clip.trim();
          codeInput.focus();
        }
      } catch {
        codeInput.focus();
      }
    });

    const settings = this.getSettings();
    const nameField = contentEl.createDiv({ cls: "ab-sync-field" });
    nameField.createEl("label", {
      text: "自分の表示名（抜書きの #名前 タグ・接続表示用）",
      cls: "ab-sync-label",
    });
    const nameInput = nameField.createEl("input", {
      type: "text",
      cls: "ab-sync-input",
      placeholder: "例: かつ",
      value: settings.memberName,
    });

    const errEl = contentEl.createDiv({ cls: "ab-sync-error" });
    errEl.setCssStyles({ display: "none" });

    const actions = contentEl.createDiv({ cls: "ab-sync-actions" });
    const cancelBtn = actions.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-ghost",
      text: "キャンセル",
    });
    cancelBtn.addEventListener("click", () => this.close());

    const joinBtn = actions.createEl("button", {
      type: "button",
      cls: "ab-sync-btn is-primary",
      text: "参加して本棚に追加",
    });

    const doJoin = async () => {
      if (this.isJoining) return;
      const raw = codeInput.value.trim();
      if (!raw) {
        errEl.setText("招待コードを入力してください");
        errEl.setCssStyles({ display: "block" });
        return;
      }
      this.isJoining = true;
      errEl.setCssStyles({ display: "none" });
      joinBtn.disabled = true;
      joinBtn.setText("暗号化データを取得中…");

      try {
        const nextName = nameInput.value.trim().replace(/^#+/, "");
        if (nextName !== settings.memberName) {
          settings.memberName = nextName;
          await this.saveSettings();
        }
        const { bookPath } = await this.syncEngine.joinSharedBook(raw);
        new Notice("共有書籍を本棚に追加しました");
        this.close();
        this.onJoined?.(bookPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "参加に失敗しました";
        errEl.setText(msg);
        errEl.setCssStyles({ display: "block" });
        this.isJoining = false;
        joinBtn.disabled = false;
        joinBtn.setText("参加して本棚に追加");
      }
    };

    joinBtn.addEventListener("click", () => void doJoin());
    codeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void doJoin();
      }
    });

    window.setTimeout(() => codeInput.focus(), 50);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
