import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  METERED_ALLOW_MS,
  METERED_ASK_AFTER_MS,
  METERED_WAIT_AGAIN_MS,
  MIN_METERED_CAP_BYTES,
  NetworkChoiceError,
  NetworkGateStore,
  applyGateChoice,
  capReached,
  endAllowanceAfterCap,
  needsPersist,
  decideNetworkGate,
  gateInfo,
  observeNetwork,
  parseGateState,
  type NetworkCost,
  type NetworkGateState,
} from './networkGate.js';

const T0 = 1_800_000_000_000;
const H = 60 * 60 * 1000;

const metered: NetworkCost = {
  kind: 'metered',
  source: 'tether-heuristic',
  network: 'Phone Hotspot',
  adapter: 'Apple Mobile Device Ethernet',
  detail: 'phone',
  observedAt: T0,
};
const unmetered: NetworkCost = { kind: 'unmetered', source: 'windows-cost', detail: 'ok', observedAt: T0 };
const unknown: NetworkCost = { kind: 'unknown', source: 'none', detail: '?', observedAt: T0 };

describe('decideNetworkGate', () => {
  it('lets everything through unless the link is positively metered — unknown included', () => {
    for (const cost of [unmetered, unknown]) {
      assert.deepEqual(decideNetworkGate({ cost, state: {}, now: T0 }), { kind: 'go', viaAllowance: false });
    }
  });

  it('holds on a metered link and names the network', () => {
    const state = observeNetwork({ lastUnmeteredAt: T0 - H }, metered, T0);
    const d = decideNetworkGate({ cost: metered, state, now: T0 });
    assert.equal(d.kind, 'hold');
    if (d.kind !== 'hold') return;
    assert.equal(d.hold.network, 'Phone Hotspot');
    assert.equal(d.hold.needsDecision, false);
    assert.equal(d.hold.lastUnmeteredAt, new Date(T0 - H).toISOString());
  });

  it('asks only after 48 h without an unlimited connection', () => {
    const state = observeNetwork({ lastUnmeteredAt: T0 }, metered, T0 + H);
    const early = decideNetworkGate({ cost: metered, state, now: T0 + METERED_ASK_AFTER_MS - 1 });
    const late = decideNetworkGate({ cost: metered, state, now: T0 + METERED_ASK_AFTER_MS });
    assert.equal(early.kind === 'hold' && early.hold.needsDecision, false);
    assert.equal(late.kind === 'hold' && late.hold.needsDecision, true);
  });

  it('first sight while metered starts the clock then — an empty file is not "metered for ever"', () => {
    const state = observeNetwork({}, metered, T0);
    assert.equal(state.meteredSince, T0);
    const d = decideNetworkGate({ cost: metered, state, now: T0 + 47 * H });
    assert.equal(d.kind === 'hold' && d.hold.needsDecision, false);
    const later = decideNetworkGate({ cost: metered, state, now: T0 + 48 * H });
    assert.equal(later.kind === 'hold' && later.hold.needsDecision, true);
  });

  it('an unlimited reading resets the clock and ends every earlier answer', () => {
    let s: NetworkGateState = observeNetwork({}, metered, T0);
    s = applyGateChoice(s, { choice: 'allow' }, T0);
    s = applyGateChoice(s, { choice: 'wait' }, T0);
    s = observeNetwork(s, unmetered, T0 + H);
    assert.equal(s.allowance, undefined);
    assert.equal(s.snoozedUntil, undefined);
    assert.equal(s.meteredSince, undefined);
    assert.equal(s.lastUnmeteredAt, T0 + H);
  });
});

describe('an unknown reading', () => {
  it('lets a run through but is not evidence of an unlimited connection', () => {
    let s: NetworkGateState = observeNetwork({ lastUnmeteredAt: T0 - 60 * H }, metered, T0);
    s = applyGateChoice(s, { choice: 'allow', capBytes: 5 * 1024 ** 3 }, T0);
    const after = observeNetwork(s, unknown, T0 + H);
    assert.deepEqual(after, s, 'a failed probe must not clear the allowance or restart the clock');
    // The 48 h question still comes on schedule across a flapping probe.
    const flapping = [metered, unknown, metered, unknown].reduce(
      (st, c, i) => observeNetwork(st, c, T0 + i * H),
      { lastUnmeteredAt: T0 } as NetworkGateState,
    );
    const d = decideNetworkGate({ cost: metered, state: flapping, now: T0 + METERED_ASK_AFTER_MS });
    assert.equal(d.kind === 'hold' && d.hold.needsDecision, true);
  });
});

