import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProxy } from '../src/proxy.ts';
import { ProfileError } from '../src/errors.ts';
import { buildNftRules, buildDhcpConfig } from '../src/gateway-nft.ts';

const ipProxy = parseProxy('socks5://u:SeCrEt@203.0.113.7:1080');
const hostProxy = parseProxy('socks5://proxy.example.com:1080');

function chain(rules: string, name: string): string {
  const m = new RegExp(`chain ${name} \\{([\\s\\S]*?)\\n  \\}`).exec(rules);
  assert.ok(m, `нет цепочки ${name}`);
  return m[1] as string;
}

test('forward: политика DROP и ни одного accept (нет пути eth1 -> eth0)', () => {
  const body = chain(buildNftRules({ proxy: ipProxy }), 'forward');
  assert.match(body, /policy drop;/);
  assert.ok(!/accept/.test(body));
});

test('input/output/forward: политика drop и IPv6 отбрасывается первым правилом', () => {
  const rules = buildNftRules({ proxy: ipProxy });
  for (const name of ['input', 'forward', 'output']) {
    const body = chain(rules, name);
    assert.match(body, /policy drop;/, name);
    const firstRule = body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('type'))[0];
    assert.equal(firstRule, 'meta nfproto ipv6 drop', name);
  }
});

test('нигде нет правила accept из eth1 в eth0', () => {
  const rules = buildNftRules({ proxy: ipProxy, proxyUdp: true });
  assert.ok(!/iifname "eth1"[^\n]*oifname "eth0"/.test(rules));
  assert.ok(!/oifname "eth0"[^\n]*iifname "eth1"/.test(rules));
});

test('tproxy: только входящее с eth1, на порт sing-box, метка ставится', () => {
  const body = chain(buildNftRules({ proxy: ipProxy }), 'prerouting_tproxy');
  assert.match(body, /iifname "eth1" meta l4proto tcp tproxy ip to :12345 meta mark set 0x1 accept/);
  for (const line of body.split('\n').filter((l) => l.includes('tproxy ip'))) assert.match(line, /^\s*iifname "eth1"/);
});

test('udp в tproxy только если прокси умеет UDP', () => {
  assert.ok(!/l4proto udp tproxy/.test(buildNftRules({ proxy: ipProxy, proxyUdp: false })));
  assert.match(buildNftRules({ proxy: ipProxy, proxyUdp: true }), /meta l4proto udp tproxy ip to :12345/);
});

test('трафик самого шлюза и DHCP/DNS шлюза не уходит в tproxy', () => {
  const body = chain(buildNftRules({ proxy: ipProxy }), 'prerouting_tproxy');
  assert.match(body, /ip daddr \{ 10\.77\.0\.1, 255\.255\.255\.255 \} return/);
});

test('output шлюза: наружу только к IP:порту прокси', () => {
  const body = chain(buildNftRules({ proxy: ipProxy }), 'output');
  const toEth0 = body.split('\n').filter((l) => l.includes('oifname "eth0"'));
  assert.ok(toEth0.some((l) => l.includes('ip daddr 203.0.113.7 tcp dport 1080 accept')));
  assert.ok(!toEth0.some((l) => /accept/.test(l) && !/203\.0\.113\.7|dport 67/.test(l)));
  assert.ok(!/udp dport 1080/.test(body));
});

test('output шлюза с UDP-прокси: добавлен udp на тот же адрес', () => {
  assert.match(chain(buildNftRules({ proxy: ipProxy, proxyUdp: true }), 'output'), /ip daddr 203\.0\.113\.7 meta l4proto udp accept/);
});

test('нет accept наружу без ip daddr (кроме DHCP-клиента), нет прямого DNS и bootstrap', () => {
  for (const udp of [false, true]) {
    const rules = buildNftRules({ proxy: ipProxy, proxyUdp: udp });
    const toEth0 = chain(rules, 'output').split('\n').filter((l) => l.includes('oifname "eth0"') && /accept/.test(l));
    for (const l of toEth0) assert.ok(l.includes('ip daddr 203.0.113.7') || l.includes('udp dport 67'), l);
    assert.ok(!rules.includes('1.1.1.1'));
    assert.ok(!rules.includes('GATEWAY_BOOTSTRAP_DNS'));
  }
});

test('доменный прокси в генератор не принимается: нужен IPv4 после резолвинга', () => {
  assert.throws(() => buildNftRules({ proxy: hostProxy }), (e: unknown) => e instanceof ProfileError && /IPv4/.test(e.message));
});

test('input: с eth1 принимаем только DHCP, DNS шлюза и tproxy-метку', () => {
  const body = chain(buildNftRules({ proxy: ipProxy }), 'input');
  const fromEth1 = body.split('\n').filter((l) => l.includes('iifname "eth1"') && /accept/.test(l));
  assert.equal(fromEth1.length, 4);
  for (const l of fromEth1) assert.match(l, /dport 67|dport 53|mark 0x1/);
});

test('в правилах нет пароля/логина, а недопустимый прокси отвергается', () => {
  const rules = buildNftRules({ proxy: ipProxy });
  assert.ok(!rules.includes('SeCrEt') && !/\bu\b.*Secret/i.test(rules));
  assert.throws(() => buildNftRules({ proxy: { scheme: 'socks5', host: '1.2.3.4; drop', port: 1080 } }), ProfileError);
  assert.throws(() => buildNftRules({ proxy: { scheme: 'socks5', host: '1.2.3.4', port: 0 } }), ProfileError);
});

test('DHCP: eth1, шлюз = маршрут и DNS, диапазон 10.77.0.x', () => {
  const conf = buildDhcpConfig();
  assert.match(conf, /^port=0$/m, 'свой DNS у dnsmasq выключен: DNS профиля идёт только в sing-box');
  assert.match(conf, /^interface=eth1$/m);
  assert.match(conf, /^bind-interfaces$/m);
  assert.match(conf, /^dhcp-range=10\.77\.0\.10,10\.77\.0\.50,255\.255\.255\.0,\d+$/m);
  assert.match(conf, /^dhcp-option=option:router,10\.77\.0\.1$/m);
  assert.match(conf, /^dhcp-option=option:dns-server,10\.77\.0\.1$/m);
  assert.doesNotMatch(conf, /eth0/, 'DHCP не слушает внешний интерфейс');
});
