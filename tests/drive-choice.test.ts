import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MIN_FREE_DISK_GB } from '../src/constants.ts';
import { defaultDriveLetter, describeDrives, isValidVmsFolder, parseDriveLetter, parseDrives, vmsFolderForDrive, type DriveInfo } from '../src/drives.ts';
import { ProfileError } from '../src/errors.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { VBoxGatewayService } from '../src/gateway-service.ts';
import { profilePaths } from '../src/paths.ts';
import { ProfileService, type ServiceDeps } from '../src/profile-service.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { fakeImageDeps, LEGACY_IMAGE } from './helpers/fake-images.ts';
import { parseProxy } from '../src/proxy.ts';
import { createSeededRng } from '../src/rng.ts';

const GB = 1024 ** 3;
const PROBE = { ok: true as const, ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' };
const GOOD_HOST = { memoryMb: 65536, freeDiskGb: 300, cpus: 12 };
const DRIVES: DriveInfo[] = [
  { letter: 'C', freeGb: 48 },
  { letter: 'D', freeGb: 291.6 },
  { letter: 'E', freeGb: 120 },
];
const BAD_LETTERS: unknown[] = ['D:', 'D:\\', 'D:\\x', '..\\x', '\\\\srv\\share', 'DD', '1', 'я', '', ' D', 'D ', 'D\n', '/', null, 4, ['D'], { toString: () => 'D' }];

const protector: SecretProtector = {
  protect: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: async (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-drive-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const isError = (code: string) => (e: unknown) => e instanceof ProfileError && e.code === code;

// ---- буква и путь ----

test('буква диска: одна латинская, регистр не важен', () => {
  assert.equal(parseDriveLetter('d'), 'D');
  assert.equal(parseDriveLetter('Z'), 'Z');
});

test('буква диска: пути, лишнее и не-строки — отказ bad-drive', () => {
  for (const raw of [...BAD_LETTERS, undefined]) {
    assert.throws(() => parseDriveLetter(raw), isError('bad-drive'), String(raw));
  }
});

test('папка ВМ строится только из буквы и зашитых имён', () => {
  assert.equal(vmsFolderForDrive('d'), 'D:\\Workbay\\vms');
  assert.throws(() => vmsFolderForDrive('D:\\x'), isError('bad-drive'));
});

test('сохранённая папка: принимается только точный вид <буква>:\\Workbay\\vms', () => {
  assert.equal(isValidVmsFolder('D:\\Workbay\\vms'), true);
  for (const value of ['d:\\Workbay\\vms', 'D:\\Workbay\\vms\\', 'D:\\Workbay\\vms\\..\\x', 'D:\\Other\\vms', '\\\\srv\\share\\Workbay\\vms', 'D:/Workbay/vms', 'D:\\Workbay\\vms "x"', '', 5, null, undefined]) {
    assert.equal(isValidVmsFolder(value), false, String(value));
  }
});

test('разбор вывода PowerShell: строки «D: байты», мусор пропускается', () => {
  const out = `C: ${48 * GB}\r\nD: ${300 * GB}\r\nмусор\r\nCD: 5\r\nE: -1\r\n\r\nf: 10\r\n`;
  assert.deepEqual(parseDrives(out).map((d) => [d.letter, Math.round(d.freeGb)]), [['C', 48], ['D', 300]]);
});

test('список для показа: меньше минимума — недоступен с пояснением; по умолчанию — больше всего места', () => {
  const options = describeDrives(DRIVES);
  assert.deepEqual(options.map((o) => [o.letter, o.freeGb, o.usable]), [['C', 48, false], ['D', 291, true], ['E', 120, true]]);
  assert.match(options[0]!.reason ?? '', new RegExp(String(MIN_FREE_DISK_GB)));
  assert.equal(options[1]!.reason, undefined);
  assert.equal(defaultDriveLetter(options), 'D');
  assert.equal(defaultDriveLetter(describeDrives([{ letter: 'C', freeGb: 10 }])), null);
  assert.equal(defaultDriveLetter([]), null);
});

// ---- хранилище ----

test('хранилище: папка ВМ сохраняется и читается; у профиля без поля её нет', async () => {
  const store = new ProfileStore(await mkdtemp(path.join(root, 's-')), protector);
  const withDrive = await store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2, vmsFolder: 'D:\\Workbay\\vms' });
  const plain = await store.create({ name: 'B', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2 });
  assert.equal((await store.get(withDrive.id)).vmsFolder, 'D:\\Workbay\\vms');
  assert.equal((await store.get(plain.id)).vmsFolder, undefined);
  const renamed = await store.update(withDrive.id, { name: 'A2' });
  assert.equal(renamed.vmsFolder, 'D:\\Workbay\\vms');
  assert.equal((await store.get(withDrive.id)).vmsFolder, 'D:\\Workbay\\vms');
});

test('хранилище: чужой путь не сохраняется при создании', async () => {
  const store = new ProfileStore(await mkdtemp(path.join(root, 's-')), protector);
  await assert.rejects(store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2, vmsFolder: 'C:\\Windows' }), isError('bad-drive'));
  assert.deepEqual(await store.list(), []);
});

