import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProxy } from '../src/proxy.ts';
import { ProfileError } from '../src/errors.ts';
import { resolveGatewayInput } from '../src/gateway-resolve.ts';
import { buildGatewayFiles } from '../src/gateway.ts';
import { GATEWAY_DNS_UPSTREAM } from '../src/constants.ts';

const hostProxy = parseProxy('socks5://user:Sup3rSecret@proxy.example.com:1080');
const NOT_FOUND = 'не удалось найти адрес прокси';

test('IP-хост не резолвится: резолвер не вызывается', async () => {
  let calls = 0;
  const out = await resolveGatewayInput({ proxy: parseProxy('socks5://203.0.113.7:1080') }, async () => (calls++, []));
  assert.equal(calls, 0);
  assert.equal(out.proxy.host, '203.0.113.7');
});

test('домен заменяется первым IPv4, остальные поля прокси сохраняются', async () => {
  const out = await resolveGatewayInput({ proxy: hostProxy, proxyUdp: true }, async (h) => {
    assert.equal(h, 'proxy.example.com');
    return ['203.0.113.9', '203.0.113.10'];
  });
  assert.deepEqual(out.proxy, { ...hostProxy, host: '203.0.113.9' });
  assert.equal(out.proxyUdp, true);
});

test('нет записей или ошибка резолвера: понятная ошибка без пароля', async () => {
  for (const resolver of [async () => [], async () => { throw new Error('ENOTFOUND Sup3rSecret'); }]) {
    await assert.rejects(
      resolveGatewayInput({ proxy: hostProxy }, resolver),
      (e: unknown) => e instanceof ProfileError && e.message.includes(NOT_FOUND) && !e.message.includes('Sup3rSecret'),
    );
  }
});

test('ответ резолвера проверяется: мусор вместо IPv4 отвергается', async () => {
  for (const bad of [['1.2.3.4; drop'], ['::1'], ['not-an-ip'], ['']]) {
    await assert.rejects(resolveGatewayInput({ proxy: hostProxy }, async () => bad), /не удалось найти адрес прокси/);
  }
  // мусор в начале не мешает, если дальше есть настоящий адрес
  const out = await resolveGatewayInput({ proxy: hostProxy }, async () => ['bad', '203.0.113.5']);
  assert.equal(out.proxy.host, '203.0.113.5');
});

test('недопустимый хост отвергается до резолвинга (резолвер не вызывается)', async () => {
  let calls = 0;
  await assert.rejects(
    resolveGatewayInput({ proxy: { scheme: 'socks5', host: 'a b', port: 1080 } }, async () => (calls++, ['203.0.113.5'])),
    ProfileError,
  );
  assert.equal(calls, 0);
});

test('после резолвинга в пакете шлюза только IP: домена нет нигде, прямого DNS нет', async () => {
  const resolved = await resolveGatewayInput({ proxy: hostProxy }, async () => ['203.0.113.9']);
  const files = buildGatewayFiles(resolved);
  for (const f of files) assert.ok(!String(f.content).includes('proxy.example.com'), f.path);
  const nft = String(files.find((f) => f.path === 'etc/nftables.nft')?.content);
  assert.match(nft, /ip daddr 203\.0\.113\.9 tcp dport 1080 accept/);
  const cfg = JSON.parse(String(files.find((f) => f.path === 'etc/sing-box/config.json')?.content));
  assert.equal(cfg.outbounds[0].server, '203.0.113.9');
  assert.equal(cfg.route.default_domain_resolver, undefined);
  assert.ok(!cfg.dns.servers.some((s: { detour?: string }) => s.detour === undefined));
  assert.equal(GATEWAY_DNS_UPSTREAM, '1.1.1.1');
});
