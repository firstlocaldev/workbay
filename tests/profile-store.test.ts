import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, readdir, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { DpapiProtector, type PowerShellRunner } from '../src/dpapi.ts';
import { ProfileError } from '../src/errors.ts';

const PASSWORD = 'P@ss"w0rd&;|Ж end';
const PROXY = `socks5://us%40er:${encodeURIComponent(PASSWORD)}@proxy.example.com:1080`;
const RESOURCES = { memoryMb: 4096, cpus: 2 };

/** Тестовая «шифровалка»: обратимая, но НЕ оставляет исходный текст в файле. */
const fakeProtector: SecretProtector = {
  protect: async (plain) => Buffer.from([...Buffer.from(plain, 'utf8')].reverse()).toString('base64'),
  unprotect: async (cipher) => Buffer.from([...Buffer.from(cipher, 'base64')].reverse()).toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-test-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const newRoot = () => mkdtemp(path.join(root, 'r-'));

test('создание пишет profiles/<id>/profile.json, пароль не открытым текстом', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  const p = await store.create({ name: 'Рабочий', proxyUrl: PROXY, ...RESOURCES });
  assert.match(p.id, /^[a-z0-9-]{1,32}$/);
  const file = path.join(store.rootDir, 'profiles', p.id, 'profile.json');
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes(PASSWORD), 'пароль в файле открытым текстом');
  assert.ok(!text.includes(encodeURIComponent(PASSWORD)), 'пароль в файле в закодированном виде');
  assert.ok(!/"password"\s*:/.test(text), 'поле password не должно храниться');
  const parsed = JSON.parse(text);
  assert.equal(parsed.proxy.host, 'proxy.example.com');
  assert.equal(parsed.proxy.port, 1080);
  assert.equal(parsed.name, 'Рабочий');
  assert.ok(parsed.fingerprint.computerName);
});

test('чтение возвращает пароль расшифрованным', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  const created = await store.create({ name: 'a', proxyUrl: PROXY, ...RESOURCES });
  const loaded = await store.get(created.id);
  assert.equal(loaded.proxy.password, PASSWORD);
  assert.equal(loaded.proxy.username, 'us@er');
  assert.deepEqual(loaded.fingerprint, created.fingerprint);
});

test('прокси без пароля: ничего не шифруется', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  const p = await store.create({ name: 'a', proxyUrl: 'http://1.2.3.4:3128', ...RESOURCES });
  assert.equal((await store.get(p.id)).proxy.password, undefined);
});

test('имя ..\\..\\x не влияет на пути: папка создаётся только из id', async () => {
  const base = await newRoot();
  const store = new ProfileStore(base, fakeProtector);
  const p = await store.create({ name: '..\\..\\x', proxyUrl: PROXY, ...RESOURCES });
  const dirs = await readdir(path.join(base, 'profiles'));
  assert.deepEqual(dirs, [p.id]);
  assert.equal((await store.get(p.id)).name, '..\\..\\x');
});

test('имя с переводами строк и кавычками хранится безопасно', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  const p = await store.create({ name: 'a"b&c;d|e\nf', proxyUrl: PROXY, ...RESOURCES });
  const name = (await store.get(p.id)).name;
  assert.ok(!/[\u0000-\u001f]/.test(name));
  assert.ok(name.startsWith('a"b&c;d|e'));
});

test('пустое и слишком длинное имя отвергается', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  await assert.rejects(store.create({ name: '   ', proxyUrl: PROXY, ...RESOURCES }), ProfileError);
  await assert.rejects(store.create({ name: 'x'.repeat(101), proxyUrl: PROXY, ...RESOURCES }), ProfileError);
});

test('плохой прокси не создаёт папку', async () => {
  const base = await newRoot();
  const store = new ProfileStore(base, fakeProtector);
  await assert.rejects(store.create({ name: 'a', proxyUrl: 'socks5://h.ru:0', ...RESOURCES }), ProfileError);
  assert.deepEqual(await store.list(), []);
});

