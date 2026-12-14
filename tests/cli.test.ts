import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileCli, parseCommand, type CliDeps } from '../src/cli.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { fakeImageDeps, LEGACY_IMAGE } from './helpers/fake-images.ts';
import { ProfileError } from '../src/errors.ts';
import type { ProxyProbeResult } from '../src/proxy-probe.ts';
import type { ProxyChoice } from '../src/proxy-prompt.ts';
import type { VmInfo, StartResult } from '../src/vbox.ts';

const PASSWORD = 'S3cret-Pa$$';
const PROXY = `socks5://user:${PASSWORD}@proxy.example.com:1080`;
const GOOD_HOST = { memoryMb: 65536, freeDiskGb: 300, cpus: 12 };
const GOOD_PROBE: ProxyProbeResult = { ok: true, ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' };

const protector: SecretProtector = {
  protect: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: async (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-cli-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Setup {
  deps: CliDeps;
  store: ProfileStore;
  out: string[];
  vboxCalls: string[];
  gatewayCalls: string[];
  shortcutCalls: string[];
  confirmations: string[];
  cli: ProfileCli;
  factoryCalls: { count: number };
  prompts: { count: number };
  folders: string[];
}

interface SetupOptions {
  running?: string[];
  template?: boolean;
  probe?: ProxyProbeResult;
  answer?: boolean;
  startResult?: StartResult;
  failOn?: string;
  host?: typeof GOOD_HOST;
  defaultProxyUrl?: string;
  isolated?: boolean;
  promptChoice?: ProxyChoice;
  promptError?: boolean;
}

async function setup(options: SetupOptions = {}): Promise<Setup> {
  const store = new ProfileStore(await mkdtemp(path.join(root, 's-')), protector);
  const out: string[] = [];
  const vboxCalls: string[] = [];
  const gatewayCalls: string[] = [];
  const shortcutCalls: string[] = [];
  const confirmations: string[] = [];
  const prompts = { count: 0 };
  const folders: string[] = [];
  const fail = (name: string) => {
    if (options.failOn === name) throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
  };
  const record = (name: string, ...rest: string[]) => {
    vboxCalls.push([name, ...rest].join(' '));
    fail(name);
  };
  const deps: CliDeps = {
    store,
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.1.4', warnings: ['Включён Hyper-V: будет медленнее.'] },
      listVmNames: async () => (options.template === false ? [] : ['workbay-template']),
      listRunningVmNames: async () => options.running ?? [],
      getVmInfo: async (name: string): Promise<VmInfo> => {
        const running = (options.running ?? []).includes(name);
        return { name, state: running ? 'running' : 'stopped', rawState: running ? 'running' : 'poweroff', settings: new Map() };
      },
      start: async (name: string, mode: string) => {
        record('start', name, mode);
        return options.startResult ?? 'started';
      },
      stop: async (name: string, mode: string) => record('stop', name, mode),
      createProfileVm: async (o: { id: string }, _template: string, folder: string) => {
        folders.push(folder);
        record('createProfileVm', o.id);
      },
      takeCleanSnapshot: async () => undefined,
      resetProfile: async (id: string) => record('resetProfile', id),
      deleteProfileVms: async (id: string) => record('deleteProfileVms', id),
      applyProfileWindow: async () => undefined,
      setProfileResources: async () => undefined,
      verifyProfileIsolation: async (id: string) => {
        record('verifyProfileIsolation', id);
        if (options.isolated === false) throw new ProfileError('not-isolated', 'Сеть профиля настроена небезопасно.');
      },
    },
    shortcuts: {
      create: async (p: { id: string; name: string }) => {
        shortcutCalls.push(`create ${p.id}`);
        return `C:\\Desktop\\${p.name}.lnk`;
      },
      remove: async (p: { id: string }) => {
        shortcutCalls.push(`remove ${p.id}`);
        return true;
      },
    },
    probeProxy: async () => options.probe ?? GOOD_PROBE,
    gateway: {
      ensureImages: async () => {
        gatewayCalls.push('ensureImages');
        fail('ensureImages');
        return { alpineIso: 'D:\\workbay\\cache\\alpine.iso', baseIso: 'D:\\workbay\\cache\\base.iso' };
      },
      create: async (p: { id: string }) => record('createGatewayVm', p.id),
      start: async (p: { id: string }) => record('gatewayStart', p.id),
      purgeSeeds: async () => {
        gatewayCalls.push('purgeSeeds');
      },
    },
    firstBoot: { run: async (p: { id: string }) => record('firstBoot', p.id) },
    sharedFiles: { send: async () => 'ok', remove: async () => 'ok' },
    ...fakeImageDeps(options.template === false ? [] : undefined),
    template: { build: async (iso: string) => record('template', iso) },
    templateImport: { import: async () => undefined },
    detectHost: async () => options.host ?? GOOD_HOST,
    vmsFolder: 'D:\\workbay\\vms',
    listDrives: async () => [{ letter: 'C', freeGb: 48 }, { letter: 'D', freeGb: 291 }],
    ensureFolder: async () => undefined,
    confirm: async (q: string) => {
      confirmations.push(q);
      return options.answer ?? true;
    },
    defaultProxyUrl: options.defaultProxyUrl,
    promptProxy: async () => {
      prompts.count++;
      if (options.promptError) throw new ProfileError('proxy-input', 'Слишком много неверных ответов. Запустите команду заново.');
      return options.promptChoice ?? { proxyUrl: PROXY, proxyUdp: false };
    },
  };
  const factoryCalls = { count: 0 };
  const cli = new ProfileCli(async () => {
    factoryCalls.count++;
    return deps;
  }, (line) => out.push(line));
  return { folders, deps, store, out, vboxCalls, gatewayCalls, shortcutCalls, confirmations, cli, factoryCalls, prompts };
}

const text = (s: Setup) => s.out.join('\n');

// ---- разбор аргументов ----

test('разбор: команды и флаги', () => {
  assert.deepEqual(parseCommand(['list']), { kind: 'list' });
  assert.deepEqual(parseCommand(['create', 'Рабочий профиль']), { kind: 'create', name: 'Рабочий профиль' });
  assert.deepEqual(parseCommand(['start', 'abc']), { kind: 'start', target: 'abc' });
  assert.deepEqual(parseCommand(['stop', 'abc', '--force']), { kind: 'stop', target: 'abc', force: true });
  assert.deepEqual(parseCommand(['stop', 'abc']), { kind: 'stop', target: 'abc', force: false });
  assert.deepEqual(parseCommand(['reset', 'abc', '-y']), { kind: 'reset', target: 'abc', yes: true });
  assert.deepEqual(parseCommand(['delete', 'abc', '--yes']), { kind: 'delete', target: 'abc', yes: true });
  assert.deepEqual(parseCommand([]), { kind: 'help' });
  assert.deepEqual(parseCommand(['--help']), { kind: 'help' });
  assert.deepEqual(parseCommand(['help']), { kind: 'help' });
});

test('разбор: неизвестное, лишнее и недостающее — ошибка использования с подсказкой', () => {
  for (const argv of [['bogus'], ['create'], ['start'], ['start', 'a', 'b'], ['list', 'x'], ['start', 'a', '--force'], ['delete', 'a', '--nope'], ['stop', '--force'], ['create', 'A', PROXY]]) {
    assert.throws(() => parseCommand(argv), (e: unknown) => e instanceof ProfileError && e.code === 'usage', argv.join(' '));
  }
});

test('справка не требует VirtualBox: окружение даже не собирается', async () => {
  const s = await setup();
  assert.equal(await s.cli.run([]), 0);
  assert.equal(s.factoryCalls.count, 0);
  assert.match(text(s), /create/);
});

test('ошибка использования — код 2 и подсказка', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['start']), 2);
  assert.equal(s.factoryCalls.count, 0);
});

