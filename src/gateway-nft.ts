import {
  GATEWAY_DHCP_END, GATEWAY_DHCP_LEASE_FILE, GATEWAY_DHCP_LEASE_SECONDS, GATEWAY_DHCP_MAX_LEASES, GATEWAY_DHCP_START,
  GATEWAY_DNS_PORT, GATEWAY_LAN_ADDRESS, GATEWAY_LAN_IFACE, GATEWAY_LAN_NETMASK, GATEWAY_TPROXY_MARK,
  GATEWAY_TPROXY_PORT, GATEWAY_WAN_IFACE,
} from './constants.ts';
import { checkGatewayInput, type GatewayInput } from './gateway-input.ts';

const LAN = `"${GATEWAY_LAN_IFACE}"`;
const WAN = `"${GATEWAY_WAN_IFACE}"`;
const MARK = `0x${GATEWAY_TPROXY_MARK.toString(16)}`;

const body = (lines: string[]): string => lines.map((l) => `    ${l}`).join('\n');

/**
 * Правила nftables шлюза. Политика DROP везде; forward не содержит ни одного accept
 * (пакеты профиля не пересылаются, а перехватываются tproxy в sing-box); IPv6 отбрасывается.
 */
export function buildNftRules(input: GatewayInput): string {
  const { proxy, proxyUdp } = checkGatewayInput(input);

  // Наружу шлюз ходит только на IP:порт прокси.
  const outToProxy = [
    `oifname ${WAN} ip daddr ${proxy.host} tcp dport ${proxy.port} accept`,
    ...(proxyUdp ? [`oifname ${WAN} ip daddr ${proxy.host} meta l4proto udp accept`] : []),
  ];

  const tproxyLines = ['tcp', ...(proxyUdp ? ['udp'] : [])].map(
    (proto) => `iifname ${LAN} meta l4proto ${proto} tproxy ip to :${GATEWAY_TPROXY_PORT} meta mark set ${MARK} accept`,
  );

  return `flush ruleset

table inet workbay {
  chain input {
    type filter hook input priority 0; policy drop;
${body([
  'meta nfproto ipv6 drop',
  'iifname "lo" accept',
  'ct state invalid drop',
  'ct state established,related accept',
  `iifname ${WAN} udp sport 67 udp dport 68 accept`,
  `iifname ${LAN} udp dport 67 accept`,
  `iifname ${LAN} ip daddr ${GATEWAY_LAN_ADDRESS} udp dport ${GATEWAY_DNS_PORT} accept`,
  `iifname ${LAN} ip daddr ${GATEWAY_LAN_ADDRESS} tcp dport ${GATEWAY_DNS_PORT} accept`,
  `iifname ${LAN} meta mark ${MARK} accept`,
])}
  }

  chain forward {
    type filter hook forward priority 0; policy drop;
${body(['meta nfproto ipv6 drop'])}
  }

  chain output {
    type filter hook output priority 0; policy drop;
${body([
  'meta nfproto ipv6 drop',
  'oifname "lo" accept',
  `oifname ${LAN} accept`,
  'ct state established,related accept',
  `oifname ${WAN} udp sport 68 udp dport 67 accept`,
  ...outToProxy,
])}
  }

  chain prerouting_tproxy {
    type filter hook prerouting priority mangle; policy accept;
${body([`iifname ${LAN} ip daddr { ${GATEWAY_LAN_ADDRESS}, 255.255.255.255 } return`, ...tproxyLines])}
  }
}
`;
}

/** DHCP для eth1 (dnsmasq только как DHCP, port=0 — свой DNS выключен): адрес профилю, маршрут и DNS = шлюз. */
export function buildDhcpConfig(): string {
  return `port=0
interface=${GATEWAY_LAN_IFACE}
bind-interfaces
no-resolv
no-hosts
dhcp-range=${GATEWAY_DHCP_START},${GATEWAY_DHCP_END},${GATEWAY_LAN_NETMASK},${GATEWAY_DHCP_LEASE_SECONDS}
dhcp-lease-max=${GATEWAY_DHCP_MAX_LEASES}
dhcp-leasefile=${GATEWAY_DHCP_LEASE_FILE}
dhcp-option=option:router,${GATEWAY_LAN_ADDRESS}
dhcp-option=option:dns-server,${GATEWAY_LAN_ADDRESS}
`;
}