test('get по плохому id — ошибка, чужие папки не читаются', async () => {
  const base = await newRoot();
  const store = new ProfileStore(base, fakeProtector);
  await mkdir(path.join(base, 'secret'), { recursive: true });
  await writeFile(path.join(base, 'secret', 'profile.json'), '{}');
  for (const evil of ['..\\secret', '../secret', '..']) {
    await assert.rejects(store.get(evil), ProfileError);
  }
});

test('get несуществующего профиля — понятная ошибка', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  await assert.rejects(store.get('nope'), (e: unknown) => e instanceof ProfileError && /не найден/i.test(e.message));
});

test('испорченный profile.json — понятная ошибка, список остаётся рабочим', async () => {
  const base = await newRoot();
  const store = new ProfileStore(base, fakeProtector);
  const good = await store.create({ name: 'ok', proxyUrl: PROXY, ...RESOURCES });
  await mkdir(path.join(base, 'profiles', 'broken'), { recursive: true });
  await writeFile(path.join(base, 'profiles', 'broken', 'profile.json'), '{not json');
  await assert.rejects(store.get('broken'), ProfileError);
  const list = await store.list();
  assert.deepEqual(list.map((p) => p.id), [good.id]);
});

test('список: разные профили, отпечатки не совпадают', async () => {
  const store = new ProfileStore(await newRoot(), fakeProtector);
  for (let i = 0; i < 25; i++) await store.create({ name: `p${i}`, proxyUrl: PROXY, ...RESOURCES });
  const list = await store.list();
  assert.equal(list.length, 25);
  for (const pick of [(p: typeof list[0]) => p!.fingerprint.mac, (p: typeof list[0]) => p!.fingerprint.systemUuid, (p: typeof list[0]) => p!.fingerprint.computerName, (p: typeof list[0]) => p!.id]) {
    assert.equal(new Set(list.map(pick)).size, 25);
  }
});

test('DPAPI: пароль идёт через stdin, не в скрипте и не в аргументах', async () => {
  const seen: Array<{ script: string; stdin: string }> = [];
  const runner: PowerShellRunner = async (script, stdin) => {
    seen.push({ script, stdin });
    return 'Q0lQSEVS';
  };
  const protector = new DpapiProtector(runner);
  await protector.protect(PASSWORD);
  assert.equal(seen.length, 1);
  assert.ok(!seen[0]!.script.includes(PASSWORD));
  assert.ok(!seen[0]!.stdin.includes(PASSWORD), 'в stdin только base64');
});

test('DPAPI: пустой результат — ошибка', async () => {
  const protector = new DpapiProtector(async () => '');
  await assert.rejects(protector.protect('x'), ProfileError);
});

test('DPAPI на настоящей Windows: шифрует и расшифровывает', { skip: process.platform !== 'win32' }, async () => {
  const protector = new DpapiProtector();
  const cipher = await protector.protect(PASSWORD);
  assert.ok(!cipher.includes('P@ss'));
  assert.equal(await protector.unprotect(cipher), PASSWORD);
  await assert.rejects(protector.unprotect('AAAA'), ProfileError);
});

test('имя и прокси со спецсимволами не попадают в команды VBoxManage', async () => {
  const { buildProfileVmCommands } = await import('../src/vbox-commands.ts');
  const evilName = 'x" & calc.exe ; | --nic1 nat';
  const evilProxy = `socks5://u:${encodeURIComponent('p" & calc;|')}@evil.example.com:1080`;
  const store = new ProfileStore(await newRoot(), fakeProtector);
  const p = await store.create({ name: evilName, proxyUrl: evilProxy, ...RESOURCES });
  const args = buildProfileVmCommands({ id: p.id, fingerprint: p.fingerprint, memoryMb: p.memoryMb, cpus: p.cpus }).flat();
  for (const arg of args) {
    assert.ok(!arg.includes('calc'), arg);
    assert.ok(!arg.includes('evil.example.com'), arg);
    assert.ok(!arg.includes(evilName), arg);
  }
});
