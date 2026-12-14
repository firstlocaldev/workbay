import {
  GATEWAY_BASE_ISO_LABEL, GATEWAY_BASE_MOUNT, GATEWAY_BASE_PACKAGE, GATEWAY_DHCP_CONFIG_PATH, GATEWAY_EXTRA_PACKAGES, GATEWAY_LAN_ADDRESS, GATEWAY_LAN_IFACE,
  GATEWAY_LAN_NETMASK, GATEWAY_READY_MARKER, GATEWAY_ROUTE_TABLE, GATEWAY_TPROXY_MARK, GATEWAY_WAN_IFACE,
} from './constants.ts';
import { buildDhcpConfig, buildNftRules } from './gateway-nft.ts';
import type { GatewayInput } from './gateway-input.ts';
import { buildSingBoxConfig } from './gateway-singbox.ts';

export interface GatewayFile {
  /** Путь внутри образа шлюза, без ведущего «/». */
  path: string;
  mode: number;
  content?: string;
  /** Символическая ссылка (автозапуск служб OpenRC). */
  symlink?: string;
}

/** Бинарник sing-box лежит на общем ISO шлюза (82 МБ — в память шлюза его не копируем). */
export const SINGBOX_BINARY_NAME = 'sing-box';

const INTERFACES = `auto lo
iface lo inet loopback

auto ${GATEWAY_WAN_IFACE}
iface ${GATEWAY_WAN_IFACE} inet dhcp

auto ${GATEWAY_LAN_IFACE}
iface ${GATEWAY_LAN_IFACE} inet static
    address ${GATEWAY_LAN_ADDRESS}
    netmask ${GATEWAY_LAN_NETMASK}
`;

const SYSCTL = `net.ipv6.conf.all.disable_ipv6 = 1
net.ipv6.conf.default.disable_ipv6 = 1
net.ipv4.ip_forward = 0
`;

const TPROXY_ROUTING = `#!/bin/sh
ip rule add fwmark ${GATEWAY_TPROXY_MARK} lookup ${GATEWAY_ROUTE_TABLE}
ip route add local 0.0.0.0/0 dev lo table ${GATEWAY_ROUTE_TABLE}
`;

/**
 * Фаервол раньше сети: монтирует общий ISO шлюза, ставит с него пакеты (apk проверяет подпись Alpine)
 * и загружает правила. Не вышло — sing-box и DHCP не стартуют: профиль остаётся без сети.
 */
const FIREWALL_INIT = `#!/sbin/openrc-run
description="Workbay gateway firewall"

depend() {
  need localmount modules
  before networking
}

# Шаг с выводом ошибки в COM1 (лог на хосте): иначе причину сбоя не узнать.
run_step() {
  local name="$1"; shift
  local out
  out=$("$@" 2>&1) && return 0
  echo "workbay-firewall $name: $out" > /dev/ttyS0
  return 1
}

start() {
  ebegin "Loading gateway firewall"
  mkdir -p ${GATEWAY_BASE_MOUNT}
  mountpoint -q ${GATEWAY_BASE_MOUNT} || run_step mount mount -t iso9660 -o ro "$(findfs LABEL=${GATEWAY_BASE_ISO_LABEL})" ${GATEWAY_BASE_MOUNT} || return 1
  run_step apk apk add --quiet --no-network --repositories-file /dev/null --repository ${GATEWAY_BASE_MOUNT}/apks ${GATEWAY_EXTRA_PACKAGES.join(' ')} || return 1
  run_step nft nft -f /etc/nftables.nft
  eend $?
}
`;

const SINGBOX_INIT = `#!/sbin/openrc-run
description="sing-box gateway"
supervisor=supervise-daemon
command=${GATEWAY_BASE_MOUNT}/${SINGBOX_BINARY_NAME}
command_args="run -c /etc/sing-box/config.json"
respawn_delay=2
respawn_max=0

depend() {
  need net workbay-firewall
}
`;

