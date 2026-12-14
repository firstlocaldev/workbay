import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseProxy } from '../src/proxy.ts';
import { buildGatewayFiles } from '../src/gateway.ts';
import { buildGatewaySeed } from '../src/gateway-build.ts';
import { systemTarPath, writeIso } from '../src/iso.ts';
import { GATEWAY_OVERLAY_NAME } from '../src/constants.ts';

const SECRET = 'Sup3rSecret';
const proxy = parseProxy(`socks5://user:${SECRET}@203.0.113.7:1080`);
const fileMap = () => new Map(buildGatewayFiles({ proxy }).map((f) => [f.path, f]));
const text = (path: string): string => String(fileMap().get(path)?.content);

test('workbay-firewall: на boot-уровне, ставит пакеты с ISO без сети и грузит nft до сети', () => {
  const links = new Map(buildGatewayFiles({ proxy }).filter((f) => f.symlink).map((f) => [f.path, f.symlink]));
  assert.equal(links.get('etc/runlevels/boot/workbay-firewall'), '/etc/init.d/workbay-firewall');
  const init = text('etc/init.d/workbay-firewall');
  assert.match(init, /before networking/);
  assert.match(init, /apk add [^\n]*--no-network[^\n]*nftables dnsmasq/);
  assert.match(init, /nft -f \/etc\/nftables\.nft/);
  // Если пакеты не поставились, nft не грузится, а служба возвращает ошибку (sing-box и DHCP не стартуют).
  assert.match(init, /--repository \/run\/workbay-base\/apks[^\n]*\|\| return 1/);
});

test('sing-box и workbay-dhcp стартуют только после workbay-firewall', () => {
  for (const service of ['sing-box', 'workbay-dhcp']) {
    assert.match(text(`etc/init.d/${service}`), /need[^\n]*\bworkbay-firewall\b/, service);
  }
});

test('sing-box запускается с общего ISO, а не из наложения (нет бинарника в apkovl)', () => {
  const files = buildGatewayFiles({ proxy });
  assert.ok(!files.some((f) => f.path.includes('sing-box') && f.path.startsWith('usr/')));
  assert.match(text('etc/init.d/sing-box'), /command=\/run\/workbay-base\/sing-box/);
});

test('apk world — только alpine-base, пакеты ставит workbay-firewall', () => {
  assert.equal(text('etc/apk/world'), 'alpine-base\n');
});

test('DHCP: dnsmasq с конфигом etc/workbay-dhcp.conf, своё DNS выключено, udhcpd нет', () => {
  const dhcp = text('etc/init.d/workbay-dhcp');
  assert.match(dhcp, /command=\/usr\/sbin\/dnsmasq/);
  assert.match(dhcp, /--conf-file=\/etc\/workbay-dhcp\.conf/);
  assert.match(text('etc/workbay-dhcp.conf'), /^port=0$/m);
  assert.ok(!buildGatewayFiles({ proxy }).some((f) => /udhcpd/.test(f.path + String(f.content))));
});

test('полный список служб: sysinit, boot, shutdown и default включены', () => {
  const links = new Set(buildGatewayFiles({ proxy }).filter((f) => f.symlink).map((f) => f.path));
  for (const p of ['sysinit/devfs', 'sysinit/mdev', 'boot/modules', 'boot/networking', 'boot/sysctl', 'default/local', 'default/sing-box', 'default/workbay-dhcp', 'shutdown/mount-ro']) {
    assert.ok(links.has(`etc/runlevels/${p}`), p);
  }
});

test('сигнал готовности: WORKBAY-GW-READY в COM1 без секретов в диагностике', () => {
  const ready = text('etc/local.d/zz-workbay-ready.start');
  assert.match(ready, /WORKBAY-GW-READY/);
  assert.match(ready, /\/dev\/ttyS0/);
  assert.ok(!/config\.json/.test(ready));
});

test('пароль прокси нигде, кроме etc/sing-box/config.json (0600)', () => {
  const holders = buildGatewayFiles({ proxy }).filter((f) => String(f.content ?? '').includes(SECRET) || String(f.symlink ?? '').includes(SECRET));
  assert.deepEqual(holders.map((f) => f.path), ['etc/sing-box/config.json']);
  assert.equal(holders[0]?.mode, 0o600);
});

const hasSystemTar = process.platform === 'win32' && existsSync(systemTarPath());

test('buildGatewaySeed: ISO собирается, внутри только наложение с паролем', { skip: !hasSystemTar }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbay-seed-'));
  try {
    const iso = join(dir, 'seed.iso');
    await buildGatewaySeed({ proxy }, iso);
    const listing = execFileSync(systemTarPath(), ['-tf', iso], { encoding: 'utf8', windowsHide: true });
    assert.deepEqual(listing.split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^\.\//, '')).filter((l) => l !== '.'), [GATEWAY_OVERLAY_NAME]);
    // Наложение читается из ISO и содержит конфиг sing-box с паролем.
    execFileSync(systemTarPath(), ['-xf', iso, '-C', dir, GATEWAY_OVERLAY_NAME], { windowsHide: true });
    const tar = gunzipSync(readFileSync(join(dir, GATEWAY_OVERLAY_NAME))).toString('latin1');
    assert.ok(tar.includes('etc/sing-box/config.json') && tar.includes(SECRET));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeIso: метка тома проверяется, мусорная метка отвергается', async () => {
  await assert.rejects(writeIso([], join(tmpdir(), 'never.iso'), 'bad label; x'), /метка/i);
  await assert.rejects(writeIso([], join(tmpdir(), 'never.iso'), 'lower'), /метка/i);
});