// ---- create ----

test('create: профиль, ВМ, шлюз и ярлык создаются по порядку; пароль нигде не печатается', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['create', 'Рабочий']), 0);
  assert.equal(s.prompts.count, 1);
  const [profile] = await s.store.list();
  assert.ok(profile);
  assert.deepEqual(s.vboxCalls, [`createProfileVm ${profile.id}`, `createGatewayVm ${profile.id}`, `firstBoot ${profile.id}`]);
  assert.deepEqual(s.shortcutCalls, [`create ${profile.id}`]);
  assert.ok(!text(s).includes(PASSWORD));
  assert.ok(text(s).includes('Рабочий'));
  assert.match(text(s), /Прокси работает: Германия, IP 203\.0\.113\.7/);
});

test('create: прокси из переменной окружения — вопросов нет', async () => {
  const s = await setup({ defaultProxyUrl: PROXY });
  assert.equal(await s.cli.run(['create', 'A']), 0);
  assert.equal((await s.store.list()).length, 1);
  assert.equal(s.prompts.count, 0);
});

test('create: прокси в командной строке не принимается, пароль не эхом в ответ', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['create', 'A', PROXY]), 2);
  assert.ok(!text(s).includes(PASSWORD));
  assert.match(text(s), /WORKBAY_PROXY_URL/);
  assert.equal(s.prompts.count, 0);
  assert.equal((await s.store.list()).length, 0);
});