test('хранилище: подложенный в profile.json путь — профиль повреждён, наружу не попадает', async () => {
  const home = await mkdtemp(path.join(root, 's-'));
  const store = new ProfileStore(home, protector);
  for (const evil of ['C:\\Windows', '\\\\evil\\share\\Workbay\\vms', 'D:\\Workbay\\vms\\..\\..\\x', 42]) {
    const profile = await store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2, vmsFolder: 'D:\\Workbay\\vms' });
    const { file } = profilePaths(home, profile.id);
    const data = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    data['vmsFolder'] = evil;
    await writeFile(file, JSON.stringify(data));
    await assert.rejects(store.get(profile.id), isError('corrupt'), String(evil));
    assert.ok(!(await store.list()).some((p) => p.id === profile.id));
  }
});

// ---- служба ----

async function makeService(options: { drives?: DriveInfo[]; listFails?: boolean } = {}) {
  const calls: string[] = [];
  const folders: { profile: string[]; ensured: string[] } = { profile: [], ensured: [] };
  const store = new ProfileStore(await mkdtemp(path.join(root, 'svc-')), protector);
  const deps: ServiceDeps = {
    store,
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.1.4', warnings: [] },
      listVmNames: async () => ['workbay-template'],
      listRunningVmNames: async () => [],
      getVmInfo: async (name: string) => ({ name, state: 'stopped' as const, rawState: 'poweroff', settings: new Map() }),
      start: async () => 'started' as const,
      stop: async () => undefined,
      createProfileVm: async (_o: unknown, _template: string, folder: string) => {
        folders.profile.push(folder);
        calls.push('createProfileVm');
      },
      takeCleanSnapshot: async () => undefined,
      resetProfile: async () => undefined,
      deleteProfileVms: async () => undefined,
      applyProfileWindow: async () => undefined,
      setProfileResources: async () => undefined,
      verifyProfileIsolation: async () => undefined,
    },
    shortcuts: { create: async () => 'x.lnk', remove: async () => true },
    probeProxy: async () => PROBE,
    gateway: {
      ensureImages: async () => ({ alpineIso: 'a', baseIso: 'b' }),
      create: async () => {
        calls.push('gatewayCreate');
      },
      start: async () => undefined,
      purgeSeeds: async () => undefined,
    },
    firstBoot: { run: async () => undefined },
    sharedFiles: { send: async () => 'ok', remove: async () => 'ok' },
    ...fakeImageDeps(),
    template: { build: async () => undefined },
    templateImport: { import: async () => undefined },
    // Диск папки данных (C:) почти полон: по нему проверять место нельзя.
    detectHost: async () => ({ ...GOOD_HOST, freeDiskGb: 48 }),
    vmsFolder: 'C:\\data\\vms',
    listDrives: async () => {
      if (options.listFails) throw new ProfileError('drives-failed', 'Не удалось получить список дисков.');
      return options.drives ?? DRIVES;
    },
    ensureFolder: async (folder: string) => {
      folders.ensured.push(folder);
    },
  };
  return { service: new ProfileService(deps, () => undefined), store, calls, folders };
}

const NEW_PROFILE = { name: 'Магазин', proxyUrl: 'socks5://u:p@proxy.example.com:1080', proxyUdp: false };

test('служба: список дисков и диск по умолчанию', async () => {
  const { service } = await makeService();
  const choices = await service.driveChoices();
  assert.equal(choices.defaultLetter, 'D');
  assert.deepEqual(choices.drives.map((d) => [d.letter, d.usable]), [['C', false], ['D', true], ['E', true]]);
});

