/**
 * Log-parsing tests.
 *
 * Every fixture below is a **verbatim line captured from the real rclone v1.74.4** on 2026-07-22 —
 * scenario by scenario (resync, conflict, too-many-deletes, missing baseline, check-access failure,
 * unmounted local dir, backup-mode delete, `--resilient` retryable abort) — with only the ESC bytes
 * rewritten as `\\u001b` escapes so the source file contains no control characters. Synthesising
 * these by hand would test the parser against the author's guess at rclone's output, which is
 * exactly the failure mode this project's "verify live" rule exists to prevent.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyLogRecord,
  parseLogLine,
  RunLogAccumulator,
  stripAnsi,
} from './logParse.js';

const F = {
  conflictWarning:
    '{"time":"2026-07-22T18:36:36.111583595Z","level":"notice","msg":"- \\u001b[34mWARNING\\u001b[0m  \\u001b[35mNew or changed in both paths\\u001b[0m       - \\u001b[36mf0.txt\\u001b[0m","source":"bisync/deltas.go:391"}',
  renamePath1:
    '{"time":"2026-07-22T18:36:36.111636927Z","level":"notice","msg":"- \\u001b[36mPath1\\u001b[0m    \\u001b[35mRenaming Path1 copy\\u001b[0m                - \\u001b[36m/home/sam/Photos/f0.txt.conflict1\\u001b[0m","source":"bisync/resolve.go:318"}',
  renamePath2:
    '{"time":"2026-07-22T18:36:36.111964267Z","level":"notice","msg":"- \\u001b[34mPath2\\u001b[0m    \\u001b[35mRenaming Path2 copy\\u001b[0m                - \\u001b[36m/home/sam/Photos/f0.txt.conflict2\\u001b[0m","source":"bisync/resolve.go:318"}',
  bisyncSuccessful:
    '{"time":"2026-07-22T18:36:36.115239192Z","level":"info","msg":"\\u001b[32mBisync successful\\u001b[0m","source":"bisync/operations.go:218"}',
  tooManyDeletes:
    '{"time":"2026-07-22T18:36:36.230200111Z","level":"error","msg":"too many deletes (>50%, 6 of 11) on Path1 \\"/home/sam/Photos/\\". Run with --force if desired.","object":"Safety abort","objectType":"string","source":"bisync/deltas.go:557"}',
  abortPleaseRetry:
    '{"time":"2026-07-22T18:36:36.230230812Z","level":"notice","msg":"\\u001b[31mBisync aborted. Please try again.\\u001b[0m","source":"bisync/operations.go:215"}',
  failedTooManyDeletes:
    '{"time":"2026-07-22T18:36:36.230388428Z","level":"notice","msg":"Failed to bisync: too many deletes","source":"cmd/cmd.go:334"}',
  noPriorListings:
    '{"time":"2026-07-22T18:36:35.949097524Z","level":"error","msg":"\\u001b[31mBisync critical error: cannot find prior Path1 or Path2 listings, likely due to critical error on prior run \\n\\u001b[35mTip: here are the filenames we were looking for. Do they exist? \\n\\u001b[0m","source":"bisync/operations.go:206"}',
  mustResync:
    '{"time":"2026-07-22T18:36:35.949125763Z","level":"error","msg":"\\u001b[31mBisync aborted. Must run --resync to recover.\\u001b[0m","source":"bisync/operations.go:210"}',
  failedBisyncAborted:
    '{"time":"2026-07-22T18:36:35.949326984Z","level":"notice","msg":"Failed to bisync: bisync aborted","source":"cmd/cmd.go:334"}',
  // Captured live 2026-11-10 (rclone v1.74.4) by planting a dead run's lock; the path is shortened.
  // The message is MULTI-LINE (a "Tip:" follows) — a single-line matcher never saw this failure.
  failedPriorLock:
    '{"time":"2026-11-10T17:18:20.3369116+01:00","level":"notice","msg":"Failed to bisync: \\u001b[31mprior lock file found: \\u001b[93mC:\\\\state\\\\a.lck\\u001b[0m\\n\\u001b[35mTip: this indicates that another bisync run (of these same paths) either is still running or was interrupted before completion. \\n\\u001b[0m","source":"cmd/cmd.go:334"}',
  accessTestFailed:
    '{"time":"2026-07-22T18:36:36.583969641Z","level":"error","msg":"Access test failed: Path1 count 1, Path2 count 0 - RCLONE_TEST","source":"bisync/operations.go:507"}',
  checkFileCheckFailed:
    '{"time":"2026-07-22T18:36:36.584065982Z","level":"error","msg":"\\u001b[31mBisync critical error: check file check failed\\u001b[0m","source":"bisync/operations.go:209"}',
  emptyPath1:
    '{"time":"2026-07-22T18:36:36.458394819Z","level":"error","msg":"Empty current Path1 listing. Cannot sync to an empty directory: /home/sam/.config/scramblesync/state/v/p/x.path1.lst-new","source":"bisync/listing.go:406"}',
  retryableAbort:
    '{"time":"2026-07-22T18:49:38.342363195Z","level":"error","msg":"\\u001b[33mBisync aborted. Error is retryable without --resync due to --resilient mode.\\u001b[0m","source":"bisync/operations.go:201"}',
  copiedNew:
    '{"time":"2026-07-22T18:37:01.922593566Z","level":"info","msg":"Copied (new)","size":18,"object":"new.txt","objectType":"*local.Object","source":"operations/copy.go:380"}',
  movedIntoBackupDir:
    '{"time":"2026-07-22T18:37:01.922812728Z","level":"info","msg":"Moved into backup dir","object":"gone.txt","objectType":"*local.Object","source":"operations/operations.go:579"}',
  statsFinal:
    '{"time":"2026-07-22T18:36:36.004524349Z","level":"notice","msg":"         28 B / 28 B, 100%, 0 B/s, ETA -\\n","stats":{"bytes":28,"checks":0,"deletedDirs":0,"deletes":0,"elapsedTime":0.003984177,"errors":0,"eta":null,"fatalError":false,"listed":10,"renames":0,"retryError":false,"speed":0,"totalBytes":28,"totalChecks":0,"totalTransfers":5,"transferTime":0.000955463,"transfers":5},"source":"accounting/stats.go:551"}',
  statsInFlight:
    '{"time":"2026-07-22T18:32:12.100Z","level":"notice","msg":"    323.5 KiB / 8.583 MiB, 4%, 3.652 MiB/s, ETA 2s\\n","stats":{"bytes":323584,"checks":4,"deletedDirs":0,"deletes":0,"elapsedTime":0.1,"errors":0,"eta":2,"fatalError":false,"listed":12,"renames":0,"retryError":false,"speed":3830090.4,"totalBytes":9000003,"totalChecks":4,"totalTransfers":3,"transferTime":0.098,"transferring":[{"bytes":356352,"dstFs":"/tmp/t2","eta":null,"group":"global_stats","name":"f0.txt","percentage":11,"size":3000001,"speed":3830090.425202784,"speedAvg":0,"srcFs":"/tmp/t1"}],"transfers":0},"source":"accounting/stats.go:551"}',
  unknownFlag: 'Error: unknown flag: --conflict-resolve',
} as const;

/**
 * **Synthetic, NOT captured live** — unlike every fixture in {@link F}, no real quota 403 has been
 * observed and logged yet (see the "Quota errors — caveat" note in `logParse.ts`). These only prove
 * the vendor-identifier match works against *a* plausible wrapper shape, not the real one. Replace
 * with a verbatim capture the next time a real quota/file-size error is hit.
 */
