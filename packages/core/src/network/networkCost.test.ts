import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IOS_HOTSPOT_GATEWAY,
  WINDOWS_COST_SCRIPT,
  classifyPosixCost,
  classifyWindowsCost,
  createNetworkCostProbe,
  encodePowerShell,
  looksLikeTether,
  parseDefaultRoute,
  parseMacDefaultRoute,
  parseNmcliMetered,
} from './networkCost.js';

const NOW = 1_800_000_000_000;
const win = (o: Record<string, unknown>): string => JSON.stringify({ online: true, ...o });

describe('classifyWindowsCost', () => {
  it('an iPhone USB tether (seen 2026-12-14) that Windows calls Unrestricted is still metered', () => {
    const c = classifyWindowsCost(
      win({
        profile: 'Ethernet 9',
        network: 'Phone Hotspot',
        cost: 'Unrestricted',
        adapter: 'Apple Mobile Device Ethernet',
        gateway: '172.20.10.1',
      }),
      NOW,
    );
    assert.equal(c.kind, 'metered');
    assert.equal(c.source, 'tether-heuristic');
    assert.equal(c.network, 'Phone Hotspot');
  });

  it('trusts Windows when it says Fixed or Variable', () => {
    for (const cost of ['Fixed', 'Variable']) {
      const c = classifyWindowsCost(win({ profile: 'Hotel', cost, adapter: 'Intel Wi-Fi', gateway: '10.0.0.1' }), NOW);
      assert.equal(c.kind, 'metered');
      assert.equal(c.source, 'windows-cost');
    }
  });

  it('roaming and over-limit are metered even when the cost type says Unrestricted', () => {
    assert.equal(classifyWindowsCost(win({ cost: 'Unrestricted', roaming: true }), NOW).kind, 'metered');
    assert.equal(classifyWindowsCost(win({ cost: 'Unrestricted', overLimit: true }), NOW).kind, 'metered');
  });

  it('a normal LAN is unmetered', () => {
    const c = classifyWindowsCost(win({ cost: 'Unrestricted', adapter: 'Intel Ethernet', gateway: '192.168.1.1' }), NOW);
    assert.equal(c.kind, 'unmetered');
  });

  it('answers unknown — never metered — when the probe has nothing', () => {
    assert.equal(classifyWindowsCost('', NOW).kind, 'unknown');
    assert.equal(classifyWindowsCost('not json', NOW).kind, 'unknown');
    assert.equal(classifyWindowsCost('{"error":"boom"}', NOW).kind, 'unknown');
    assert.equal(classifyWindowsCost('{"online":false}', NOW).kind, 'unknown');
  });

  it('survives PowerShell noise around the JSON line', () => {
    const out = `#< CLIXML\r\n<Objs Version="1.1.0.1"></Objs>\r\n${win({ cost: 'Fixed', adapter: 'x' })}\r\n`;
    assert.equal(classifyWindowsCost(out, NOW).kind, 'metered');
  });

  it('user overrides outrank both Windows and the heuristic', () => {
    const tether = win({ network: 'Phone Hotspot', cost: 'Unrestricted', adapter: 'Apple Mobile Device Ethernet', gateway: '172.20.10.1' });
    assert.equal(classifyWindowsCost(tether, NOW, { unmeteredNetworks: ['PHONE HOTSPOT'] }).kind, 'unmetered');
    const lan = win({ network: 'Office', cost: 'Unrestricted', adapter: 'Intel Ethernet', gateway: '10.0.0.1' });
    assert.equal(classifyWindowsCost(lan, NOW, { meteredNetworks: ['office'] }).kind, 'metered');
    // On both lists the safe reading wins.
    assert.equal(classifyWindowsCost(lan, NOW, { meteredNetworks: ['Office'], unmeteredNetworks: ['Office'] }).kind, 'metered');
  });
});

describe('looksLikeTether', () => {
  it('matches phone adapters and the iOS hotspot gateway, not ordinary NICs', () => {
    assert.equal(looksLikeTether({ gateway: IOS_HOTSPOT_GATEWAY }), true);
    assert.equal(looksLikeTether({ adapter: 'Apple Mobile Device Ethernet' }), true);
    assert.equal(looksLikeTether({ adapter: 'Remote NDIS based Internet Sharing Device' }), true);
    assert.equal(looksLikeTether({ adapter: 'Intel(R) Ethernet Connection I219-V' }), false);
    assert.equal(looksLikeTether({ adapter: 'RZ616 Wi-Fi 6E 160MHz', gateway: '172.18.0.1' }), false);
    assert.equal(looksLikeTether({}), false);
  });
});

