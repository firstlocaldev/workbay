import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProxy } from '../src/proxy.ts';
import { ProfileError } from '../src/errors.ts';
import { buildSingBoxConfig } from '../src/gateway-singbox.ts';

const SECRET = 'p@ss"w;ord|&';
const socksIp = parseProxy(`socks5://user:${encodeURIComponent(SECRET)}@203.0.113.7:1080`);
const socksHost = parseProxy('socks5://proxy.example.com:1080');
const httpIp = parseProxy('http://203.0.113.8:3128');

type Json = Record<string, any>;
const build = (proxy = socksIp, proxyUdp = false): Json => buildSingBoxConfig({ proxy, proxyUdp }) as Json;

test('финальный маршрут = proxy, direct-аутбаундов нет вообще', () => {
  for (const cfg of [build(), build(httpIp), build(socksIp, true)]) {
    assert.equal(cfg.route.final, 'proxy');
    assert.equal(cfg.outbounds.length, 1);
    assert.equal(cfg.outbounds[0].tag, 'proxy');
    assert.ok(['socks', 'http'].includes(cfg.outbounds[0].type));
    assert.ok(!cfg.outbounds.some((o: Json) => o.type === 'direct'));
  }
});

test('ни одно правило маршрута не ведёт в direct и не обходит proxy', () => {
  const cfg = build();
  for (const rule of cfg.route.rules) {
    assert.notEqual(rule.outbound, 'direct');
    if (rule.outbound !== undefined) assert.equal(rule.outbound, 'proxy');
  }
});

test('DNS: единственный рабочий сервер идёт через proxy, final = он же', () => {
  const cfg = build();
  const dnsProxy = cfg.dns.servers.find((s: Json) => s.tag === cfg.dns.final);
  assert.ok(dnsProxy);
  assert.equal(dnsProxy.detour, 'proxy');
  assert.ok(['tcp', 'https', 'tls'].includes(dnsProxy.type));
  assert.equal(cfg.dns.strategy, 'ipv4_only');
});

test('DNS: единственный сервер, весь через proxy; bootstrap-DNS и прямых серверов нет', () => {
  const cfg = build(socksIp);
  assert.equal(cfg.dns.servers.length, 1);
  assert.ok(cfg.dns.servers.every((s: Json) => s.detour === 'proxy'));
  assert.equal(cfg.dns.rules.length, 0);
  assert.equal(cfg.route.default_domain_resolver, undefined);
  assert.ok(!JSON.stringify(cfg).includes('bootstrap'));
});

test('доменный прокси в генератор не принимается: нужен IPv4 после резолвинга', () => {
  assert.throws(() => buildSingBoxConfig({ proxy: socksHost }), (e: unknown) => e instanceof ProfileError && /IPv4/.test(e.message));
});

test('DNS профиля перехватывается: порт 53 на любой адрес и свой dns-in', () => {
  const rules = build().route.rules as Json[];
  assert.ok(rules.some((r) => r.action === 'hijack-dns' && r.inbound?.includes('dns-in')));
  assert.ok(rules.some((r) => r.action === 'hijack-dns' && r.port === 53));
  const idxHijack = rules.findIndex((r) => r.port === 53);
  const idxPrivate = rules.findIndex((r) => r.ip_is_private);
  assert.ok(idxHijack < idxPrivate, 'DNS перехватывается раньше остальных правил');
});

test('IPv6 выключен: ipv4_only и слушаем только IPv4', () => {
  const cfg = build();
  assert.equal(cfg.dns.strategy, 'ipv4_only');
  for (const inbound of cfg.inbounds) assert.ok(!String(inbound.listen).includes(':'));
});

test('UDP без поддержки прокси: отбрасывается, socks ограничен tcp', () => {
  const cfg = build(socksIp, false);
  const drop = cfg.route.rules.find((r: Json) => r.network === 'udp');
  assert.deepEqual(drop, { network: 'udp', action: 'reject', method: 'drop' });
  assert.equal(cfg.outbounds[0].network, 'tcp');
  const idxHijack = cfg.route.rules.findIndex((r: Json) => r.port === 53);
  assert.ok(idxHijack < cfg.route.rules.indexOf(drop), 'DNS-UDP не отбрасывается');
});

test('UDP с поддержкой прокси: правила отбрасывания нет', () => {
  const cfg = build(socksIp, true);
  assert.ok(!cfg.route.rules.some((r: Json) => r.network === 'udp'));
  assert.equal(cfg.outbounds[0].network, undefined);
});

test('http-прокси: UDP невозможен даже при proxyUdp=true', () => {
  const cfg = build(httpIp, true);
  assert.equal(cfg.outbounds[0].type, 'http');
  assert.ok(cfg.route.rules.some((r: Json) => r.network === 'udp' && r.action === 'reject'));
});

test('частные адреса назначения (хост, LAN) для профиля закрыты', () => {
  assert.ok(build().route.rules.some((r: Json) => r.ip_is_private === true && r.action === 'reject'));
});

test('исходящие sing-box привязаны к WAN-интерфейсу, не к eth1', () => {
  assert.equal(build().route.default_interface, 'eth0');
});

test('логин и пароль попадают в аутбаунд как есть (JSON-экранирование), нигде больше', () => {
  const text = JSON.stringify(build());
  const parsed = JSON.parse(text) as Json;
  assert.equal(parsed.outbounds[0].username, 'user');
  assert.equal(parsed.outbounds[0].password, SECRET);
  assert.equal(text.split(JSON.stringify(SECRET).slice(1, -1)).length - 1, 1);
});

test('без логина в аутбаунде нет username/password', () => {
  const o = build(httpIp).outbounds[0];
  assert.ok(!('username' in o) && !('password' in o));
});

test('генератор ничего не пишет в консоль', () => {
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const calls: unknown[][] = [];
  for (const k of Object.keys(orig) as (keyof typeof orig)[]) console[k] = (...a: unknown[]) => void calls.push(a);
  try {
    build();
    build(httpIp, true);
  } finally {
    Object.assign(console, orig);
  }
  assert.equal(calls.length, 0);
});

test('плохой прокси отвергается без пароля в тексте ошибки', () => {
  const bad = { scheme: 'socks5', host: 'a b', port: 1080, username: 'u', password: SECRET } as const;
  assert.throws(
    () => buildSingBoxConfig({ proxy: bad }),
    (e: unknown) => e instanceof ProfileError && !e.message.includes(SECRET),
  );
  for (const port of [0, 70000, 1.5, NaN]) {
    assert.throws(() => buildSingBoxConfig({ proxy: { scheme: 'socks5', host: '1.2.3.4', port } }), ProfileError);
  }
  assert.throws(() => buildSingBoxConfig({ proxy: { scheme: 'socks5', host: '2001:db8::1', port: 1080 } }), ProfileError);
  assert.throws(() => buildSingBoxConfig({ proxy: { scheme: 'ftp' as 'socks5', host: '1.2.3.4', port: 1 } }), ProfileError);
});
