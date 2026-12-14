/** Все числа и фиксированные имена проекта — в одном месте. */

export const PROFILE_ID_MAX_LENGTH = 32;
export const PROFILE_ID_GENERATED_LENGTH = 10;
export const PROFILE_NAME_MAX_LENGTH = 100;
export const PROFILE_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export const PORT_MIN = 1;
export const PORT_MAX = 65535;
export const HOST_MAX_LENGTH = 253;
export const CREDENTIAL_MAX_LENGTH = 255;
/** Прокси одной строкой из окна («Новый профиль»). */
export const PROXY_LINE_MAX_LENGTH = 1024;

export const PROFILES_DIR_NAME = 'profiles';
export const VMS_DIR_NAME = 'vms';
/** Корневая папка Workbay на выбранном диске: <буква>:\Workbay\vms. */
export const DRIVE_ROOT_DIR_NAME = 'Workbay';
export const HOME_DIR_NAME = 'workbay';
export const HOME_ENV = 'WORKBAY_HOME';
export const PROXY_URL_ENV = 'WORKBAY_PROXY_URL';
export const PROFILE_FILE_NAME = 'profile.json';

export const VM_NAME_PREFIX = 'workbay-';
export const GATEWAY_VM_NAME_PREFIX = 'workbay-gw-';
export const INTNET_PREFIX = 'workbay-';

export const DEFAULT_VBOXMANAGE_PATH = 'C:\\Program Files\\Oracle\\VirtualBox\\VBoxManage.exe';
/** Windows 10 + обычный BIOS: DMI-отпечатки (ветка pcbios) работают только с BIOS, а unattended-установка Win10 с ним проверена Oracle. */
export const VBOX_OS_TYPE = 'Windows10_64';
export const VBOX_GATEWAY_OS_TYPE = 'Linux26_64';
export const VBOX_REQUIRED_MAJOR_VERSION = 7;
export const VBOX_EXECUTABLE_NAME = 'VBoxManage.exe';
export const VBOX_INSTALL_SUBDIR = 'Oracle\\VirtualBox';

/** Шаблон Windows и снимки: «base» — обобщённый шаблон, «clean» — чистое состояние профиля (сброс = откат на него). */
export const TEMPLATE_DEFAULT_VM_NAME = 'workbay-template';
/** Другое имя шаблона (WORKBAY_TEMPLATE_NAME) — чтобы собрать новый, не трогая рабочий; непохожее на безопасное имя игнорируется. */
export const TEMPLATE_NAME_ENV = 'WORKBAY_TEMPLATE_NAME';
const SAFE_TEMPLATE_NAME = /^workbay-template[A-Za-z0-9._-]{0,40}$/;
export const TEMPLATE_VM_NAME = SAFE_TEMPLATE_NAME.test(process.env[TEMPLATE_NAME_ENV] ?? '') ? process.env[TEMPLATE_NAME_ENV]! : TEMPLATE_DEFAULT_VM_NAME;
export const TEMPLATE_BASE_SNAPSHOT = 'base';
export const PROFILE_CLEAN_SNAPSHOT = 'clean';
export const TEMPLATE_DISK_GB = 80;
export const TEMPLATE_VIDEO_MEMORY_MB = 128;
export const TEMPLATE_DISK_FILE_NAME = 'template.vdi';
export const VBOX_DISK_CONTROLLER_NAME = 'SATA';
export const VBOX_DVD_CONTROLLER_NAME = 'IDE';
export const VBOX_NIC_TYPE = '82545EM';
export const VBOX_MAX_NICS = 8;

