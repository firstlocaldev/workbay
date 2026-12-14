import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { probeProxy, type GeoEndpoint } from '../src/proxy-probe.ts';
import type { ProxyConfig } from '../src/proxy.ts';

const servers: Array<net.Server | http.Server> = [];
after(() => {
  for (const s of servers) s.close();
});

const listen = <T extends net.Server | http.Server>(server: T): Promise<number> =>
  new Promise((resolve) => {
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

/** «Сервис геолокации»: отдаёт заданное тело. */
async function geoServer(body: string, status = 200): Promise<GeoEndpoint> {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  const port = await listen(server);
  // Прокси-подделка подключает к этому серверу, что бы ни попросили; host в запросе — как у настоящего.
  return { host: 'geo.example.test', port, secure: false, path: '/json' };
}

const GOOD_BODY = JSON.stringify({ ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' });

interface Seen {
  host?: string;
  port?: number;
  user?: string;
  pass?: string;
  authorization?: string;
}

/** SOCKS5-подделка: проверяет рукопожатие, затем соединяет с локальным «сервисом». */
async function socksProxy(target: GeoEndpoint, credentials?: { user: string; pass: string }): Promise<{ port: number; seen: Seen }> {
  const seen: Seen = {};
  const server = net.createServer((client) => {
    let stage: 'greeting' | 'auth' | 'request' | 'piping' = 'greeting';
    client.on('error', () => undefined);
    client.on('data', (data) => {
      if (stage === 'greeting') {
        const methods = [...data.subarray(2, 2 + data[1]!)];
        if (credentials) {
          if (!methods.includes(2)) return client.end(Buffer.from([5, 0xff]));
          client.write(Buffer.from([5, 2]));
          stage = 'auth';
        } else {
          client.write(Buffer.from([5, 0]));
          stage = 'request';
        }
      } else if (stage === 'auth') {
        const userLength = data[1]!;
        seen.user = data.subarray(2, 2 + userLength).toString('utf8');
        const passLength = data[2 + userLength]!;
        seen.pass = data.subarray(3 + userLength, 3 + userLength + passLength).toString('utf8');
        const ok = seen.user === credentials!.user && seen.pass === credentials!.pass;
        client.write(Buffer.from([1, ok ? 0 : 1]));
        if (!ok) client.end();
        else stage = 'request';
      } else if (stage === 'request') {
        // data[3] === 3 — адрес передан именем, не IP: имя не резолвилось на хосте
        assert.equal(data[3], 3);
        const hostLength = data[4]!;
        seen.host = data.subarray(5, 5 + hostLength).toString('utf8');
        seen.port = data.readUInt16BE(5 + hostLength);
        const upstream = net.connect(target.port, '127.0.0.1', () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          stage = 'piping';
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
      }
    });
  });
  return { port: await listen(server), seen };
}

/** HTTP-прокси (CONNECT) с проверкой Basic-авторизации. */
async function connectProxy(target: GeoEndpoint, expectedAuthorization?: string): Promise<{ port: number; seen: Seen }> {
  const seen: Seen = {};
  const server = net.createServer((client) => {
    client.on('error', () => undefined);
    client.once('data', (data) => {
      const head = data.toString('latin1');
      const connectLine = /^CONNECT ([^ ]+):(\d+) HTTP/.exec(head);
      seen.host = connectLine?.[1];
      seen.port = Number(connectLine?.[2]);
      seen.authorization = /Proxy-Authorization: (.+)\r\n/.exec(head)?.[1];
      if (expectedAuthorization && seen.authorization !== expectedAuthorization) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      const upstream = net.connect(target.port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
    });
  });
  return { port: await listen(server), seen };
}

const proxyAt = (port: number, extra: Partial<ProxyConfig> = {}): ProxyConfig => ({ scheme: 'socks5', host: '127.0.0.1', port, ...extra });

test('SOCKS5 без пароля: страна, IP и пояс берутся через прокси, имя сервиса уходит прокси как имя', async () => {
  const endpoint = await geoServer(GOOD_BODY);
  const proxy = await socksProxy(endpoint);
  const result = await probeProxy(proxyAt(proxy.port), endpoint, 5000);
  assert.deepEqual(result, { ok: true, ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' });
  assert.equal(proxy.seen.host, 'geo.example.test');
  assert.equal(proxy.seen.port, endpoint.port);
});

test('SOCKS5 с логином и паролем (спецсимволы и кириллица)', async () => {
  const endpoint = await geoServer(GOOD_BODY);
  const credentials = { user: 'user"&;', pass: 'п@роль|$(x)' };
  const proxy = await socksProxy(endpoint, credentials);
  const result = await probeProxy(proxyAt(proxy.port, { username: credentials.user, password: credentials.pass }), endpoint, 5000);
  assert.equal(result.ok, true);
  assert.equal(proxy.seen.user, credentials.user);
  assert.equal(proxy.seen.pass, credentials.pass);
});

test('SOCKS5: неверный пароль — понятная причина без пароля', async () => {
  const endpoint = await geoServer(GOOD_BODY);
  const proxy = await socksProxy(endpoint, { user: 'u', pass: 'right' });
  const result = await probeProxy(proxyAt(proxy.port, { username: 'u', password: 'SECRET-wrong' }), endpoint, 5000);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && /логин|парол/.test(result.reason));
  assert.ok(!JSON.stringify(result).includes('SECRET-wrong'));
});

test('HTTP-прокси: CONNECT с Basic-авторизацией', async () => {
  const endpoint = await geoServer(GOOD_BODY);
  const token = `Basic ${Buffer.from('u:p@ss', 'utf8').toString('base64')}`;
  const proxy = await connectProxy(endpoint, token);
  const result = await probeProxy({ scheme: 'http', host: '127.0.0.1', port: proxy.port, username: 'u', password: 'p@ss' }, endpoint, 5000);
  assert.equal(result.ok, true);
  assert.equal(proxy.seen.host, 'geo.example.test');
  assert.equal(proxy.seen.authorization, token);
});

test('HTTP-прокси: 407 — причина «логин или пароль»', async () => {
  const endpoint = await geoServer(GOOD_BODY);
  const proxy = await connectProxy(endpoint, 'Basic expected');
  const result = await probeProxy({ scheme: 'http', host: '127.0.0.1', port: proxy.port, username: 'u', password: 'x' }, endpoint, 5000);
  assert.ok(!result.ok && /логин|парол/.test(result.reason));
});

test('прокси не слушает порт — «не отвечает», без исключения', async () => {
  const closed = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
  const result = await probeProxy(proxyAt(closed), undefined, 3000);
  assert.deepEqual(result, { ok: false, reason: 'прокси не отвечает' });
});

test('прокси принял соединение, но молчит — отказ по таймауту', async () => {
  const silent = net.createServer((c) => c.on('error', () => undefined));
  const port = await listen(silent);
  const started = Date.now();
  const result = await probeProxy(proxyAt(port), { host: 'geo.example.test', port: 80, secure: false, path: '/' }, 300);
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 3000);
});

test('сервис вернул мусор, чужие поля или не 200 — отказ', async () => {
  const bodies: Array<[string, number]> = [
    ['не json', 200],
    [JSON.stringify({ ip: '1.2.3.4', country: 'DE<script>', timezone: 'Europe/Berlin' }), 200],
    [JSON.stringify({ ip: '1.2.3.4', country: 'DE', timezone: 'x y\nz' }), 200],
    [JSON.stringify({ ip: 'абв', country: 'DE', timezone: 'Europe/Berlin' }), 200],
    [JSON.stringify({ country: 'DE', timezone: 'Europe/Berlin' }), 200],
    [GOOD_BODY, 503],
  ];
  for (const [body, status] of bodies) {
    const endpoint = await geoServer(body, status);
    const proxy = await socksProxy(endpoint);
    const result = await probeProxy(proxyAt(proxy.port), endpoint, 5000);
    assert.equal(result.ok, false, body);
  }
});

test('слишком большой ответ обрывается', async () => {
  const endpoint = await geoServer('x'.repeat(200_000));
  const proxy = await socksProxy(endpoint);
  assert.equal((await probeProxy(proxyAt(proxy.port), endpoint, 5000)).ok, false);
});