describe('the person\'s answer', () => {
  const stuck = (): NetworkGateState => observeNetwork({ lastUnmeteredAt: T0 - 60 * H }, metered, T0);

  it('allow: runs go for 12 h, optionally capped, then the hold is back', () => {
    const s = applyGateChoice(stuck(), { choice: 'allow', capBytes: 5 * 1024 ** 3 }, T0);
    const d = decideNetworkGate({ cost: metered, state: s, now: T0 + 1 });
    assert.deepEqual(d, { kind: 'go', viaAllowance: true, capBytes: 5 * 1024 ** 3 });
    assert.equal(decideNetworkGate({ cost: metered, state: s, now: T0 + METERED_ALLOW_MS }).kind, 'hold');
  });

  it('allow without a cap is "no limit" and says so by leaving capBytes out', () => {
    const d = decideNetworkGate({ cost: metered, state: applyGateChoice(stuck(), { choice: 'allow' }, T0), now: T0 });
    assert.deepEqual(d, { kind: 'go', viaAllowance: true });
  });

  it('wait: still held, but not asked again for 24 h', () => {
    const s = applyGateChoice(stuck(), { choice: 'wait' }, T0);
    const during = decideNetworkGate({ cost: metered, state: s, now: T0 + METERED_WAIT_AGAIN_MS - 1 });
    const after = decideNetworkGate({ cost: metered, state: s, now: T0 + METERED_WAIT_AGAIN_MS });
    assert.equal(during.kind === 'hold' && during.hold.needsDecision, false);
    assert.equal(after.kind === 'hold' && after.hold.needsDecision, true);
  });

  it('refuses a cap that is a typo or a lie', () => {
    for (const capBytes of [1, MIN_METERED_CAP_BYTES - 1, -5, 1.5, Number.NaN, 2 ** 60]) {
      assert.throws(() => applyGateChoice(stuck(), { choice: 'allow', capBytes }, T0), NetworkChoiceError);
    }
  });

  it('while allowed there is nothing to ask', () => {
    const s = applyGateChoice(stuck(), { choice: 'allow' }, T0);
    assert.equal(gateInfo(metered, s, T0).needsDecision, false);
    assert.equal(gateInfo(metered, stuck(), T0).needsDecision, true);
  });
});

describe('trusting a network', () => {
  it('remembers the name once, case-insensitively, and refuses a nameless network', () => {
    let s = applyGateChoice({}, { choice: 'trust-network' }, T0, 'Phone Hotspot');
    assert.deepEqual(s.trustedNetworks, ['Phone Hotspot']);
    s = applyGateChoice(s, { choice: 'trust-network' }, T0, 'PHONE HOTSPOT');
    assert.deepEqual(s.trustedNetworks, ['Phone Hotspot']);
    assert.throws(() => applyGateChoice({}, { choice: 'trust-network' }, T0), NetworkChoiceError);
    assert.throws(() => applyGateChoice({}, { choice: 'trust-network' }, T0, '   '), NetworkChoiceError);
  });

  it('survives the round trip through the file', () => {
    const s = applyGateChoice({}, { choice: 'trust-network' }, T0, 'Hotel WLAN');
    assert.deepEqual(parseGateState({ version: 1, ...s }).trustedNetworks, ['Hotel WLAN']);
  });
});

describe('endAllowanceAfterCap / needsPersist', () => {
  it('a spent cap ends the allowance and silences the question for a day', () => {
    const s = endAllowanceAfterCap(applyGateChoice(observeNetwork({}, metered, T0), { choice: 'allow', capBytes: 2 * 1024 ** 3 }, T0), T0 + H);
    assert.equal(s.allowance, undefined);
    assert.equal(s.snoozedUntil, T0 + H + METERED_WAIT_AGAIN_MS);
    assert.equal(decideNetworkGate({ cost: metered, state: s, now: T0 + 2 * H }).kind, 'hold');
  });

  it('does not rewrite the file for a refreshed "last unmetered" timestamp', () => {
    assert.equal(needsPersist({ lastUnmeteredAt: T0 }, { lastUnmeteredAt: T0 + 5 * 60 * 1000 }), false);
    assert.equal(needsPersist({ lastUnmeteredAt: T0 }, { lastUnmeteredAt: T0 + H }), true);
    assert.equal(needsPersist({}, { lastUnmeteredAt: T0 }), true);
    assert.equal(needsPersist({ lastUnmeteredAt: T0 }, { lastUnmeteredAt: T0, meteredSince: T0 }), true);
  });
});

describe('capReached', () => {
  it('compares the account figure at the start with the figure now', () => {
    assert.equal(capReached({ capBytes: 5e9, startRemainingBytes: 60e9, remainingBytes: 56e9 }), false);
    assert.equal(capReached({ capBytes: 5e9, startRemainingBytes: 60e9, remainingBytes: 55e9 }), true);
    // The window reset under the run: remaining went UP. That is not "negative spend".
    assert.equal(capReached({ capBytes: 5e9, startRemainingBytes: 10e9, remainingBytes: 68e9 }), false);
  });
});

describe('persistence', () => {
  it('survives a restart, and a damaged file means start over', async () => {
    const root = await mkdtemp(join(tmpdir(), 'netgate-'));
    const store = new NetworkGateStore(root);
    await store.load();
    assert.deepEqual(store.state, {});
    const next = applyGateChoice(observeNetwork({}, metered, T0), { choice: 'allow', capBytes: 2 * 1024 ** 3 }, T0);
    assert.equal(await store.set(next), undefined);

    const again = new NetworkGateStore(root);
    await again.load();
    assert.deepEqual(again.state, next);

    await writeFile(join(root, 'network-gate.json'), '{not json');
    await again.load();
    assert.deepEqual(again.state, {});
    assert.equal((await readFile(join(root, 'network-gate.json'), 'utf8')).length > 0, true);
  });

  it('ignores a file from another version or with garbage fields', () => {
    assert.deepEqual(parseGateState({ version: 2, lastUnmeteredAt: 5 }), {});
    assert.deepEqual(parseGateState({ version: 1, lastUnmeteredAt: 'x', allowance: { grantedAt: 1 } }), {});
    assert.deepEqual(parseGateState(null), {});
  });
});
