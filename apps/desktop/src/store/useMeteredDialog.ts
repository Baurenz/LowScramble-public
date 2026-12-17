import { create } from 'zustand';

/**
 * Whether the "this connection is metered — how should backups go?" dialog is open.
 *
 * Its own tiny store rather than a field on `useAppStore`: two places open it (the host that asks
 * once the daemon says two days have passed, and the "Decide" button on a machine's hold note) and
 * one dialog renders it, so the two can never show two dialogs.
 *
 * `dismissedFor` remembers the metered stretch the person closed it for. The host will not pop it
 * up again for the same stretch in this window — the daemon's own 24 h snooze is what silences it
 * across restarts, and a modal that returns on every status frame would be a nag, not a question.
 */
interface MeteredDialogState {
  open: boolean;
  dismissedFor: string | undefined;
  show: () => void;
  close: (stretch?: string) => void;
}

export const useMeteredDialog = create<MeteredDialogState>((set) => ({
  open: false,
  dismissedFor: undefined,
  show: () => set({ open: true }),
  close: (stretch) => set((s) => ({ open: false, dismissedFor: stretch ?? s.dismissedFor })),
}));