test('create: ответ UDP сохраняется в профиле (только SOCKS5)', async () => {
  const s = await setup({ promptChoice: { proxyUrl: PROXY, proxyUdp: true } });
  assert.equal(await s.cli.run(['create', 'A']), 0);
  assert.equal((await s.store.list())[0]?.proxyUdp, true);
  const http = await setup({ promptChoice: { proxyUrl: 'http://h.example.com:8080', proxyUdp: true } });
  assert.equal(await http.cli.run(['create', 'A']), 0);
  assert.equal((await http.store.list())[0]?.proxyUdp, undefined);
});

test('create: диалог прокси не удался — понятная ошибка, ничего не создано', async () => {
  const s = await setup({ promptError: true });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.match(text(s), /неверных ответов/);
  assert.equal((await s.store.list()).length, 0);
  assert.equal(s.vboxCalls.length, 0);
});

test('create: плохой прокси (порт 70000) — отказ до создания', async () => {
  const s = await setup({ promptChoice: { proxyUrl: 'socks5://h.example.com:70000', proxyUdp: false } });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.equal((await s.store.list()).length, 0);
  assert.equal(s.vboxCalls.length, 0);
});

test('create: нет шаблона Windows — понятная ошибка, ничего не создано', async () => {
  const s = await setup({ template: false });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.match(text(s), /шаблон/i);
  assert.equal((await s.store.list()).length, 0);
});

test('create: мало места — отказ, ничего не создано', async () => {
  const s = await setup({ host: { ...GOOD_HOST, freeDiskGb: 5 } });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.match(text(s), /места/);
  assert.equal((await s.store.list()).length, 0);
});

test('create: сбой на шлюзе — откат: профиль, ВМ и ярлык убираются', async () => {
  const s = await setup({ failOn: 'createGatewayVm' });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.equal((await s.store.list()).length, 0);
  assert.ok(s.vboxCalls.some((c) => c.startsWith('deleteProfileVms')));
  assert.ok(!text(s).includes(PASSWORD));
});

test('create: прокси не отвечает — человек предупреждён и решает, создавать ли', async () => {
  const s = await setup({ probe: { ok: false, reason: 'прокси не отвечает' } });
  assert.equal(await s.cli.run(['create', 'A']), 0);
  assert.equal((await s.store.list()).length, 1);
  assert.match(text(s), /прокси не отвечает/);
  assert.equal(s.confirmations.length, 1);

  const no = await setup({ probe: { ok: false, reason: 'прокси не отвечает' }, answer: false });
  assert.equal(await no.cli.run(['create', 'A']), 0);
  assert.equal((await no.store.list()).length, 0);
  assert.equal(no.vboxCalls.length, 0);
  assert.match(text(no), /Отменено/);
  assert.ok(!text(no).includes(PASSWORD));
});

// ---- start ----

