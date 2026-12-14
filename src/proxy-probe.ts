import net from 'node:net';
import tls from 'node:tls';
import type { ProxyConfig } from './proxy.ts';

/**
 * Проверка прокси: запрос геолокации ЧЕРЕЗ прокси (туннель CONNECT или SOCKS5), а не напрямую.
 * Адрес сервиса геолокации зашит в код (пользователь его не задаёт); имя сервера уходит прокси как домен —
 * на хосте оно не резолвится.
 */

export interface GeoEndpoint {
  host: string;
  port: number;
  secure: boolean;
  path: string;
}

export const GEO_ENDPOINT: GeoEndpoint = { host: 'ipinfo.io', port: 443, secure: true, path: '/json' };

export type ProxyProbeResult =
  | { ok: true; ip: string; country: string; timezone: string }
  | { ok: false; reason: string };

export type ProxyProbe = (proxy: ProxyConfig) => Promise<ProxyProbeResult>;

export const PROXY_PROBE_TIMEOUT_MS = 10_000;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_SOCKS_FIELD_BYTES = 255;

const SOCKS_VERSION = 5;
const SOCKS_AUTH_VERSION = 1;
const SOCKS_METHOD_NONE = 0;
const SOCKS_METHOD_PASSWORD = 2;
const SOCKS_METHOD_REJECTED = 0xff;
const SOCKS_CMD_CONNECT = 1;
const SOCKS_ATYP_IPV4 = 1;
const SOCKS_ATYP_DOMAIN = 3;
const SOCKS_ATYP_IPV6 = 4;
const SOCKS_IPV4_BYTES = 4;
const SOCKS_IPV6_BYTES = 16;
const SOCKS_PORT_BYTES = 2;

const HEADER_END = Buffer.from('\r\n\r\n');
const IP_PATTERN = /^[0-9a-f:.]{3,45}$/i;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const TIMEZONE_PATTERN = /^[A-Za-z0-9_+/-]{1,64}$/;

/** Ошибка проверки с готовым для человека текстом (без логина и пароля). */
class ProbeFailure extends Error {}

const REASON_UNREACHABLE = 'прокси не отвечает';
const REASON_AUTH = 'прокси отклонил логин или пароль';
const REASON_REFUSED = 'прокси не смог открыть соединение';
const REASON_BAD_RESPONSE = 'прокси дал неожиданный ответ';

