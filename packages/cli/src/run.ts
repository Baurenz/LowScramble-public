/**
 * Plan execution — the only module that talks to the daemon and the only one that prints.
 *
 * Everything it prints comes from `format.ts` (pure) and every failure it raises is a `CliError`
 * (which carries the exit code), so `main.ts` stays a five-line shell.
 */
import type {
  ControlClient,
  ControlEvent,
  ControlOp,
  ControlRequest,
  ControlSocketTarget,
  ResultOf,
  RestoreProofReport,
  SyncProgress,
} from '@lowscramble/ipc';
import type { CommandPlan, GlobalOptions } from './args.js';
import { makeColors, type Colors } from './colors.js';
import { resolveTarget, toTransportError } from './connect.js';
import { hostname } from 'node:os';
import { ControlClient as RemoteControlClient } from '@lowscramble/ipc';
import { CliError, EXIT_FAILED, EXIT_OK, UsageError, controlErrorHint, fromControlError } from './errors.js';
import {
  formatActivityLine,
  formatActivityList,
  formatConflictList,
  formatEventLine,
  formatFolderList,
  formatProgressLine,
  formatRelative,
  formatSettings,
  formatStatus,
  formatVaultList,
  isTerminalPhase,
} from './format.js';
import { renderHelp } from './help.js';
import { Prompter, secretTwice } from './prompt.js';
import { runRestore } from './restore.js';
import { runVerify } from './verify.js';

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  colors: Colors;
  json: boolean;
  now: () => number;
  /** Registers a Ctrl-C handler for the follow loops; returns a de-registration function. */
  onInterrupt: (fn: () => void) => () => void;
}

export interface RunContext {
  client: ControlClient;
  target: ControlSocketTarget;
  prompter: Prompter;
  io: Io;
  global: GlobalOptions;
  version: string;
}

/** Send one request, unwrap `ControlResponse`, and translate every failure mode into a CliError. */
async function call<Op extends ControlOp>(
  ctx: RunContext,
  req: Extract<ControlRequest, { op: Op }>,
): Promise<ResultOf<Op>> {
  let res;
  try {
    res = await ctx.client.request<ResultOf<Op>>(req);
  } catch (err) {
    const transport = toTransportError(err, ctx.target);
    if (transport !== undefined) throw transport;
    // The server answers transport-level rejections (401/403/413/…) in plain text, so they surface
    // here as a generic Error rather than a typed ControlResponse. Give the auth ones the same
    // actionable treatment as a typed `unauthorized`.
    const message = err instanceof Error ? err.message : String(err);
    const httpStatus = /control request failed: HTTP (\d+)/.exec(message)?.[1];
    if (httpStatus === '401' || httpStatus === '403') {
      const hint = controlErrorHint('unauthorized');
      throw new CliError(`the daemon rejected this connection (HTTP ${httpStatus})`, {
        exitCode: EXIT_FAILED,
        code: 'unauthorized',
        ...(hint !== undefined ? { hint } : {}),
      });
    }
    throw new CliError(message, { exitCode: EXIT_FAILED });
  }
  if (!res.ok) throw fromControlError(res.error?.code, res.error?.message);
  return (res.data ?? {}) as ResultOf<Op>;
}

function emit(ctx: RunContext, data: unknown, human: () => string): void {
  ctx.io.out(ctx.io.json ? JSON.stringify(data, null, 2) : human());
}

function ok(ctx: RunContext, data: unknown, message: string): void {
  emit(ctx, data, () => `${ctx.io.colors.green('ok')}  ${message}`);
}

/**
 * Deliver one verify result to the daemon that owns the machine. That is the local one unless
 * `--record-to` names another (a test run on lowprime proves a restore point of lowstudio).
 */
async function recordProof(
  ctx: RunContext,
  record: { machineId: string; host?: string; port?: number },
  report: RestoreProofReport,
): Promise<void> {
  let rctx = ctx;
  if (record.host !== undefined) {
    const global: GlobalOptions = { ...ctx.global, host: record.host, ...(record.port !== undefined ? { port: record.port } : {}) };
    const target = resolveTarget(global);
    const token = process.env['SCRAMBLESYNC_RECORD_TOKEN'];
    if (token === undefined || token === '') {
      throw new UsageError(
        'recording to another machine needs its bearer token',
        'export it as $SCRAMBLESYNC_RECORD_TOKEN — never pass a token as a command-line argument.',
      );
    }
    rctx = { ...ctx, target, client: new RemoteControlClient({ target, token }) };
  }
  await call<'backup.proof'>(rctx, { op: 'backup.proof', machineId: record.machineId, proof: report });
}