async function withProfile(options: SetupOptions = {}) {
  const s = await setup(options);
  const profile = await s.store.create({ name: 'Рабочий', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  return { s, profile };
}

test('start: проверка сети → шлюз без окна → проверка прокси → профиль в окне', async () => {
  const { s, profile } = await withProfile();
  assert.equal(await s.cli.run(['start', profile.id]), 0);
  assert.deepEqual(s.vboxCalls, [
    `verifyProfileIsolation ${profile.id}`,
    `gatewayStart ${profile.id}`,
    `start workbay-${profile.id} gui`,
  ]);
  assert.match(text(s), /медленнее/, 'предупреждение про Hyper-V показано');
  assert.ok(!text(s).includes('Германия'), 'прокси на старте не проверяется');
});

test('start: профиль находится и по имени', async () => {
  const { s, profile } = await withProfile();
  assert.equal(await s.cli.run(['start', 'Рабочий']), 0);
  assert.ok(s.vboxCalls.includes(`start workbay-${profile.id} gui`));
});

test('start: прокси на старте НЕ проверяется (лишний запрос через прокси — лишний след), профиль открывается', async () => {
  let probes = 0;
  const { s, profile } = await withProfile({ probe: { ok: false, reason: 'прокси не отвечает' } });
  s.deps.probeProxy = async () => {
    probes++;
    return { ok: false, reason: 'прокси не отвечает' };
  };
  assert.equal(await s.cli.run(['start', profile.id]), 0);
  assert.equal(probes, 0);
  assert.ok(s.vboxCalls.includes(`start workbay-${profile.id} gui`));
});

test('check: явная проверка прокси профиля — единственный запрос через прокси вне create', async () => {
  const ok = await withProfile();
  assert.equal(await ok.s.cli.run(['check', ok.profile.id]), 0);
  assert.match(text(ok.s), /Прокси работает: Германия/);
  const bad = await withProfile({ probe: { ok: false, reason: 'прокси не отвечает' } });
  assert.equal(await bad.s.cli.run(['check', 'Рабочий']), 0);
  assert.match(text(bad.s), /прокси не отвечает/);
  assert.equal(parseCommand(['check', 'a']).kind, 'check');
});

test('start: сеть профиля небезопасна — ничего не запускается', async () => {
  const { s } = await withProfile({ isolated: false });
  assert.equal(await s.cli.run(['start', 'Рабочий']), 1);
  assert.ok(!s.vboxCalls.some((c) => c.startsWith('start ')));
});

test('start: уже запущенный профиль не стартует второй раз', async () => {
  const { s, profile } = await withProfile({ startResult: 'already-running' });
  assert.equal(await s.cli.run(['start', profile.id]), 0);
  assert.match(text(s), /уже запущен/);
});

test('start: неизвестный профиль и неоднозначное имя', async () => {
  const { s } = await withProfile();
  assert.equal(await s.cli.run(['start', 'нет-такого']), 1);
  assert.match(text(s), /не найден/);
  await s.store.create({ name: 'Рабочий', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  s.out.length = 0;
  assert.equal(await s.cli.run(['start', 'Рабочий']), 1);
  assert.match(text(s), /несколько/);
  assert.ok(!s.vboxCalls.some((c) => c.startsWith('start ')));
});

test('start: «..\\..\\x» вместо профиля — просто «не найден», ВМ не трогаются', async () => {
  const { s } = await withProfile();
  assert.equal(await s.cli.run(['start', '..\\..\\x']), 1);
  assert.equal(s.vboxCalls.length, 0);
});

// ---- stop / reset / delete / list ----

test('stop: работающий профиль сохраняется (savestate), шлюз выключается', async () => {
  const s = await setup();
  const p = await s.store.create({ name: 'B', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  const running = [`workbay-${p.id}`, `workbay-gw-${p.id}`];
  const patched = await patchRunning(s, running);
  assert.equal(await patched.run(['stop', p.id]), 0);
  assert.deepEqual(s.vboxCalls, [`stop workbay-${p.id} save`, `stop workbay-gw-${p.id} poweroff`]);
});

test('stop --force: профиль выключается сразу', async () => {
  const s = await setup();
  const p = await s.store.create({ name: 'B', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  const patched = await patchRunning(s, [`workbay-${p.id}`, `workbay-gw-${p.id}`]);
  assert.equal(await patched.run(['stop', p.id, '--force']), 0);
  assert.equal(s.vboxCalls[0], `stop workbay-${p.id} poweroff`);
});

test('stop: профиль не запущен — сообщение, ничего не выключается', async () => {
  const { s, profile } = await withProfile();
  assert.equal(await s.cli.run(['stop', profile.id]), 0);
  assert.equal(s.vboxCalls.length, 0);
  assert.match(text(s), /не запущен/);
});

/** Тот же набор подставных объектов, но с другим списком работающих ВМ. */
async function patchRunning(s: Setup, running: string[]): Promise<ProfileCli> {
  const deps: CliDeps = {
    ...s.deps,
    vbox: {
      ...s.deps.vbox,
      listRunningVmNames: async () => running,
      getVmInfo: async (name: string): Promise<VmInfo> => {
        const isRunning = running.includes(name);
        return { name, state: isRunning ? 'running' : 'stopped', rawState: isRunning ? 'running' : 'poweroff', settings: new Map() };
      },
    },
  };
  return new ProfileCli(async () => deps, (line) => s.out.push(line));
}

test('reset: без согласия ничего не происходит; с согласием — откат', async () => {
  const { s, profile } = await withProfile({ answer: false });
  assert.equal(await s.cli.run(['reset', profile.id]), 0);
  assert.equal(s.vboxCalls.length, 0);
  assert.equal(s.confirmations.length, 1);

  const yes = await withProfile({ answer: true });
  assert.equal(await yes.s.cli.run(['reset', yes.profile.id]), 0);
  assert.deepEqual(yes.s.vboxCalls, [`resetProfile ${yes.profile.id}`]);
});

test('reset --yes: вопрос не задаётся', async () => {
  const { s, profile } = await withProfile({ answer: false });
  assert.equal(await s.cli.run(['reset', profile.id, '--yes']), 0);
  assert.equal(s.confirmations.length, 0);
  assert.deepEqual(s.vboxCalls, [`resetProfile ${profile.id}`]);
});

test('delete: «нет» — всё на месте; «да» — ВМ, ярлык и файлы удалены', async () => {
  const no = await withProfile({ answer: false });
  assert.equal(await no.s.cli.run(['delete', no.profile.id]), 0);
  assert.equal((await no.s.store.list()).length, 1);
  assert.equal(no.s.vboxCalls.length, 0);

  const yes = await withProfile({ answer: true });
  assert.equal(await yes.s.cli.run(['delete', yes.profile.id]), 0);
  assert.deepEqual(yes.s.vboxCalls, [`deleteProfileVms ${yes.profile.id}`]);
  assert.deepEqual(yes.s.shortcutCalls, [`remove ${yes.profile.id}`]);
  assert.equal((await yes.s.store.list()).length, 0);
  assert.match(yes.s.confirmations[0]!, /Рабочий/);
});

test('delete: сбой VirtualBox — файлы профиля не удаляются, можно повторить', async () => {
  const { s, profile } = await withProfile({ failOn: 'deleteProfileVms' });
  assert.equal(await s.cli.run(['delete', profile.id, '--yes']), 1);
  assert.equal((await s.store.list()).length, 1);
  assert.deepEqual(s.shortcutCalls, []);
});

test('list: выключен / работает; прокси при этом не опрашивается', async () => {
  let probes = 0;
  const s = await setup();
  s.deps.probeProxy = async () => {
    probes++;
    return GOOD_PROBE;
  };
  const off = await s.store.create({ name: 'Выкл', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  const on = await s.store.create({ name: 'Вкл', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  const patched = await patchRunning(s, [`workbay-${on.id}`]);
  assert.equal(await patched.run(['list']), 0);
  assert.ok(s.out.some((l) => l.includes(off.id) && l.includes('выключен')));
  assert.ok(s.out.some((l) => l.includes(on.id) && l.includes('работает')));
  assert.equal(probes, 0);
});

test('list: профилей нет — дружелюбное сообщение', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['list']), 0);
  assert.match(text(s), /нет профилей|пока нет/i);
});

test('непредвиденная ошибка: общий текст, подробности и пароль не печатаются', async () => {
  const { s, profile } = await withProfile();
  s.deps.vbox.listVmNames = async () => {
    throw new Error(`boom ${PASSWORD}`);
  };
  s.deps.vbox.verifyProfileIsolation = async () => {
    throw new Error(`boom ${PASSWORD}`);
  };
  assert.equal(await s.cli.run(['start', profile.id]), 1);
  assert.ok(!text(s).includes(PASSWORD));
  assert.ok(!text(s).includes('boom'));
});

// ---- шлюз и шаблон ----

test('разбор: template с путём к ISO; без пути, лишнее и опция вместо пути — ошибка использования', () => {
  assert.deepEqual(parseCommand(['template', 'D:\\iso\\win10.iso']), { kind: 'template', iso: 'D:\\iso\\win10.iso' });
  for (const argv of [['template'], ['template', 'a.iso', 'b.iso'], ['template', '--evil.iso'], ['template', 'a.iso', '--yes']]) {
    assert.throws(() => parseCommand(argv), (e: unknown) => e instanceof ProfileError && e.code === 'usage', argv.join(' '));
  }
});

test('template: путь передаётся сборщику шаблона, предупреждения Hyper-V показаны', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['template', 'D:\\iso\\win10.iso']), 0);
  assert.deepEqual(s.vboxCalls, ['template D:\\iso\\win10.iso']);
  assert.match(text(s), /медленнее/);
});

test('create: образы шлюза готовятся ДО вопросов; нет сети — ничего не создано, прокси не спрашивали', async () => {
  const s = await setup({ failOn: 'ensureImages' });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.equal(s.prompts.count, 0);
  assert.equal((await s.store.list()).length, 0);
  assert.equal(s.vboxCalls.length, 0);
});

test('create: страна и пояс прокси сохраняются в профиле (для первого запуска Windows)', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['create', 'A']), 0);
  const [profile] = await s.store.list();
  assert.equal(profile?.country, 'DE');
  assert.equal(profile?.timezone, 'Europe/Berlin');
  const offline = await setup({ probe: { ok: false, reason: 'прокси не отвечает' } });
  assert.equal(await offline.cli.run(['create', 'A']), 0);
  assert.equal((await offline.store.list())[0]?.country, undefined);
});

test('create: сбой первого запуска Windows — откат, профиль не остаётся', async () => {
  const s = await setup({ failOn: 'firstBoot' });
  assert.equal(await s.cli.run(['create', 'A']), 1);
  assert.equal((await s.store.list()).length, 0);
  assert.ok(s.vboxCalls.some((c) => c.startsWith('deleteProfileVms')));
  assert.deepEqual(s.shortcutCalls.filter((c) => c.startsWith('create')), []);
});

test('start: шлюз не стал готов — профиль НЕ запускается', async () => {
  const { s } = await withProfile({ failOn: 'gatewayStart' });
  assert.equal(await s.cli.run(['start', 'Рабочий']), 1);
  assert.ok(!s.vboxCalls.some((c) => c.startsWith('start ')));
});

test('reset: работающий шлюз выключается вместе со сбросом', async () => {
  const s = await setup();
  const p = await s.store.create({ name: 'B', proxyUrl: PROXY, memoryMb: 4096, cpus: 2 });
  const patched = await patchRunning(s, [`workbay-gw-${p.id}`]);
  assert.equal(await patched.run(['reset', p.id, '--yes']), 0);
  assert.deepEqual(s.vboxCalls, [`resetProfile ${p.id}`, `stop workbay-gw-${p.id} poweroff`]);
});

// ---- выбор диска ----

test('разбор: create --drive=D; флаг без «=», повтор и пустое значение — ошибка использования', () => {
  assert.deepEqual(parseCommand(['create', 'A', '--drive=D']), { kind: 'create', name: 'A', drive: 'D' });
  assert.deepEqual(parseCommand(['create', '--drive=d', 'A']), { kind: 'create', name: 'A', drive: 'd' });
  for (const argv of [['create', 'A', '--drive'], ['create', 'A', '--drive', 'D'], ['create', 'A', '--drive='], ['create', 'A', '--drive=D', '--drive=E'], ['list', '--drive=D'], ['start', 'a', '--drive=D']]) {
    assert.throws(() => parseCommand(argv), (e: unknown) => e instanceof ProfileError && e.code === 'usage', argv.join(' '));
  }
});

test('create --drive=D: место проверяется на D (диск данных почти полон), ВМ на D', async () => {
  const s = await setup({ host: { ...GOOD_HOST, freeDiskGb: 48 } });
  assert.equal(await s.cli.run(['create', 'A', '--drive=D']), 0);
  assert.deepEqual(s.folders, ['D:\\Workbay\\vms']);
  assert.equal((await s.store.list())[0]!.vmsFolder, 'D:\\Workbay\\vms');
});

test('create --drive=C: мало места на C — понятный отказ, ничего не создано', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['create', 'A', '--drive=C']), 1);
  assert.match(text(s), /C:/);
  assert.deepEqual(await s.store.list(), []);
  assert.equal(s.prompts.count, 0);
});

test('create --drive: подмена буквы или пути и несуществующий диск — отказ до вопросов о прокси', async () => {
  for (const drive of ['D:\\x', 'D:', '..', 'Z', 'DD', '\\\\srv\\share']) {
    const s = await setup();
    assert.equal(await s.cli.run(['create', 'A', `--drive=${drive}`]), 1, drive);
    assert.deepEqual(await s.store.list(), [], drive);
    assert.deepEqual(s.folders, [], drive);
    assert.equal(s.prompts.count, 0, drive);
  }
});

test('create без --drive: как раньше (папка данных, путь не сохраняется)', async () => {
  const s = await setup();
  assert.equal(await s.cli.run(['create', 'A']), 0);
  assert.deepEqual(s.folders, ['D:\\workbay\\vms']);
  assert.equal((await s.store.list())[0]!.vmsFolder, undefined);
});