const SYNTHETIC_QUOTA = {
  dailyQuota:
    '{"level":"error","msg":"Failed to copy: 403 Forbidden: DailyUploadQuotaExceeded","object":"big.mkv","source":"operations/copy.go:380"}',
  fileSize:
    '{"level":"error","msg":"Failed to copy: 403 Forbidden: FileSizeLimitExceeded","object":"huge.iso","source":"operations/copy.go:380"}',
} as const;

describe('parseLogLine', () => {
  it('strips the ANSI codes rclone embeds inside msg even under --use-json-log', () => {
    const record = parseLogLine(F.conflictWarning);
    assert.ok(record);
    assert.equal(record.raw, false);
    assert.equal(record.level, 'notice');
    assert.equal(record.msg, '- WARNING  New or changed in both paths       - f0.txt');
    // A real ESC here (TS `\u001b`), not the JSON escape sequence the fixtures carry.
    assert.equal(stripAnsi('\u001b[31mred\u001b[0m'), 'red');
  });

  it('keeps object/size/stats fields', () => {
    const copied = parseLogLine(F.copiedNew);
    assert.equal(copied?.object, 'new.txt');
    assert.equal(copied?.size, 18);
    const stats = parseLogLine(F.statsFinal);
    assert.equal(stats?.stats?.totalTransfers, 5);
    assert.equal(stats?.stats?.eta, null);
  });

  it('never throws on a non-JSON line, and surfaces it as raw', () => {
    const record = parseLogLine(F.unknownFlag);
    assert.equal(record?.raw, true);
    assert.equal(record?.msg, 'Error: unknown flag: --conflict-resolve');
    assert.equal(parseLogLine('   '), null);
    assert.equal(parseLogLine('{not json')?.raw, true);
    assert.equal(parseLogLine('[1,2,3]')?.raw, true);
    assert.equal(parseLogLine('{}')?.raw, false);
  });
});

