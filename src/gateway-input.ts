import { isIPv4 } from 'node:net';
import { HOST_MAX_LENGTH, PORT_MAX, PORT_MIN } from './constants.ts';
import { ProfileError } from './errors.ts';
import type { ProxyConfig } from './proxy.ts';

export interface GatewayInput {
  proxy: ProxyConfig;
  /** Прокси умеет UDP (только socks5). Нет — UDP профиля отбрасывается. */
  proxyUdp?: boolean;
}

export interface CheckedGatewayInput {
  proxy: ProxyConfig;
  proxyUdp: boolean;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/** Схема, порт и вид хоста (IPv4 или допустимое доменное имя). Домен для резолвинга хостом, не для шлюза. */
export function checkProxyShape(proxy: ProxyConfig): void {
  if (proxy.scheme !== 'socks5' && proxy.scheme !== 'http') {
    throw new ProfileError('proxy-scheme', 'Шлюз поддерживает только socks5 и http прокси.');
  }
  if (!Number.isInteger(proxy.port) || proxy.port < PORT_MIN || proxy.port > PORT_MAX) {
    throw new ProfileError('proxy-port', `Порт прокси должен быть целым числом от ${PORT_MIN} до ${PORT_MAX}.`);
  }
  if (!isIPv4(proxy.host) && (proxy.host.length > HOST_MAX_LENGTH || !HOSTNAME.test(proxy.host))) {
    throw new ProfileError('proxy-host', 'Адрес прокси для шлюза: нужен IPv4 или доменное имя (IPv6 не поддерживается).');
  }
}

/**
 * Генераторы доверяют только проверенному входу: в фаервол и конфиг попадают лишь IPv4 и целый порт.
 * Домен сюда не допускается — его заранее превращает в IP resolveGatewayInput.
 */
export function checkGatewayInput(input: GatewayInput): CheckedGatewayInput {
  const { proxy } = input;
  checkProxyShape(proxy);
  if (!isIPv4(proxy.host)) {
    throw new ProfileError('proxy-host-not-ip', 'Шлюзу нужен IPv4-адрес прокси: домен сначала превращается в адрес на хосте.');
  }
  return { proxy, proxyUdp: proxy.scheme === 'socks5' && input.proxyUdp === true };
}
