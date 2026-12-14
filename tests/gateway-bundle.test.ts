import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { parseProxy } from '../src/proxy.ts';
import { buildGatewayFiles } from '../src/gateway.ts';
import { buildTarGz } from '../src/tar.ts';

const proxy = parseProxy('socks5://user:Sup3rSecret@203.0.113.7:1080');

function fileMap() {
  return new Map(buildGatewayFiles({ proxy }).map((f) => [f.path, f]));
}

test('в пакете шлюза есть все нужные файлы', () => {
  const files = fileMap();
  for (const p of [
    'etc/sing-box/config.json',
    'etc/nftables.nft',
    'etc/workbay-dhcp.conf',
    'etc/network/interfaces',
    'etc/sysctl.d/90-workbay.conf',
    'etc/local.d/workbay-tproxy.start',
    'etc/init.d/sing-box',
    'etc/init.d/workbay-dhcp',
  ]) assert.ok(files.has(p), p);
});

test('пароль прокси только в config.json, и файл закрыт (0600)', () => {
  const files = buildGatewayFiles({ proxy });
  const holders = files.filter((f) => String(f.content).includes('Sup3rSecret'));
  assert.deepEqual(holders.map((f) => f.path), ['etc/sing-box/config.json']);
  assert.equal(holders[0]?.mode, 0o600);
  JSON.parse(String(holders[0]?.content));
});

test('сеть шлюза: eth0 dhcp, eth1 статический 10.77.0.1/24, IPv6 выключен, ip_forward=0', () => {
  const files = fileMap();
  const ifaces = String(files.get('etc/network/interfaces')?.content);
  assert.match(ifaces, /iface eth0 inet dhcp/);
  assert.match(ifaces, /iface eth1 inet static[\s\S]*address 10\.77\.0\.1[\s\S]*netmask 255\.255\.255\.0/);
  assert.ok(!/inet6/.test(ifaces));
  const sysctl = String(files.get('etc/sysctl.d/90-workbay.conf')?.content);
  assert.match(sysctl, /net\.ipv6\.conf\.all\.disable_ipv6 = 1/);
  assert.match(sysctl, /net\.ipv4\.ip_forward = 0/);
});

test('tproxy-маршрутизация: метка 1 -> таблица 100 -> local', () => {
  const start = String(fileMap().get('etc/local.d/workbay-tproxy.start')?.content);
  assert.match(start, /ip rule add fwmark 1 lookup 100/);
  assert.match(start, /ip route add local 0\.0\.0\.0\/0 dev lo table 100/);
  assert.equal(fileMap().get('etc/local.d/workbay-tproxy.start')?.mode, 0o755);
});

test('sing-box запускается под наблюдением и после workbay-firewall (фаервол раньше трафика)', () => {
  const init = String(fileMap().get('etc/init.d/sing-box')?.content);
  assert.match(init, /supervisor=supervise-daemon/);
  assert.match(init, /need[^\n]*workbay-firewall/);
  assert.match(init, /sing-box run -c \/etc\/sing-box\/config\.json|command_args="run -c \/etc\/sing-box\/config\.json"/);
});

test('автозапуск: workbay-firewall включён на boot-уровне, остальное default', () => {
  const links = buildGatewayFiles({ proxy }).filter((f) => f.symlink);
  const map = new Map(links.map((l) => [l.path, l.symlink]));
  assert.equal(map.get('etc/runlevels/boot/workbay-firewall'), '/etc/init.d/workbay-firewall');
  assert.equal(map.get('etc/runlevels/default/sing-box'), '/etc/init.d/sing-box');
  assert.equal(map.get('etc/runlevels/default/workbay-dhcp'), '/etc/init.d/workbay-dhcp');
  assert.equal(map.get('etc/runlevels/default/local'), '/etc/init.d/local');
});

test('генератор файлов не пишет в консоль', () => {
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  let calls = 0;
  for (const k of Object.keys(orig) as (keyof typeof orig)[]) console[k] = () => void calls++;
  try {
    buildGatewayFiles({ proxy });
  } finally {
    Object.assign(console, orig);
  }
  assert.equal(calls, 0);
});

// Читалка ustar для проверки собственного писателя.
function readTar(buf: Buffer) {
  const out: { name: string; mode: number; type: string; link: string; data: string; uid: number; sumOk: boolean }[] = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, l: number) => h.toString('latin1', a, a + l).replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12), 8);
    const stored = parseInt(str(148, 8), 8);
    const copy = Buffer.from(h);
    copy.fill(0x20, 148, 156);
    const sum = copy.reduce((a, b) => a + b, 0);
    out.push({
      name: str(0, 100), mode: parseInt(str(100, 8), 8), uid: parseInt(str(108, 8), 8), type: str(156, 1),
      link: str(157, 100), data: buf.toString('utf8', off + 512, off + 512 + size), sumOk: sum === stored,
    });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test('tar.gz: корректные заголовки, права, root-владелец, симлинки, каталоги', () => {
  const gz = buildTarGz([
    { path: 'etc/a.conf', mode: 0o600, content: Buffer.from('hello') },
    { path: 'etc/runlevels/boot/x', mode: 0o777, symlink: '/etc/init.d/x' },
  ]);
  const entries = readTar(gunzipSync(gz));
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('etc/') && names.includes('etc/runlevels/boot/'));
  const a = entries.find((e) => e.name === 'etc/a.conf');
  assert.deepEqual([a?.mode, a?.uid, a?.type, a?.data, a?.sumOk], [0o600, 0, '0', 'hello', true]);
  const l = entries.find((e) => e.name === 'etc/runlevels/boot/x');
  assert.deepEqual([l?.type, l?.link, l?.sumOk], ['2', '/etc/init.d/x', true]);
  assert.ok(entries.every((e) => e.sumOk));
});

test('tar.gz: результат детерминирован, опасные пути отвергаются', () => {
  const e = [{ path: 'etc/a', mode: 0o644, content: Buffer.from('x') }];
  assert.deepEqual(buildTarGz(e), buildTarGz(e));
  for (const p of ['../etc/a', '/etc/a', 'etc/../../a', 'a\0b', '', 'x'.repeat(101)]) {
    assert.throws(() => buildTarGz([{ path: p, mode: 0o644, content: Buffer.alloc(0) }]), /путь/i, p);
  }
});