describe('classifyLogRecord', () => {
  const classify = (line: string): ReturnType<typeof classifyLogRecord> => {
    const record = parseLogLine(line);
    assert.ok(record);
    return classifyLogRecord(record);
  };

  it('extracts the relative path from a both-sides-changed warning', () => {
    assert.deepEqual(classify(F.conflictWarning), { kind: 'conflict', path: 'f0.txt' });
  });

  it('reads both conflict rename lines with their side', () => {
    assert.deepEqual(classify(F.renamePath1), {
      kind: 'conflict-rename',
      side: 1,
      absolutePath: '/home/sam/Photos/f0.txt.conflict1',
    });
    assert.deepEqual(classify(F.renamePath2), {
      kind: 'conflict-rename',
      side: 2,
      absolutePath: '/home/sam/Photos/f0.txt.conflict2',
    });
  });

  it('recognises a safety abort whose "Safety abort" marker lives in `object`', () => {
    const signal = classify(F.tooManyDeletes);
    assert.equal(signal?.kind, 'safety-abort');
    assert.match(signal.kind === 'safety-abort' ? signal.reason : '', /too many deletes \(>50%/);
  });

  it('recognises the plain-text-logger "Safety abort: …" shape too', () => {
    const signal = classify(
      '{"level":"error","msg":"Safety abort: all files were changed on Path1 \\"/x/\\". Run with --force if desired."}',
    );
    assert.deepEqual(signal, {
      kind: 'safety-abort',
      reason: 'all files were changed on Path1 "/x/". Run with --force if desired.',
    });
  });

  it('separates "must resync" from "retryable without resync"', () => {
    assert.deepEqual(classify(F.mustResync), { kind: 'needs-resync' });
    assert.deepEqual(classify(F.retryableAbort), { kind: 'retryable-abort' });
    // The retryable line must NOT be read as needing a resync — that would push the user towards
    // the one operation that can overwrite the cloud copy.
    assert.notDeepEqual(classify(F.retryableAbort), { kind: 'needs-resync' });
  });

  it('recognises criticals, access-check failures, success and rclone summaries', () => {
    assert.deepEqual(classify(F.checkFileCheckFailed), {
      kind: 'critical',
      reason: 'check file check failed',
    });
    assert.deepEqual(classify(F.accessTestFailed), {
      kind: 'access-check-failed',
      detail: 'Path1 count 1, Path2 count 0 - RCLONE_TEST',
    });
    assert.deepEqual(classify(F.bisyncSuccessful), { kind: 'success' });
    assert.deepEqual(classify(F.failedTooManyDeletes), {
      kind: 'failed',
      reason: 'too many deletes',
    });
    // Multi-line criticals collapse to their first line so a GUI toast stays readable.
    const noListings = classify(F.noPriorListings);
    assert.equal(noListings?.kind, 'critical');
    assert.equal(
      noListings.kind === 'critical' ? noListings.reason : '',
      'cannot find prior Path1 or Path2 listings, likely due to critical error on prior run',
    );
  });

  it('reads stats samples, including a null eta and the in-flight file', () => {
    const final = classify(F.statsFinal);
    assert.equal(final?.kind, 'stats');
    const inFlight = classify(F.statsInFlight);
    assert.equal(inFlight?.kind, 'stats');
    if (inFlight?.kind === 'stats') {
      assert.equal(inFlight.stats.transferring?.[0]?.name, 'f0.txt');
      assert.equal(inFlight.stats.eta, 2);
    }
  });

  /**
   * Captured verbatim from rclone v1.74.4 on 2026-07-27, local→local so it cost no quota:
   * `rclone copy … --max-transfer 250k --cutoff-mode soft --transfers 1 --use-json-log`.
   *
   * Note what rclone calls this: `Failed to copy with 2 errors`, exit 8, `errors: 2` in the stats.
   * It is a *successful* budgeted stop — 3 of 5 files, all whole — dressed as a failure. Without
   * the dedicated signal it matches `FAILED_RE` and the scheduler backs a pacing pair into a park.
   */
  it('reads a --max-transfer stop as its own signal, not as a failure (captured live)', () => {
    const notice =
      '{"time":"2026-07-27T01:32:01.7799911+02:00","level":"notice","msg":"max transfer limit reached as set by --max-transfer - stopping transfers","source":"sync/sync.go:327"}';
    const summary =
      '{"time":"2026-07-27T01:32:01.8486535+02:00","level":"notice","msg":"Failed to copy with 2 errors: last error was: max transfer limit reached as set by --max-transfer","source":"cmd/cmd.go:336"}';

    assert.deepEqual(classify(notice), { kind: 'transfer-budget-reached' });
    assert.deepEqual(
      classify(summary),
      { kind: 'transfer-budget-reached' },
      'the summary line must NOT be read as a generic `Failed to …` failure',
    );

    const acc = new RunLogAccumulator();
    acc.push(notice);
    acc.push(summary);
    const obs = acc.observations();
    assert.equal(obs.transferBudgetReached, true);
    assert.equal(obs.quotaExceeded, false, 'our own budget is not the account hitting its wall');
    assert.equal(obs.needsResync, false);
  });

  it('classifies a daily-quota 403 as quota-exceeded, not a generic failure (synthetic — see caveat)', () => {
    assert.deepEqual(classify(SYNTHETIC_QUOTA.dailyQuota), {
      kind: 'quota-exceeded',
      reason: "Today's 70 GB upload quota is used up",
    });
  });

  it('keeps a per-file size 403 OUT of quota-exceeded — waiting does not shrink a file', () => {
    assert.deepEqual(classify(SYNTHETIC_QUOTA.fileSize), {
      kind: 'file-too-large',
      reason: "A file exceeds Scramble's per-file size limit (huge.iso)",
    });

    const acc = new RunLogAccumulator();
    acc.push(SYNTHETIC_QUOTA.fileSize);
    const obs = acc.observations();
    assert.equal(obs.fileTooLarge, true);
    assert.equal(
      obs.quotaExceeded,
      false,
      'must not take the quota path: that pauses without ever parking, so an impossible upload ' +
        'would retry daily forever and never tell anyone a human has to act',
    );
  });

  it('returns null for the many lines that carry no signal', () => {
    assert.equal(classify('{"level":"info","msg":"Building Path1 and Path2 listings"}'), null);
    assert.equal(classify('{"level":"info","msg":"Path1 checking for diffs"}'), null);
    assert.equal(classify(F.unknownFlag), null);
  });
});

describe('RunLogAccumulator', () => {
  it('folds a real conflicting bisync run into one conflict and a success', () => {
    const acc = new RunLogAccumulator();
    for (const line of [
      '{"level":"info","msg":"Building Path1 and Path2 listings"}',
      F.conflictWarning,
      F.renamePath1,
      F.renamePath2,
      F.bisyncSuccessful,
      F.statsFinal,
    ]) {
      acc.push(line);
    }
    const obs = acc.observations();
    assert.deepEqual(obs.conflictPaths, ['f0.txt']);
    assert.equal(obs.bisyncSuccessful, true);
    assert.equal(obs.safetyAbort, false);
    assert.equal(obs.needsResync, false);
    assert.equal(obs.stats?.transfers, 5);
  });

  it('reports a leftover bisync lock in words instead of "rclone exited with code 1"', () => {
    const acc = new RunLogAccumulator();
    acc.push(F.failedPriorLock);
    const obs = acc.observations();
    assert.match(obs.failureReason ?? '', /running or was interrupted and left a lock/);
    assert.doesNotMatch(obs.failureReason ?? '', /lck|Tip/);
    // It is retryable noise, not a baseline problem.
    assert.equal(obs.needsResync, false);
  });

  it('folds a too-many-deletes run into a safety abort that does NOT need a resync', () => {
    const acc = new RunLogAccumulator();
    for (const line of [F.tooManyDeletes, F.abortPleaseRetry, F.failedTooManyDeletes]) {
      acc.push(line);
    }
    const obs = acc.observations();
    assert.equal(obs.safetyAbort, true);
    assert.equal(obs.needsResync, false);
    assert.match(obs.failureReason ?? '', /too many deletes \(>50%, 6 of 11\)/);
  });

  it('folds a first run without a baseline into needsResync', () => {
    const acc = new RunLogAccumulator();
    for (const line of [F.noPriorListings, F.mustResync, F.failedBisyncAborted]) acc.push(line);
    const obs = acc.observations();
    assert.equal(obs.needsResync, true);
    assert.equal(obs.safetyAbort, false);
    assert.match(obs.failureReason ?? '', /cannot find prior Path1 or Path2 listings/);
  });

  it('folds a check-access failure into accessCheckFailed + needsResync', () => {
    const acc = new RunLogAccumulator();
    for (const line of [F.accessTestFailed, F.checkFileCheckFailed, F.mustResync]) acc.push(line);
    const obs = acc.observations();
    assert.equal(obs.accessCheckFailed, true);
    assert.equal(obs.needsResync, true);
  });

  it('folds a quota 403 into quotaExceeded WITHOUT needsResync (synthetic — see caveat)', () => {
    const acc = new RunLogAccumulator();
    acc.push(SYNTHETIC_QUOTA.dailyQuota);
    const obs = acc.observations();
    assert.equal(obs.quotaExceeded, true);
    assert.equal(obs.needsResync, false);
    assert.equal(obs.failureReason, "Today's 70 GB upload quota is used up");
  });

  it('folds an unmounted-local-dir abort without inventing a conflict', () => {
    const acc = new RunLogAccumulator();
    for (const line of [F.emptyPath1, F.mustResync, F.failedBisyncAborted]) acc.push(line);
    const obs = acc.observations();
    assert.deepEqual(obs.conflictPaths, []);
    assert.equal(obs.needsResync, true);
  });

  it('folds a --resilient abort as retryable, not as needing a resync', () => {
    const acc = new RunLogAccumulator();
    for (const line of [F.retryableAbort, F.failedBisyncAborted]) acc.push(line);
    const obs = acc.observations();
    assert.equal(obs.retryableAbort, true);
    assert.equal(obs.needsResync, false);
  });

  it('reports the in-flight file from the newest stats sample', () => {
    const acc = new RunLogAccumulator();
    acc.push(F.statsInFlight);
    assert.equal(acc.observations().currentFile, 'f0.txt');
    acc.push(F.statsFinal);
    assert.equal(acc.observations().currentFile, undefined);
  });

  it('de-duplicates a conflict reported twice in one run', () => {
    const acc = new RunLogAccumulator();
    acc.push(F.conflictWarning);
    acc.push(F.conflictWarning);
    assert.deepEqual(acc.observations().conflictPaths, ['f0.txt']);
  });

  it('a per-object error puts the PATH in the tail, not just the generic reason', () => {
    // Found live 2026-09-09: "object not found" repeated across many runs on a 4,600-file folder
    // with no way to tell which file — msg alone is often this generic, and the path only ever
    // lived in the separate `object` field, which the tail used to drop on the floor entirely.
    const acc = new RunLogAccumulator();
    acc.push(
      '{"time":"2026-09-09T03:28:07Z","level":"error","msg":"object not found","object":"dj_lowlowry_losless/RIOS.mp3","source":"operations/operations.go:1"}',
    );
    assert.equal(acc.observations().logTail.at(-1), 'dj_lowlowry_losless/RIOS.mp3: object not found');
  });

  it('an info-level object line (a successful transfer) is NOT prefixed — only errors are', () => {
    const acc = new RunLogAccumulator();
    acc.push(
      '{"time":"2026-07-22T18:36:36Z","level":"info","msg":"Copied (new)","object":"f0.txt","source":"x.go:1"}',
    );
    assert.equal(acc.observations().logTail.at(-1), 'Copied (new)');
  });

  it("a Safety abort's pseudo-object is not repeated — it already carries its own message", () => {
    const acc = new RunLogAccumulator();
    acc.push(F.tooManyDeletes);
    assert.ok(!(acc.observations().logTail.at(-1) ?? '').startsWith('Safety abort:'));
  });

  it('survives garbage without throwing and keeps a bounded tail', () => {
    const acc = new RunLogAccumulator({ logTailLines: 3 });
    for (const line of ['', '{', 'null', '[]', F.unknownFlag, F.movedIntoBackupDir]) {
      assert.doesNotThrow(() => acc.push(line));
    }
    const obs = acc.observations();
    assert.equal(obs.logTail.length, 3);
    assert.equal(obs.logTail.at(-1), 'Moved into backup dir');
  });
});