/** Шаблон Windows: установка из ISO пользователя (VBoxManage unattended) и обобщение (sysprep). */
export const TEMPLATE_BUILD_USER = 'User';
export const TEMPLATE_BUILD_PASSWORD_LENGTH = 24;
export const TEMPLATE_BUILD_DIR_NAME = 'template-build';
export const TEMPLATE_POSTINSTALL_FILE_NAME = 'postinstall.cmd';
export const TEMPLATE_PASSWORD_FILE_NAME = 'build-password.txt';
export const TEMPLATE_LOG_FILE_NAME = 'template-console.log';
export const TEMPLATE_HOSTNAME = 'workbay-template.local';
export const TEMPLATE_DEFAULT_TIME_ZONE = 'UTC';
export const TEMPLATE_MEMORY_MB = 4096;
export const TEMPLATE_CPUS = 2;
/** На время сборки шаблона ВМ получает больше ресурсов (быстрее установка), потом возвращается к TEMPLATE_CPUS / TEMPLATE_MEMORY_MB. */
export const TEMPLATE_BUILD_MAX_CPUS = 8;
export const TEMPLATE_BUILD_RESERVE_CPUS = 2;
export const TEMPLATE_BUILD_MAX_MEMORY_MB = 8192;
/** Windows пишет это в COM1 перед запуском sysprep (по отметке хост понимает, что обобщение началось). */
export const TEMPLATE_SYSPREP_MARKER = 'WORKBAY-TPL-SYSPREP';
export const TEMPLATE_INSTALL_TIMEOUT_MS = 3 * 60 * 60 * 1000;
export const TEMPLATE_POLL_INTERVAL_MS = 15_000;
export const TEMPLATE_ISO_MIN_BYTES = 1024 * 1024 * 1024;
export const WINDOWS_10_OS_TYPE_PREFIX = 'Windows10';

/** Диск с файлами для профиля: ISO из папки ПК, подключается как DVD (без прав администратора). */
export const SHARED_FILES_ISO_NAME = 'workbay-files.iso';
export const SHARED_FILES_ISO_TEMP_NAME = 'workbay-files-new.iso';
/** Метка диска в Windows профиля (ISO допускает только A–Z, 0–9 и «_»). */
export const SHARED_FILES_ISO_LABEL = 'WORKBAY_FILES';
/** ISO уровня 1 не вмещает файл от 4 ГБ, поэтому общий размер ограничен чуть ниже 4 ГБ. */
export const SHARED_FILES_MAX_BYTES = 4 * 1024 ** 3 - 64 * 1024 ** 2;
export const SHARED_FILES_MAX_ENTRIES = 20_000;
export const SHARED_FILES_PATH_MAX_LENGTH = 1024;
/** Куда подключается привод, если в ВМ нет слота DVD: порт SATA, на который действуют ключи ATAPI (антидетект). */
export const SHARED_FILES_SLOT = { controller: 'SATA', port: 1, device: 0 } as const;
/** Программы и обои шаблона: ISO «приложения» подключается к шаблону на время установки (у шаблона нет сети). */
export const TEMPLATE_APPS_ISO_NAME = 'workbay-apps.iso';
export const TEMPLATE_APPS_ISO_LABEL = 'WBAPPS';
/** Порт SATA для диска с программами не ниже этого: низкие порты VirtualBox займёт сам (диски автоустановки при старте ВМ). */
export const TEMPLATE_APPS_DVD_MIN_PORT = 8;
/** Скрипт на этом ISO: по нему postinstall находит букву диска. */
export const TEMPLATE_APPS_SCRIPT_NAME = 'workbay-setup.ps1';
/** Журнал скрипта программ: отдельный файл, потому что основной журнал держит открытым перенаправление cmd (запись из PowerShell падает). */
export const TEMPLATE_SETUP_LOG_NAME = 'workbay-setup.log';
export const TEMPLATE_APPS_LAYOUT_NAME = 'LayoutModification.xml';
/** Отчёт о состоянии шаблона перед sysprep (из COM1): остаётся в папке данных, без секретов. */
export const TEMPLATE_REPORT_FILE_NAME = 'template-report.log';
export const INSTALLER_CACHE_DIR_NAME = 'installers-cache';
/** Кэш установщиков считается свежим столько дней (адреса «последняя версия» меняются). */
export const INSTALLER_CACHE_MAX_AGE_DAYS = 14;
export const INSTALLER_MAX_BYTES = 400 * 1024 * 1024;
export const INSTALLER_MAX_REDIRECTS = 5;
export const INSTALLER_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
/** Нет ни байта столько времени — попытка считается зависшей (Telegram CDN иногда замирает) и повторяется. */
export const INSTALLER_IDLE_TIMEOUT_MS = 45 * 1000;
export const INSTALLER_DOWNLOAD_ATTEMPTS = 3;
export const INSTALLER_USER_AGENT = 'curl/8.5.0';
/** Обои по умолчанию: файл с одним из этих имён в папке данных. */
export const WALLPAPER_FILE_NAMES = ['wallpaper.jpg', 'wallpaper.png'] as const;
/** Обои «река» в составе программы (папка ui, в exe — среди вложений): по умолчанию, пока человек не положил свой wallpaper.jpg. */
export const DEFAULT_WALLPAPER_ASSET = 'wallpaper-river.jpg';
export const WALLPAPER_MAX_BYTES = 20 * 1024 * 1024;