test('служба: место проверяется на выбранном диске, а не на диске папки данных', async () => {
  const { service } = await makeService();
  // Без выбора диска проверяется диск папки данных (48 ГБ) — отказ, как раньше.
  await assert.rejects(service.prepareCreate(), isError('low-disk'));
  const plan = await service.prepareCreate('d');
  assert.equal(plan.vmsFolder, 'D:\\Workbay\\vms');
  assert.ok(plan.resources.memoryMb > 0);
});

test('служба: на выбранном диске мало места — отказ low-disk с буквой, ничего не создано', async () => {
  const { service, folders } = await makeService();
  await assert.rejects(service.prepareCreate('C'), (e: unknown) => e instanceof ProfileError && e.code === 'low-disk' && /C:/.test(e.message));
  assert.deepEqual(folders.ensured, []);
});

test('служба: буква, которой нет в списке сервера, — отказ; путь и «D:» — отказ', async () => {
  const { service, folders } = await makeService({ drives: [{ letter: 'D', freeGb: 291 }] });
  await assert.rejects(service.prepareCreate('Z'), isError('bad-drive'));
  await assert.rejects(service.prepareCreate('C'), isError('bad-drive'));
  for (const raw of BAD_LETTERS) {
    await assert.rejects(service.prepareCreate(raw as string), isError('bad-drive'), String(raw));
  }
  assert.deepEqual(folders.ensured, []);
});

test('служба: список дисков не получен — понятная ошибка, создание не начинается', async () => {
  const { service } = await makeService({ listFails: true });
  await assert.rejects(service.prepareCreate('D'), isError('drives-failed'));
});

test('служба: create кладёт ВМ на выбранный диск, сохраняет путь и создаёт папку', async () => {
  const { service, store, folders, calls } = await makeService();
  const plan = await service.prepareCreate('D');
  const profile = await service.create(NEW_PROFILE, PROBE, plan);
  assert.equal(profile.vmsFolder, 'D:\\Workbay\\vms');
  assert.equal((await store.get(profile.id)).vmsFolder, 'D:\\Workbay\\vms');
  assert.deepEqual(folders.profile, ['D:\\Workbay\\vms']);
  assert.deepEqual(folders.ensured, ['D:\\Workbay\\vms']);
  assert.deepEqual(calls, ['createProfileVm', 'gatewayCreate']);
});

test('служба: без диска — прежняя папка данных, путь не сохраняется', async () => {
  const { service, store, folders } = await makeService();
  const profile = await service.create(NEW_PROFILE, PROBE, { resources: { memoryMb: 4096, cpus: 2 }, image: LEGACY_IMAGE });
  assert.equal(profile.vmsFolder, undefined);
  assert.equal((await store.get(profile.id)).vmsFolder, undefined);
  assert.deepEqual(folders.profile, ['C:\\data\\vms']);
  assert.deepEqual(folders.ensured, []);
});

// ---- шлюз ----

test('шлюз: ВМ шлюза кладётся в сохранённую папку профиля, иначе в общую', async () => {
  const home = path.join(root, 'gw-home');
  await mkdir(home, { recursive: true });
  const calls: string[] = [];
  const gateway = new VBoxGatewayService({
    home,
    vmsFolder: 'C:\\data\\vms',
    vbox: {
      createGatewayVm: async (o: { baseFolder: string }) => {
        calls.push(o.baseFolder);
      },
    } as never,
    buildBase: async (cacheDir, baseIsoPath) => {
      const alpine = path.join(cacheDir, 'alpine-virt-3.25.0-x86_64.iso');
      await writeFile(alpine, 'alpine');
      await writeFile(baseIsoPath, 'base');
      return { alpineIso: alpine, baseIso: baseIsoPath };
    },
    alpineSha256: createHash('sha256').update('alpine').digest('hex'),
  });
  const profile = {
    id: 'abc123', name: 'T', proxy: parseProxy('socks5://u:p@203.0.113.7:1080'),
    fingerprint: generateFingerprint(createSeededRng('drive-gw')), imageId: 'workbay-template', memoryMb: 4096, cpus: 2, createdAt: '2026-12-14T00:00:00.000Z',
  };
  await gateway.create({ ...profile, vmsFolder: 'D:\\Workbay\\vms' });
  await gateway.create(profile);
  assert.deepEqual(calls, ['D:\\Workbay\\vms', 'C:\\data\\vms']);
});