describe('POSIX parsers', () => {
  it('parses the default route', () => {
    assert.deepEqual(parseDefaultRoute('default via 172.20.10.1 dev enx1234 proto dhcp metric 100\n'), {
      device: 'enx1234',
      gateway: '172.20.10.1',
    });
    assert.equal(parseDefaultRoute(''), undefined);
    assert.deepEqual(parseMacDefaultRoute('   route to: default\n    gateway: 172.20.10.1\n  interface: en6\n'), {
      device: 'en6',
      gateway: '172.20.10.1',
    });
  });

  it('reads nmcli METERED values', () => {
    assert.equal(parseNmcliMetered('yes\n'), 'yes');
    assert.equal(parseNmcliMetered('guess-yes'), 'yes');
    assert.equal(parseNmcliMetered('no'), 'no');
    assert.equal(parseNmcliMetered('guess-no'), 'no');
    assert.equal(parseNmcliMetered(''), 'unknown');
  });

  it('classifies: nmcli yes, hotspot gateway, plain no, and nothing', () => {
    assert.equal(classifyPosixCost({ route: { device: 'wlan0', gateway: '10.0.0.1' }, nmMetered: 'yes' }, NOW).kind, 'metered');
    assert.equal(classifyPosixCost({ route: { device: 'usb0', gateway: '172.20.10.1' }, nmMetered: 'no' }, NOW).kind, 'metered');
    assert.equal(classifyPosixCost({ route: { device: 'eth0', gateway: '10.0.0.1' }, nmMetered: 'no' }, NOW).kind, 'unmetered');
    // A server without NetworkManager: no verdict, which is "go".
    assert.equal(classifyPosixCost({ route: { device: 'eth0', gateway: '10.0.0.1' } }, NOW).kind, 'unknown');
    assert.equal(classifyPosixCost({ route: undefined }, NOW).kind, 'unknown');
  });
});

describe('createNetworkCostProbe', () => {
  it('runs PowerShell by absolute path with an encoded fixed script on Windows', async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const probe = createNetworkCostProbe({
      platform: 'win32',
      now: () => NOW,
      systemRoot: 'C:\\Windows',
      run: async (file, args) => {
        calls.push({ file, args });
        return win({ cost: 'Fixed', adapter: 'x' });
      },
    });
    const c = await probe.read();
    assert.equal(c.kind, 'metered');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.ok(calls[0]!.args.includes('-NoProfile'));
    const encoded = calls[0]!.args[calls[0]!.args.indexOf('-EncodedCommand') + 1];
    assert.equal(encoded, encodePowerShell(WINDOWS_COST_SCRIPT));
    assert.equal(Buffer.from(encoded!, 'base64').toString('utf16le'), WINDOWS_COST_SCRIPT);
  });

  it('a probe that throws answers unknown, never metered', async () => {
    const probe = createNetworkCostProbe({
      platform: 'win32',
      now: () => NOW,
      run: async () => {
        throw new Error('powershell missing');
      },
    });
    assert.equal((await probe.read()).kind, 'unknown');
  });

  it('Linux: default route + nmcli; no nmcli falls back to the gateway heuristic', async () => {
    const withNm = createNetworkCostProbe({
      platform: 'linux',
      now: () => NOW,
      run: async (file, args) => {
        if (file === 'ip') return 'default via 10.0.0.1 dev wlan0\n';
        if (args.includes('GENERAL.METERED')) return 'yes\n';
        return 'Café WLAN\n';
      },
    });
    const a = await withNm.read();
    assert.equal(a.kind, 'metered');
    assert.equal(a.network, 'Café WLAN');

    const noNm = createNetworkCostProbe({
      platform: 'linux',
      now: () => NOW,
      run: async (file) => {
        if (file === 'ip') return 'default via 172.20.10.1 dev usb0\n';
        throw new Error('ENOENT nmcli');
      },
    });
    assert.equal((await noNm.read()).kind, 'metered');
  });

  it('reads overrides on every call, so a settings change needs no restart', async () => {
    let overrides: { unmeteredNetworks: string[] } | undefined;
    const probe = createNetworkCostProbe({
      platform: 'win32',
      now: () => NOW,
      overrides: () => overrides,
      run: async () => win({ network: 'Phone Hotspot', cost: 'Fixed', adapter: 'x' }),
    });
    assert.equal((await probe.read()).kind, 'metered');
    overrides = { unmeteredNetworks: ['Phone Hotspot'] };
    assert.equal((await probe.read()).kind, 'unmetered');
  });
});

describe('names are cleaned and compared by identity, not by look', () => {
  const tether = (network: string): string =>
    win({ network, cost: 'Fixed', adapter: 'Apple Mobile Device Ethernet', gateway: '172.20.10.1' });

  it('strips control and bidi characters before a name is shown or matched', () => {
    const c = classifyWindowsCost(tether('‮iphone‬\u0007'), NOW);
    assert.equal(c.network, 'iphone');
  });

  it('a trusted name matches across width, case and invisible characters — and a Kelvin sign is a K', () => {
    const overrides = { unmeteredNetworks: ['Kitchen'] };
    assert.equal(classifyWindowsCost(tether('Kitchen'), NOW, overrides).kind, 'unmetered');
    assert.equal(classifyWindowsCost(tether('ＫＩＴＣＨＥＮ'), NOW, overrides).kind, 'unmetered');
    assert.equal(classifyWindowsCost(tether('Kitchen 2'), NOW, overrides).kind, 'metered');
  });

  it('Linux never names a network after its interface, so "trust this network" cannot mean "every wlan0"', () => {
    const c = classifyPosixCost({ route: { device: 'wlan0', gateway: '172.20.10.1' } }, NOW);
    assert.equal(c.kind, 'metered');
    assert.equal(c.network, undefined);
    assert.equal(c.adapter, 'wlan0');
    assert.equal(classifyPosixCost({ route: { device: 'wlan0', gateway: '10.0.0.1' }, nmMetered: 'no' }, NOW, { unmeteredNetworks: ['wlan0'] }).source, 'networkmanager');
  });

  it('an interface name that could be read as an option is dropped, not passed on', () => {
    assert.equal(parseDefaultRoute('default via 10.0.0.1 dev -x proto dhcp')?.device, undefined);
    assert.equal(parseDefaultRoute('default via 10.0.0.1 dev eth0.100')?.device, 'eth0.100');
  });
});