/** Курсоры по умолчанию: папка cursors в папке данных (файлы .cur/.ani и scheme.txt со строками «Ключ=ИмяФайла»). */
export const CURSORS_DIR_NAME = 'cursors';
export const CURSORS_SCHEME_FILE_NAME = 'scheme.txt';
export const CURSORS_MAX_FILES = 40;
export const CURSORS_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const CURSORS_SCHEME_MAX_BYTES = 4096;

/** Первый запуск профиля: Windows сама ставит имя ПК, пояс, язык и выключается; затем снимок «clean». */
export const FIRST_BOOT_ISO_NAME = 'workbay-firstboot.iso';
export const FIRST_BOOT_ISO_LABEL = 'WBPROFILE';
/** Windows находит файл ответов на съёмном носителе по этому имени (в корне диска). */
export const FIRST_BOOT_ANSWER_FILE_NAME = 'Unattend.xml';
/** Скрипт первого входа лежит на том же ISO рядом с Unattend.xml. */
export const FIRST_BOOT_SCRIPT_NAME = 'workbay-first-boot.ps1';
export const FIRST_BOOT_TIMEOUT_MS = 30 * 60 * 1000;
export const FIRST_BOOT_POLL_INTERVAL_MS = 5_000;
export const FIRST_BOOT_DEFAULT_LOCALE = 'en-US';
export const FIRST_BOOT_DEFAULT_TIME_ZONE = 'UTC';
export const WINDOWS_COMPUTER_NAME_MAX_LENGTH = 15;
export const WINDOWS_USER_NAME_MAX_LENGTH = 20;

/** Ограничения VirtualBox на строки диска ahci. */
export const DISK_SERIAL_MAX_LENGTH = 20;
export const DISK_MODEL_MAX_LENGTH = 40;
export const DISK_FIRMWARE_MAX_LENGTH = 8;

export const MB_PER_GB = 1024;
export const MIN_PROFILE_MEMORY_MB = 4 * MB_PER_GB;
export const MIN_HOST_MEMORY_MB = 8 * MB_PER_GB;
export const MAX_PROFILE_MEMORY_SHARE = 0.25;
export const MEMORY_STEP_MB = 256;
export const MIN_PROFILE_CPUS = 2;
/** Хосту (самому ПК) остаётся не меньше этого при любых настройках профилей. */
export const HOST_RESERVE_MEMORY_MB = 8 * MB_PER_GB;
export const HOST_RESERVE_CPUS = 2;
/** Шаг ползунка памяти профиля. */
export const PROFILE_MEMORY_SLIDER_STEP_MB = MB_PER_GB;
/** Доля «бюджета» памяти (память ПК минус запас), с которой окно предупреждает о нагрузке. */
export const MEMORY_WARN_SHARE = 0.85;
export const HOST_CPUS_PER_PROFILE_CPU = 4;
export const MIN_FREE_DISK_GB = 60;
/** Свободное место для сборки шаблона Windows (установка + диск с программами + скачанные установщики). */
export const TEMPLATE_MIN_FREE_DISK_GB = 40;

export const COMPUTER_NAME_PREFIX = 'DESKTOP-';
export const COMPUTER_NAME_SUFFIX_LENGTH = 7;

