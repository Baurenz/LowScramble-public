/**
 * Disk/partition imaging — Phase 2. This file is the STUB: stable interfaces only, so the engine
 * and UI can reference imaging without it being implemented yet. See the vault IMAGING.md
 * (docs/README.md has the pointer).
 *
 * The design streams block data through the crypt layer to Scramble without staging the whole
 * image:  partclone/dd → zstd → rclone rcat → cryptRemote:images/<host>/<ts>.img.zst
 */

export type ImagingTool = 'partclone' | 'dd' | 'dism' | 'wbadmin';

export interface ImageTarget {
  /** e.g. `/dev/nvme0n1p2` (Linux) or `C:` (Windows). */
  source: string;
  /** Vault (crypt remote) that receives the encrypted image stream. */
  vaultId: string;
  /** Keep the newest N versions for this target. */
  retain: number;
}

export interface ImagingBackend {
  readonly tool: ImagingTool;
  /** Whether this backend can run on the current platform/source. */
  supports(target: ImageTarget): Promise<boolean>;
  /** Phase 2: begin a streamed, encrypted image job. */
  capture?(target: ImageTarget): Promise<void>;
}

// TODO(phase2): LinuxPartcloneBackend, WindowsDismBackend, retention + restore docs.
export {};
