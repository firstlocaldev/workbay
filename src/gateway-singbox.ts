import {
  GATEWAY_DNS_PORT, GATEWAY_DNS_UPSTREAM, GATEWAY_LAN_ADDRESS,
  GATEWAY_TPROXY_PORT, GATEWAY_WAN_IFACE,
} from './constants.ts';
import { checkGatewayInput, type GatewayInput } from './gateway-input.ts';

export type SingBoxConfig = Record<string, unknown>;

const PROXY_TAG = 'proxy';
const DNS_PROXY_TAG = 'dns-proxy';

/**
 * Конфиг sing-box 1.12 для шлюза. Чистая функция: ничего не пишет и не логирует.
 * Единственный аутбаунд — прокси профиля (direct-аутбаунда нет), final = proxy.
 * Соединение sing-box с самим прокси идёт штатным dial-ом аутбаунда, а не маршрутами профиля.
 */
export function buildSingBoxConfig(input: GatewayInput): SingBoxConfig {
  const { proxy, proxyUdp } = checkGatewayInput(input);

  const outbound: Record<string, unknown> = {
    type: proxy.scheme === 'socks5' ? 'socks' : 'http',
    tag: PROXY_TAG,
    server: proxy.host,
    server_port: proxy.port,
  };
  if (proxy.scheme === 'socks5') {
    outbound.version = '5';
    if (!proxyUdp) outbound.network = 'tcp';
  }
  if (proxy.username !== undefined) outbound.username = proxy.username;
  if (proxy.password !== undefined) outbound.password = proxy.password;

  const dnsServers: Record<string, unknown>[] = [
    { type: 'tcp', tag: DNS_PROXY_TAG, server: GATEWAY_DNS_UPSTREAM, server_port: GATEWAY_DNS_PORT, detour: PROXY_TAG },
  ];

  const routeRules: Record<string, unknown>[] = [
    { inbound: ['dns-in'], action: 'hijack-dns' },
    { port: GATEWAY_DNS_PORT, action: 'hijack-dns' },
  ];
  if (!proxyUdp) routeRules.push({ network: 'udp', action: 'reject', method: 'drop' });
  routeRules.push({ ip_is_private: true, action: 'reject' });

  const route: Record<string, unknown> = {
    rules: routeRules,
    final: PROXY_TAG,
    default_interface: GATEWAY_WAN_IFACE,
  };

  return {
    log: { level: 'error', timestamp: true },
    dns: { servers: dnsServers, rules: [], final: DNS_PROXY_TAG, strategy: 'ipv4_only' },
    inbounds: [
      { type: 'tproxy', tag: 'tproxy-in', listen: '0.0.0.0', listen_port: GATEWAY_TPROXY_PORT },
      { type: 'direct', tag: 'dns-in', listen: GATEWAY_LAN_ADDRESS, listen_port: GATEWAY_DNS_PORT },
    ],
    outbounds: [outbound],
    route,
  };
}