export async function execute(plan: CommandPlan, ctx: RunContext): Promise<number> {
  const c = ctx.io.colors;
  const now = ctx.io.now();

  switch (plan.kind) {
    case 'help': {
      ctx.io.out(renderHelp(plan.topic, c));
      return EXIT_OK;
    }

    case 'version': {
      emit(ctx, { version: ctx.version }, () => ctx.version);
      return EXIT_OK;
    }

    case 'status': {
      const status = await call<'status'>(ctx, { op: 'status' });
      emit(ctx, status, () => formatStatus(status, c, now));
      // A degraded daemon is a real, actionable condition — a script polling `status` should be
      // able to notice it from the exit code alone.
      return status.health === 'degraded' || status.health === 'logged-out' ? EXIT_FAILED : EXIT_OK;
    }

    case 'login': {
      const password = await ctx.prompter.secret(`Password for ${plan.email}: `);
      if (password === '') throw new UsageError('no password entered');
      const res = await call<'login'>(ctx, { op: 'login', email: plan.email, password });
      if (res.needsVerification) {
        const code = await ctx.prompter.secret('Two-factor code: ');
        if (code === '') throw new UsageError('no verification code entered');
        await call<'login.verify'>(ctx, { op: 'login.verify', code });
      }
      ok(ctx, { ok: true, email: plan.email, verified: res.needsVerification }, `logged in as ${plan.email}`);
      return EXIT_OK;
    }

    case 'logout': {
      await call<'logout'>(ctx, { op: 'logout' });
      ok(ctx, { ok: true }, 'logged out — vault keys are untouched');
      return EXIT_OK;
    }

    case 'vault.list': {
      const res = await call<'vault.list'>(ctx, { op: 'vault.list' });
      emit(ctx, res.vaults, () => formatVaultList(res.vaults, c, now));
      return EXIT_OK;
    }

    case 'vault.add': {
      // ADR-0014: no passphrase unless the user asked for our own layer — and then it is required.
      // Prompting unconditionally is what would make every CLI-created vault a passphrase vault.
      const passphrase = plan.extraEncryption
        ? await secretTwice(
            ctx.prompter,
            `Passphrase for vault "${plan.name}": `,
            'Repeat passphrase: ',
          )
        : undefined;
      const res = await call<'vault.create'>(ctx, {
        op: 'vault.create',
        input: {
          name: plan.name,
          defaultMode: plan.mode,
          encryption: plan.extraEncryption ? 'passphrase' : 'scramble',
          ...(passphrase !== undefined ? { passphrase } : {}),
          ...(plan.scrambleRemotePath !== undefined ? { scrambleRemotePath: plan.scrambleRemotePath } : {}),
        },
      });
      emit(ctx, res.vault, () =>
        [
          `${c.green('ok')}  created vault ${c.bold(res.vault.name)}`,
          `    id            ${res.vault.id}`,
          `    remote path   ${res.vault.scrambleRemotePath}`,
          `    default mode  ${res.vault.defaultMode}`,
          `    encryption    ${res.vault.encryption === 'passphrase' ? 'Scramble E2E + your passphrase' : 'Scramble end-to-end'}`,
          '',
          c.dim(`next: lowscramble folder add ${res.vault.id} <localPath>`),
          ...(res.vault.encryption === 'passphrase'
            ? [c.yellow("keep the passphrase safe — without it this vault's contents cannot be recovered.")]
            : []),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'vault.rm': {
      if (plan.deleteRemote) {
        // Irreversible: this destroys the ciphertext in Scramble Cloud. A typed confirmation of
        // the exact id is the only accepted consent — deliberately not skippable with -y, and
        // deliberately impossible to script.
        if (!ctx.prompter.interactive) {
          throw new UsageError(
            '--delete-remote requires an interactive terminal',
            'it destroys the vault\'s ciphertext in Scramble Cloud and must be confirmed by typing the vault id.',
          );
        }
        ctx.io.err(
          c.red(`This will DESTROY the encrypted contents of vault ${plan.vaultId} in Scramble Cloud.`),
        );
        ctx.io.err(c.red('It cannot be undone. Local files are not touched.'));
        const typed = await ctx.prompter.line('Type the vault id to confirm: ');
        if (typed !== plan.vaultId) throw new UsageError('confirmation did not match — nothing was deleted');
      } else if (!ctx.global.yes && ctx.prompter.interactive) {
        const confirmed = await ctx.prompter.confirm(
          `Remove vault ${plan.vaultId} from this device? (its cloud data is kept)`,
        );
        if (!confirmed) {
          ctx.io.err('aborted');
          return EXIT_OK;
        }
      }
      await call<'vault.delete'>(ctx, {
        op: 'vault.delete',
        vaultId: plan.vaultId,
        deleteRemote: plan.deleteRemote,
      });
      ok(
        ctx,
        { ok: true, vaultId: plan.vaultId, deletedRemote: plan.deleteRemote },
        plan.deleteRemote
          ? `vault ${plan.vaultId} removed and its cloud contents destroyed`
          : `vault ${plan.vaultId} removed from this device (cloud contents kept)`,
      );
      return EXIT_OK;
    }

    case 'vault.unlock': {
      const passphrase = await ctx.prompter.secret(`Passphrase for vault ${plan.vaultId}: `);
      if (passphrase === '') throw new UsageError('no passphrase entered');
      const res = await call<'vault.unlock'>(ctx, { op: 'vault.unlock', vaultId: plan.vaultId, passphrase });
      ok(ctx, res, `vault ${plan.vaultId} is now ${res.state}`);
      return EXIT_OK;
    }

    case 'vault.lock': {
      const res = await call<'vault.lock'>(ctx, { op: 'vault.lock', vaultId: plan.vaultId });
      ok(ctx, res, `vault ${plan.vaultId} is now ${res.state}`);
      return EXIT_OK;
    }

    case 'folder.add': {
      const res = await call<'folder.add'>(ctx, {
        op: 'folder.add',
        input: {
          vaultId: plan.vaultId,
          localPath: plan.localPath,
          ...(plan.remoteSubpath !== undefined ? { remoteSubpath: plan.remoteSubpath } : {}),
          ...(plan.mode !== undefined ? { mode: plan.mode } : {}),
        },
      });
      emit(ctx, res.pair, () =>
        [
          `${c.green('ok')}  added folder pair ${c.bold(res.pair.id)}`,
          `    local   ${res.pair.localPath}`,
          `    remote  ${res.pair.remoteSubpath}`,
          `    mode    ${res.pair.mode}${
            res.pair.mode === 'sync' ? c.dim('  (two-way — deletes propagate to the cloud)') : c.dim('  (one-way local→cloud)')
          }`,
          '',
          c.dim(`next: lowscramble sync resync ${plan.vaultId} ${res.pair.id}   # build the bisync baseline`),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'folder.list': {
      const status = await call<'status'>(ctx, { op: 'status' });
      const vault = status.vaults.find((v) => v.id === plan.vaultId || v.name === plan.vaultId);
      if (vault === undefined) {
        throw new CliError(`no vault "${plan.vaultId}"`, {
          exitCode: EXIT_FAILED,
          code: 'not_found',
          hint: 'list the configured vaults with: lowscramble vault list',
        });
      }
      emit(ctx, vault.folders, () => formatFolderList(vault.name, vault.folders, c, now));
      return EXIT_OK;
    }

    case 'folder.rm': {
      if (!ctx.global.yes && ctx.prompter.interactive) {
        const confirmed = await ctx.prompter.confirm(
          `Stop syncing folder pair ${plan.pairId}? (no files are deleted)`,
        );
        if (!confirmed) {
          ctx.io.err('aborted');
          return EXIT_OK;
        }
      }
      await call<'folder.remove'>(ctx, { op: 'folder.remove', vaultId: plan.vaultId, pairId: plan.pairId });
      ok(ctx, { ok: true, vaultId: plan.vaultId, pairId: plan.pairId }, `folder pair ${plan.pairId} removed`);
      return EXIT_OK;
    }

    case 'folder.priority': {
      const res = await call<'folder.update'>(ctx, {
        op: 'folder.update',
        vaultId: plan.vaultId,
        pairId: plan.pairId,
        patch: { uploadPriority: plan.priority },
      });
      ok(
        ctx,
        res.pair,
        `folder pair ${plan.pairId} now goes ${plan.priority === 'normal' ? 'in the usual order' : plan.priority}`,
      );
      return EXIT_OK;
    }

    case 'sync.now':
      return runSyncNow(plan, ctx);

    case 'sync.cancel': {
      const res = await call<'sync.cancel'>(ctx, {
        op: 'sync.cancel',
        vaultId: plan.vaultId,
        ...(plan.pairId !== undefined ? { pairId: plan.pairId } : {}),
      });
      emit(ctx, res, () =>
        res.cancelled.length === 0
          ? c.dim('nothing was running')
          : `${c.green('ok')}  cancelled ${res.cancelled.length} job(s): ${res.cancelled.join(', ')}`,
      );
      return EXIT_OK;
    }

    case 'sync.resync': {
      const res = await call<'sync.resync'>(ctx, {
        op: 'sync.resync',
        vaultId: plan.vaultId,
        pairId: plan.pairId,
      });
      if (ctx.global.follow) return followJobs(ctx, [res.jobId]);
      emit(ctx, res, () =>
        [
          `${c.green('ok')}  baseline rebuild queued (job ${res.jobId})`,
          c.dim('follow it with: lowscramble activity -f'),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'sync.decide': {
      const res = await call<'sync.decide'>(ctx, {
        op: 'sync.decide',
        vaultId: plan.vaultId,
        pairId: plan.pairId,
        choice: plan.choice,
      });
      if (res.jobId !== undefined && ctx.global.follow) return followJobs(ctx, [res.jobId]);
      emit(ctx, res, () => {
        if (res.jobId !== undefined) return `${c.green('ok')}  started (job ${res.jobId})`;
        if (res.resumesAt !== undefined) {
          return `${c.green('ok')}  it starts on its own ${formatRelative(new Date(res.resumesAt).toISOString(), now)}`;
        }
        return `${c.green('ok')}  noted`;
      });
      return EXIT_OK;
    }

    case 'sync.unstage': {
      await call<'sync.unstage'>(ctx, {
        op: 'sync.unstage',
        vaultId: plan.vaultId,
        pairId: plan.pairId,
      });
      ok(
        ctx,
        { ok: true, vaultId: plan.vaultId, pairId: plan.pairId },
        `folder pair ${plan.pairId} is no longer sent in daily parts`,
      );
      return EXIT_OK;
    }

    case 'conflict.list': {
      const res = await call<'conflict.list'>(ctx, {
        op: 'conflict.list',
        ...(plan.vaultId !== undefined ? { vaultId: plan.vaultId } : {}),
      });
      emit(ctx, res.conflicts, () => formatConflictList(res.conflicts, c, now));
      // Unresolved conflicts are a state that needs a human — surface it in the exit code so a
      // cron/monitoring wrapper can alert on it.
      return res.conflicts.length > 0 ? EXIT_FAILED : EXIT_OK;
    }

    case 'conflict.resolve': {
      await call<'conflict.resolve'>(ctx, {
        op: 'conflict.resolve',
        vaultId: plan.vaultId,
        pairId: plan.pairId,
        path: plan.path,
        keep: plan.keep,
      });
      ok(
        ctx,
        { ok: true, path: plan.path, keep: plan.keep },
        `kept the ${plan.keep} version of ${plan.path}`,
      );
      return EXIT_OK;
    }

    case 'activity':
      return runActivity(plan.limit, ctx);

    case 'verify': {
      const rec = plan.record;
      return runVerify(plan, {
        io: ctx.io,
        json: ctx.io.json,
        status: () => call<'status'>(ctx, { op: 'status' }),
        ...(rec !== undefined
          ? {
              record: (report) => recordProof(ctx, rec, report),
              reporter: hostname(),
            }
          : {}),
      });
    }

    case 'proof': {
      const res = await call<'backup.proof'>(ctx, {
        op: 'backup.proof',
        machineId: plan.machineId,
        proof: {
          tier: plan.tier,
          ok: plan.ok,
          ...(plan.snapshotId !== undefined ? { snapshotId: plan.snapshotId } : {}),
          message: plan.message,
          ...(plan.reporter !== undefined ? { reporter: plan.reporter } : {}),
        },
      });
      emit(ctx, res.proof, () => `${c.green('ok')}  recorded; the card now reads: ${res.proof.state}${res.proof.tier !== undefined ? ` (${res.proof.tier})` : ''}`);
      return EXIT_OK;
    }

    case 'restore':
      return runRestore(plan, { io: ctx.io, status: () => call<'status'>(ctx, { op: 'status' }) });

    case 'settings.get': {
      const res = await call<'settings.get'>(ctx, { op: 'settings.get' });
      emit(ctx, res, () => formatSettings(res, c));
      return EXIT_OK;
    }

    case 'settings.set': {
      const res = await call<'settings.set'>(ctx, { op: 'settings.set', patch: plan.patch });
      const [key, value] = Object.entries(plan.patch)[0] ?? ['', ''];
      // A field that is stored but not yet in effect must say so. Reporting only "key = value"
      // would tell the user the daemon is now using a binary it will not pick up until it restarts.
      const pending = res.restartRequired ?? [];
      const note =
        pending.length > 0
          ? ` (takes effect when the daemon restarts: ${pending.join(', ')})`
          : '';
      ok(ctx, { ok: true, patch: plan.patch, ...(pending.length > 0 ? { restartRequired: pending } : {}) },
        `${key} = ${value === null ? '(resolve via PATH)' : String(value)}${note}`);
      return EXIT_OK;
    }
  }
}

// ── follow loops ─────────────────────────────────────────────────────────────

/**
 * Subscribe BEFORE issuing the request that produces the events we want to watch — otherwise a
 * fast job can finish between the response and the subscription and the CLI would hang forever.
 */
async function runSyncNow(
  plan: Extract<CommandPlan, { kind: 'sync.now' }>,
  ctx: RunContext,
): Promise<number> {
  const c = ctx.io.colors;
  const req: Extract<ControlRequest, { op: 'sync.now' }> = {
    op: 'sync.now',
    vaultId: plan.vaultId,
    ...(plan.pairId !== undefined ? { pairId: plan.pairId } : {}),
  };

  if (!ctx.global.follow) {
    const res = await call<'sync.now'>(ctx, req);
    emit(ctx, res, () =>
      res.jobIds.length === 0
        ? c.dim('nothing to do — no enabled folder pairs matched')
        : [
            `${c.green('ok')}  queued ${res.jobIds.length} job(s)`,
            c.dim(`follow with: lowscramble sync now ${plan.vaultId}${plan.pairId ? ` ${plan.pairId}` : ''} -f`),
          ].join('\n'),
    );
    return EXIT_OK;
  }

  const buffered: SyncProgress[] = [];
  let jobIds: string[] | undefined;
  const pending = new Set<string>();
  const outcomes = new Map<string, SyncProgress>();

  return withStream(ctx, {
    onEvent: (ev, done) => {
      if (ev.type === 'activity') {
        ctx.io.err(formatActivityLine(ev.entry, c));
        return;
      }
      if (ev.type !== 'sync.progress') return;
      const p = ev.progress;
      if (jobIds === undefined) {
        buffered.push(p);
        return;
      }
      if (!pending.has(p.jobId) && !outcomes.has(p.jobId)) return;
      renderProgress(ctx, p);
      if (isTerminalPhase(p.phase)) {
        pending.delete(p.jobId);
        outcomes.set(p.jobId, p);
        if (pending.size === 0) done();
      }
    },
    start: async (done) => {
      const res = await call<'sync.now'>(ctx, req);
      jobIds = res.jobIds;
      if (jobIds.length === 0) {
        ctx.io.err(c.dim('nothing to do — no enabled folder pairs matched'));
        done();
        return;
      }
      for (const id of jobIds) pending.add(id);
      // Replay whatever arrived while the request was still in flight.
      for (const p of buffered) {
        if (!pending.has(p.jobId)) continue;
        renderProgress(ctx, p);
        if (isTerminalPhase(p.phase)) {
          pending.delete(p.jobId);
          outcomes.set(p.jobId, p);
        }
      }
      buffered.length = 0;
      if (pending.size === 0) done();
    },
    // The exit code is computed identically in --json mode: a script that follows a sync must be
    // able to tell success from "ended in error/conflict" without parsing the event stream.
    finish: () => {
      let failed = 0;
      let conflicted = 0;
      for (const p of outcomes.values()) {
        if (p.phase === 'error') failed++;
        if (p.phase === 'conflict') conflicted++;
      }
      const say = (line: string): void => {
        if (!ctx.io.json) ctx.io.err(line);
      };
      // Interrupted (Ctrl-C) with work still queued: the jobs keep running daemon-side, so this
      // is not a failure of the sync — only of our watching of it.
      if (pending.size > 0) {
        say(c.dim(`still running: ${[...pending].join(', ')} — follow with \`lowscramble activity -f\``));
        return EXIT_OK;
      }
      if (failed > 0) {
        say(c.red(`${failed} job(s) failed`));
        return EXIT_FAILED;
      }
      if (conflicted > 0) {
        say(
          c.magenta(`${conflicted} job(s) hit conflicts — both versions were kept, nothing was overwritten`),
        );
        say(c.dim(`inspect them with: lowscramble conflicts ${plan.vaultId}`));
        return EXIT_FAILED;
      }
      say(c.green('done'));
      return EXIT_OK;
    },
  });
}

/** `sync resync -f` and any other single-job follow. */
async function followJobs(ctx: RunContext, jobIds: readonly string[]): Promise<number> {
  const pending = new Set(jobIds);
  let failed = false;
  return withStream(ctx, {
    onEvent: (ev, done) => {
      if (ev.type !== 'sync.progress') return;
      if (!pending.has(ev.progress.jobId)) return;
      renderProgress(ctx, ev.progress);
      if (isTerminalPhase(ev.progress.phase)) {
        if (ev.progress.phase === 'error' || ev.progress.phase === 'conflict') failed = true;
        pending.delete(ev.progress.jobId);
        if (pending.size === 0) done();
      }
    },
    start: async () => {},
    finish: () => (failed ? EXIT_FAILED : EXIT_OK),
  });
}

async function runActivity(limit: number, ctx: RunContext): Promise<number> {
  const c = ctx.io.colors;
  if (!ctx.global.follow) {
    const res = await call<'activity.list'>(ctx, { op: 'activity.list', limit });
    emit(ctx, res.entries, () => formatActivityList(res.entries, c));
    return EXIT_OK;
  }
  // Follow mode is a live feed: JSON output is newline-delimited (one event per line), because a
  // single pretty-printed array can never be closed.
  return withStream(ctx, {
    onEvent: (ev) => {
      if (ctx.io.json) {
        ctx.io.out(JSON.stringify(ev));
        return;
      }
      const line = formatEventLine(ev, c, ctx.io.now());
      if (line !== undefined) ctx.io.out(line);
    },
    start: async () => {
      const res = await call<'activity.list'>(ctx, { op: 'activity.list', limit });
      if (ctx.io.json) {
        for (const e of res.entries) ctx.io.out(JSON.stringify({ type: 'activity', entry: e }));
      } else {
        for (const e of res.entries) ctx.io.out(formatActivityLine(e, c));
        ctx.io.err(c.dim('— following live events, Ctrl-C to stop —'));
      }
    },
    finish: () => EXIT_OK,
  });
}

function renderProgress(ctx: RunContext, p: SyncProgress): void {
  if (ctx.io.json) {
    ctx.io.out(JSON.stringify(p));
    return;
  }
  ctx.io.err(`${ctx.io.colors.dim(p.pairId.slice(0, 8))}  ${formatProgressLine(p, ctx.io.colors)}`);
}

interface StreamSpec {
  onEvent: (ev: ControlEvent, done: () => void) => void;
  /** Runs after the subscription is live, so no event can be missed. */
  start: (done: () => void) => Promise<void>;
  finish: () => number;
}

/**
 * Shared plumbing for every `-f` mode: subscribe, run `start`, pump events until `done()` or
 * Ctrl-C, then tear the subscription down so the process can exit.
 */
function withStream(ctx: RunContext, spec: StreamSpec): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    let offInterrupt: (() => void) | undefined;

    const done = (): void => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      offInterrupt?.();
      resolve(spec.finish());
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      offInterrupt?.();
      const transport = toTransportError(err, ctx.target);
      reject(transport ?? (err instanceof Error ? err : new Error(String(err))));
    };

    offInterrupt = ctx.io.onInterrupt(done);
    unsubscribe = ctx.client.subscribe(
      (ev) => {
        try {
          spec.onEvent(ev, done);
        } catch (err) {
          fail(err);
        }
      },
      (err) => fail(err),
    );
    spec.start(done).catch(fail);
  });
}

/** Convenience for `main.ts`: build the default TTY-aware Io. */
export function makeIo(opts: {
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  color: boolean;
  json: boolean;
}): Io {
  return {
    out: (line) => opts.stdout.write(`${line}\n`),
    err: (line) => opts.stderr.write(`${line}\n`),
    colors: makeColors(opts.color),
    json: opts.json,
    now: () => Date.now(),
    onInterrupt: (fn) => {
      process.on('SIGINT', fn);
      return () => process.off('SIGINT', fn);
    },
  };
}