/** Шлюз профиля (Alpine + sing-box). Внутренняя сеть профиля — 10.77.0.0/24, шлюз .1. */
export const GATEWAY_WAN_IFACE = 'eth0';
export const GATEWAY_LAN_IFACE = 'eth1';
export const GATEWAY_LAN_ADDRESS = '10.77.0.1';
export const GATEWAY_LAN_NETMASK = '255.255.255.0';
export const GATEWAY_DHCP_START = '10.77.0.10';
export const GATEWAY_DHCP_END = '10.77.0.50';
export const GATEWAY_DHCP_MAX_LEASES = 41;
export const GATEWAY_DHCP_LEASE_SECONDS = 3600;
export const GATEWAY_DHCP_LEASE_FILE = '/var/lib/misc/dnsmasq.leases';
export const GATEWAY_DHCP_CONFIG_PATH = 'etc/workbay-dhcp.conf';
export const GATEWAY_TPROXY_PORT = 12345;
export const GATEWAY_TPROXY_MARK = 1;
export const GATEWAY_ROUTE_TABLE = 100;
export const GATEWAY_DNS_PORT = 53;
/** DNS профиля: этот адрес спрашивается ЧЕРЕЗ прокси (TCP). */
export const GATEWAY_DNS_UPSTREAM = '1.1.1.1';
export const GATEWAY_MEMORY_MB = 256;
/** Общий ISO шлюза (пакеты + sing-box, без секретов) и ISO настроек профиля (наложение Alpine, удаляется после загрузки). */
export const GATEWAY_BASE_ISO_LABEL = 'WBBASE';
export const GATEWAY_SEED_ISO_LABEL = 'WBSEED';
export const GATEWAY_BASE_MOUNT = '/run/workbay-base';
export const GATEWAY_BASE_ISO_NAME = 'workbay-gw-base.iso';
export const GATEWAY_SEED_ISO_NAME = 'workbay-gw-seed.iso';
export const GATEWAY_OVERLAY_NAME = 'workbay-gw.apkovl.tar.gz';
/** Ставятся шлюзом при загрузке с общего ISO. DHCP — dnsmasq (udhcpd из busybox-extras привязан к точной версии busybox). */
/** Что ставит загрузчик Alpine с его ISO (список world наложения). */
export const GATEWAY_BASE_PACKAGE = 'alpine-base';
export const GATEWAY_EXTRA_PACKAGES: readonly string[] = ['nftables', 'dnsmasq'];
/** Шлюз пишет эту строку в COM1 (файл на хосте), когда sing-box запущен. */
export const GATEWAY_READY_MARKER = 'WORKBAY-GW-READY';
/** Шлюз пишет это в COM1 при сбое запуска, дальше идут строки диагностики. */
export const GATEWAY_FAILED_MARKER = 'WORKBAY-GW-FAILED';
export const GATEWAY_LOG_FILE_NAME = 'gateway-console.log';
export const GATEWAY_CACHE_DIR_NAME = 'gateway-cache';
/** Ждём WORKBAY-GW-READY (шлюз готов ~25 с после старта). */
export const GATEWAY_READY_TIMEOUT_MS = 90_000;
export const GATEWAY_POLL_INTERVAL_MS = 1_000;
/** Замок «профиль уже запускается»: файл в папке профиля; старше этого срока (запуск завис или процесс убит) — не считается. */
export const START_LOCK_FILE_NAME = 'start.lock';
export const START_LOCK_STALE_MS = 5 * 60_000;
export const GATEWAY_VM_STATE_CHECK_EVERY_POLLS = 5;
/** Из лога COM1 читаем только хвост и показываем только несколько строк. */
export const GATEWAY_LOG_TAIL_BYTES = 64 * 1024;
export const GATEWAY_DIAGNOSTIC_MAX_LINES = 15;
export const GATEWAY_DIAGNOSTIC_MAX_LINE_LENGTH = 200;
/** IDE: 0:0 — Alpine, 0:1 — общий ISO «база», 1:0 — ISO настроек профиля (только между сборкой и READY). */
export const GATEWAY_IDE_ALPINE_SLOT = { port: 0, device: 0 } as const;
export const GATEWAY_IDE_BASE_SLOT = { port: 0, device: 1 } as const;
export const GATEWAY_IDE_SEED_SLOT = { port: 1, device: 0 } as const;
export const GATEWAY_UART_IO_BASE = '0x3F8';
export const GATEWAY_UART_IRQ = 4;

/** Версии образа шлюза (сверены 13.12.2026). Конфиг sing-box — формат 1.12+ (типизированные DNS-серверы). */
export const ALPINE_VERSION = '3.25.0';
export const ALPINE_BRANCH = 'v3.25';
export const SINGBOX_VERSION = '1.14.9';
/** Зашитые контрольные суммы (сверены с сервером Alpine и с релизом GitHub 13.12.2026): подмена на сервере не пройдёт. При смене версии обновляются вместе с ней. */
export const ALPINE_ISO_SHA256 = '185c413aa9120a3a44caa6a63f8591fd4780f20a551fd3f9a7c96851f3c83360';
export const SINGBOX_ARCHIVE_SHA256 = 'c2fb424dcdea87e0e17df60dfc87d42bed3e729c8b5ef01d3343c26ac3509f71';