const DHCP_INIT = `#!/sbin/openrc-run
description="DHCP for the profile network"
supervisor=supervise-daemon
command=/usr/sbin/dnsmasq
command_args="--keep-in-foreground --conf-file=/${GATEWAY_DHCP_CONFIG_PATH}"

depend() {
  need net workbay-firewall
}

start_pre() {
  checkpath -d -m 0755 /var/lib/misc
}
`;

/** Сигнал хосту: sing-box работает (COM1 шлюза пишется VirtualBox в файл). При сбое — короткая диагностика без секретов. */
const READY_SIGNAL = `#!/bin/sh
for i in $(seq 1 30); do
  if rc-service sing-box status >/dev/null 2>&1; then echo ${GATEWAY_READY_MARKER} > /dev/ttyS0; exit 0; fi
  sleep 1
done
{
  echo WORKBAY-GW-FAILED
  rc-status -a 2>&1 | grep -E 'workbay|sing-box|networking'
  grep -E 'workbay|sing-box' /var/log/messages 2>/dev/null | tail -n 10
} > /dev/ttyS0 2>&1
`;

const APK_WORLD = `${GATEWAY_BASE_PACKAGE}\n`;

/** С наложением Alpine не включает службы по умолчанию сам — перечисляем все (как у diskless-установки). */
const RUNLEVEL_LINKS: readonly [string, string][] = [
  ['sysinit', 'devfs'],
  ['sysinit', 'dmesg'],
  ['sysinit', 'mdev'],
  ['sysinit', 'hwdrivers'],
  ['sysinit', 'modloop'],
  ['boot', 'modules'],
  ['boot', 'hostname'],
  ['boot', 'bootmisc'],
  ['boot', 'syslog'],
  ['boot', 'sysctl'],
  ['boot', 'networking'],
  ['boot', 'workbay-firewall'],
  ['shutdown', 'mount-ro'],
  ['shutdown', 'killprocs'],
  ['default', 'local'],
  ['default', 'sing-box'],
  ['default', 'workbay-dhcp'],
];

/**
 * Все файлы наложения (apkovl) шлюза. Бинарник sing-box и пакеты — на общем ISO шлюза.
 * Пароль прокси попадает только в etc/sing-box/config.json (режим 0600).
 * Функция ничего не пишет на диск и не логирует: запись — забота сборщика образа.
 */
export function buildGatewayFiles(input: GatewayInput): GatewayFile[] {
  const singBoxConfig = `${JSON.stringify(buildSingBoxConfig(input), null, 2)}\n`;
  const files: GatewayFile[] = [
    { path: 'etc/sing-box/config.json', mode: 0o600, content: singBoxConfig },
    { path: 'etc/nftables.nft', mode: 0o600, content: buildNftRules(input) },
    { path: GATEWAY_DHCP_CONFIG_PATH, mode: 0o644, content: buildDhcpConfig() },
    { path: 'etc/network/interfaces', mode: 0o644, content: INTERFACES },
    { path: 'etc/sysctl.d/90-workbay.conf', mode: 0o644, content: SYSCTL },
    { path: 'etc/local.d/workbay-tproxy.start', mode: 0o755, content: TPROXY_ROUTING },
    { path: 'etc/local.d/zz-workbay-ready.start', mode: 0o755, content: READY_SIGNAL },
    { path: 'etc/apk/world', mode: 0o644, content: APK_WORLD },
    { path: 'etc/hostname', mode: 0o644, content: 'localhost\n' },
    { path: 'etc/init.d/workbay-firewall', mode: 0o755, content: FIREWALL_INIT },
    { path: 'etc/init.d/sing-box', mode: 0o755, content: SINGBOX_INIT },
    { path: 'etc/init.d/workbay-dhcp', mode: 0o755, content: DHCP_INIT },
  ];
  for (const [level, service] of RUNLEVEL_LINKS) {
    files.push({ path: `etc/runlevels/${level}/${service}`, mode: 0o777, symlink: `/etc/init.d/${service}` });
  }
  return files;
}