/** Побайтовое чтение из сокета во время рукопожатия с прокси. */
class SocketReader {
  private buffer: Buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private closed = false;
  private readonly socket: net.Socket;
  private readonly onData = (chunk: Buffer): void => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.notify();
  };
  private readonly onError = (error: Error): void => {
    this.failure = error;
    this.notify();
  };
  private readonly onClose = (): void => {
    this.closed = true;
    this.notify();
  };

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  async readBytes(count: number): Promise<Buffer> {
    await this.waitFor(() => this.buffer.length >= count);
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  async readHeaders(): Promise<string> {
    await this.waitFor(() => this.buffer.includes(HEADER_END) || this.buffer.length > MAX_HEADER_BYTES);
    const end = this.buffer.indexOf(HEADER_END);
    if (end < 0) throw new ProbeFailure(REASON_BAD_RESPONSE);
    const text = this.buffer.subarray(0, end).toString('latin1');
    this.buffer = this.buffer.subarray(end + HEADER_END.length);
    return text;
  }

  /** Отдаёт сокет дальше (TLS/HTTP): слушатели снимаются, лишние байты возвращаются в поток. */
  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    this.socket.pause();
    if (this.buffer.length > 0) this.socket.unshift(this.buffer);
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private async waitFor(ready: () => boolean): Promise<void> {
    while (!ready()) {
      if (this.failure || this.closed) throw new ProbeFailure(REASON_UNREACHABLE);
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

function utf8Field(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > MAX_SOCKS_FIELD_BYTES) throw new ProbeFailure(REASON_AUTH);
  return bytes;
}

async function socksHandshake(reader: SocketReader, socket: net.Socket, proxy: ProxyConfig, host: string, port: number): Promise<void> {
  const hasCredentials = proxy.username !== undefined || proxy.password !== undefined;
  const methods = hasCredentials ? [SOCKS_METHOD_NONE, SOCKS_METHOD_PASSWORD] : [SOCKS_METHOD_NONE];
  socket.write(Buffer.from([SOCKS_VERSION, methods.length, ...methods]));
  const [version, method] = await reader.readBytes(2);
  if (version !== SOCKS_VERSION || method === SOCKS_METHOD_REJECTED) throw new ProbeFailure(hasCredentials ? REASON_AUTH : REASON_REFUSED);
  if (method === SOCKS_METHOD_PASSWORD) {
    const user = utf8Field(proxy.username ?? '');
    const pass = utf8Field(proxy.password ?? '');
    socket.write(Buffer.concat([Buffer.from([SOCKS_AUTH_VERSION, user.length]), user, Buffer.from([pass.length]), pass]));
    const [, status] = await reader.readBytes(2);
    if (status !== 0) throw new ProbeFailure(REASON_AUTH);
  } else if (method !== SOCKS_METHOD_NONE) {
    throw new ProbeFailure(REASON_REFUSED);
  }
  const hostBytes = Buffer.from(host, 'utf8');
  if (hostBytes.length > MAX_SOCKS_FIELD_BYTES) throw new ProbeFailure(REASON_REFUSED);
  const portBytes = Buffer.alloc(SOCKS_PORT_BYTES);
  portBytes.writeUInt16BE(port);
  socket.write(Buffer.concat([Buffer.from([SOCKS_VERSION, SOCKS_CMD_CONNECT, 0, SOCKS_ATYP_DOMAIN, hostBytes.length]), hostBytes, portBytes]));
  const [replyVersion, reply, , addressType] = await reader.readBytes(4);
  if (replyVersion !== SOCKS_VERSION || reply !== 0) throw new ProbeFailure(REASON_REFUSED);
  let skip: number;
  if (addressType === SOCKS_ATYP_IPV4) skip = SOCKS_IPV4_BYTES;
  else if (addressType === SOCKS_ATYP_IPV6) skip = SOCKS_IPV6_BYTES;
  else if (addressType === SOCKS_ATYP_DOMAIN) skip = (await reader.readBytes(1))[0]!;
  else throw new ProbeFailure(REASON_BAD_RESPONSE);
  await reader.readBytes(skip + SOCKS_PORT_BYTES);
}

async function httpConnectHandshake(reader: SocketReader, socket: net.Socket, proxy: ProxyConfig, host: string, port: number): Promise<void> {
  const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
  if (proxy.username !== undefined || proxy.password !== undefined) {
    const token = Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`, 'utf8').toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(await reader.readHeaders());
  if (!status) throw new ProbeFailure(REASON_BAD_RESPONSE);
  if (status[1] === '407') throw new ProbeFailure(REASON_AUTH);
  if (status[1] !== '200') throw new ProbeFailure(REASON_REFUSED);
}

function waitForConnect(socket: net.Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', () => reject(new ProbeFailure(REASON_UNREACHABLE)));
    socket.once('close', () => reject(new ProbeFailure(REASON_UNREACHABLE)));
  });
}

function readResponse(stream: net.Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        stream.destroy();
        reject(new ProbeFailure(REASON_BAD_RESPONSE));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', () => reject(new ProbeFailure(REASON_UNREACHABLE)));
    stream.on('close', () => resolve(Buffer.concat(chunks)));
    stream.resume();
  });
}

function parseGeoResponse(raw: Buffer): ProxyProbeResult {
  const text = raw.toString('utf8');
  const split = text.indexOf('\r\n\r\n');
  if (split < 0 || !/^HTTP\/1\.[01] 200/.test(text)) throw new ProbeFailure(REASON_BAD_RESPONSE);
  let data: unknown;
  try {
    data = JSON.parse(text.slice(split + HEADER_END.length));
  } catch {
    throw new ProbeFailure(REASON_BAD_RESPONSE);
  }
  const { ip, country, timezone } = (data ?? {}) as Record<string, unknown>;
  if (typeof ip !== 'string' || !IP_PATTERN.test(ip) || typeof country !== 'string' || !COUNTRY_PATTERN.test(country) || typeof timezone !== 'string' || !TIMEZONE_PATTERN.test(timezone)) {
    throw new ProbeFailure(REASON_BAD_RESPONSE);
  }
  return { ok: true, ip, country, timezone };
}

/** Запрашивает геолокацию через прокси. Любая неудача — {ok:false, reason}, текст без логина и пароля. */
export async function probeProxy(proxy: ProxyConfig, endpoint: GeoEndpoint = GEO_ENDPOINT, timeoutMs: number = PROXY_PROBE_TIMEOUT_MS): Promise<ProxyProbeResult> {
  let socket: net.Socket | undefined;
  const timer = setTimeout(() => socket?.destroy(), timeoutMs);
  try {
    socket = net.connect({ host: proxy.host, port: proxy.port });
    await waitForConnect(socket);
    const reader = new SocketReader(socket);
    if (proxy.scheme === 'socks5') await socksHandshake(reader, socket, proxy, endpoint.host, endpoint.port);
    else await httpConnectHandshake(reader, socket, proxy, endpoint.host, endpoint.port);
    reader.detach();
    const stream: net.Socket = endpoint.secure ? tls.connect({ socket, servername: endpoint.host }) : socket;
    socket = stream;
    stream.write(`GET ${endpoint.path} HTTP/1.0\r\nHost: ${endpoint.host}\r\nAccept: application/json\r\nUser-Agent: curl/8.5.0\r\n\r\n`);
    return parseGeoResponse(await readResponse(stream));
  } catch (error) {
    return { ok: false, reason: error instanceof ProbeFailure ? error.message : REASON_UNREACHABLE };
  } finally {
    clearTimeout(timer);
    socket?.destroy();
  }
}
