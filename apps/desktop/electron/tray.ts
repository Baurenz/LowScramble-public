import { Menu, Tray, nativeImage, type NativeImage } from 'electron';
import { existsSync } from 'node:fs';
import { assetPath } from './paths.js';

/** Overall app state, as reflected by the tray icon. */
/**
 * `attention` sits between `syncing` and `error` deliberately: something needs a person, but
 * nothing is broken. Without it a declined run fell through to `idle`, and the tray said
 * "everything in sync" while the dashboard said "Waiting on you" — reported from a screenshot.
 */
export type TrayState = 'idle' | 'syncing' | 'attention' | 'error' | 'disconnected' | 'upstream-down';

export interface TrayActions {
  openDashboard(): void;
  openSettings(): void;
  openConflicts(): void;
  syncNow(): void;
  setPaused(paused: boolean): void;
  toggleWindow(): void;
  quit(): void;
}

const LABELS: Record<TrayState, string> = {
  idle: 'Idle — everything in sync',
  syncing: 'Syncing…',
  attention: 'Waiting on you',
  error: 'Attention needed',
  disconnected: 'Not connected to a daemon',
  // Scramble's own API is answering 5xx. Not `error`: nothing on this device is broken, nobody must
  // act, and the daemon resumes by itself — "Attention needed" sent the user looking for a fault
  // that was not theirs (reported from a screenshot, 2026-10-21).
  'upstream-down': 'Scramble Cloud is down — resumes by itself',
};

export class TrayController {
  private tray: Tray | undefined;
  private state: TrayState = 'disconnected';
  private paused = false;
  private detail = '';
  private conflicts = 0;

  constructor(private readonly actions: TrayActions) {}

  create(): void {
    if (this.tray) return;
    this.tray = new Tray(this.icon(this.state));
    this.tray.setToolTip('LowScramble');
    // Left click toggles the dashboard; the context menu carries the real actions.
    this.tray.on('click', () => this.actions.toggleWindow());
    this.render();
  }

  /** The state currently shown (ignoring the Pause override), for callers that only re-assert when idle. */
  current(): TrayState {
    return this.state;
  }

  setState(state: TrayState, detail = ''): void {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.render();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.render();
  }

  setConflicts(count: number): void {
    if (this.conflicts === count) return;
    this.conflicts = count;
    this.render();
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = undefined;
  }

  private render(): void {
    const tray = this.tray;
    if (!tray) return;

    const effective: TrayState = this.paused ? 'idle' : this.state;
    tray.setImage(this.icon(effective));

    const status = this.paused ? 'Paused' : LABELS[this.state];
    tray.setToolTip(this.detail ? `LowScramble — ${status}\n${this.detail}` : `LowScramble — ${status}`);

    const menu = Menu.buildFromTemplate([
      { label: `LowScramble — ${status}`, enabled: false },
      ...(this.detail ? [{ label: this.detail, enabled: false }] : []),
      { type: 'separator' },
      { label: 'Open Dashboard', click: () => this.actions.openDashboard() },
      {
        label: 'Sync Now',
        enabled: this.state !== 'disconnected' && !this.paused,
        click: () => this.actions.syncNow(),
      },
      {
        label: 'Pause syncing',
        type: 'checkbox',
        checked: this.paused,
        click: (item) => this.actions.setPaused(item.checked),
      },
      ...(this.conflicts > 0
        ? ([
            { type: 'separator' as const },
            {
              label: `Resolve ${this.conflicts} conflict${this.conflicts === 1 ? '' : 's'}…`,
              click: () => this.actions.openConflicts(),
            },
          ] as const)
        : []),
      { type: 'separator' },
      { label: 'Settings', click: () => this.actions.openSettings() },
      { type: 'separator' },
      { label: 'Quit LowScramble', click: () => this.actions.quit() },
    ]);
    tray.setContextMenu(menu);
  }

  /**
   * One PNG per state. On macOS a template image is used instead so the icon follows the menu-bar
   * appearance; template rendering makes the state colour invisible there, so the tooltip and menu
   * header carry the state in words as well.
   */
  private icon(state: TrayState): NativeImage {
    // `attention` has no asset of its own yet, and the fallback below is an EMPTY image — i.e. an
    // invisible tray icon, which is worse than a slightly wrong colour. Borrow `error`'s until one
    // is drawn: both mean "look at me", and the tooltip carries the real distinction in words.
    // `upstream-down` borrows the grey `disconnected` icon for the same reason: Scramble is
    // unreachable, which is not the red "something here is broken".
    const asset = state === 'attention' ? 'error' : state === 'upstream-down' ? 'disconnected' : state;
    const file =
      process.platform === 'darwin' ? assetPath('tray', 'trayTemplate.png') : assetPath('tray', `${asset}.png`);
    if (!existsSync(file)) {
      // An empty image still yields a clickable tray entry rather than crashing at startup.
      console.warn('[tray] icon missing:', file);
      return nativeImage.createEmpty();
    }
    const image = nativeImage.createFromPath(file);
    if (process.platform === 'darwin') image.setTemplateImage(true);
    return image;
  }
}