/** Готовый Windows: импорт шаблона из .ova (или .zip с одним .ova внутри). */
export const TEMPLATE_IMPORT_DIR_NAME = 'template-import';
export const TEMPLATE_IMPORT_MIN_BYTES = 64 * 1024 * 1024;
/** Название, под которым готовый Windows из мастера попадает в список образов, и сколько файлов рядом с программой предлагаем. */
export const READY_IMAGE_TITLE = 'Windows 10';
export const NEARBY_IMAGES_MAX = 10;

/** Установщик VirtualBox: только официальный сервер Oracle; версия и сумма берутся оттуда, подпись проверяет Windows. */
export const VBOX_DOWNLOAD_HOST = 'download.virtualbox.org';
export const VBOX_LATEST_URL = `https://${VBOX_DOWNLOAD_HOST}/virtualbox/LATEST-STABLE.TXT`;
export const VBOX_INSTALLER_DIR_NAME = 'vbox-installer';
/** Издатель в подписи установщика VirtualBox (сверено с настоящим файлом 7.2.22). */
export const VBOX_PUBLISHER = 'Oracle America, Inc.';
export const VBOX_INSTALLER_ARGS: readonly string[] = ['--silent'];

/** Microsoft Visual C++ Redistributable (x64): без него VirtualBox 7.1+ не ставится. Адрес Microsoft ведёт на её сервер скачивания; подлинность — подпись Microsoft. */
export const VCREDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
export const VCREDIST_FILE_NAME = 'vc_redist.x64.exe';
export const VCREDIST_PUBLISHER = 'Microsoft Corporation';
export const VCREDIST_ARGS: readonly string[] = ['/install', '/quiet', '/norestart'];
/** Образы (шаблоны ВМ): каталог в images.json, имя ВМ `workbay-template` или `workbay-template-<a-z0-9->`, добавление из .ova/.zip. */
export const IMAGES_FILE_NAME = 'images.json';
export const IMAGES_FILE_MAX_BYTES = 1024 * 1024;
export const IMAGES_FORMAT_VERSION = 1;
export const IMAGE_ID_PREFIX = 'workbay-template-';
export const IMAGE_ID_SUFFIX_MAX_LENGTH = 40;
export const IMAGE_ID_GENERATED_SUFFIX_LENGTH = 8;
export const IMAGE_ID_REQUEST_MAX_LENGTH = 64;
export const IMAGE_TITLE_MAX_LENGTH = 60;
export const IMAGE_PATH_MAX_LENGTH = 1024;
export const IMAGE_WINDOWS_OS_TYPE_PREFIX = 'Windows';
export const IMAGE_IMPORT_DIR_NAME = 'image-import';
export const IMAGE_IMPORT_FILE_NAME = 'image.ova';
/** Образ больше этого не принимаем (ни по заявленному размеру в архиве, ни по факту распаковки). */
export const IMAGE_IMPORT_MAX_BYTES = 100 * 1024 ** 3;

/** Образ Windows 10 с сайта Microsoft: папка в папке данных, границы размера, запросы к API и вывод хода. */
export const WINDOWS_ISO_DIR_NAME = 'windows-iso';
export const WINDOWS_ISO_PART_SUFFIX = '.part';
/** Настоящий образ Windows 10 — около 6 ГБ; больше этого и меньше TEMPLATE_ISO_MIN_BYTES не принимаем. */
export const WINDOWS_ISO_MAX_BYTES = 10 * 1024 ** 3;
/** Запас свободного места на диске сверх размера образа. */
export const WINDOWS_ISO_FREE_MARGIN_BYTES = 1024 ** 3;
export const WINDOWS_ISO_API_TIMEOUT_MS = 30_000;
export const WINDOWS_ISO_API_ATTEMPTS = 3;
export const WINDOWS_ISO_API_RETRY_DELAY_MS = 2_000;
export const WINDOWS_ISO_API_MAX_TEXT_BYTES = 1024 * 1024;
/** Сколько раз подряд продолжаем оборвавшееся скачивание само (дальше — человек нажимает кнопку ещё раз). */
export const WINDOWS_ISO_DOWNLOAD_ATTEMPTS = 3;
export const WINDOWS_ISO_PROGRESS_STEP_PERCENT = 5;
