import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { ProfileError } from '../src/errors.ts';

const PASSWORD = 'N3w"P@ss&;|';
const RESOURCES = { memoryMb: 4096, cpus: 2 };
const OLD_PROXY = 'socks5://user:oldpass@old.example.com:1080';

const fakeProtector: SecretProtector = {
  protect: async (plain) => Buffer.from([...Buffer.from(plain, 'utf8')].reverse()).toString('base64'),
  unprotect: async (cipher) => Buffer.from([...Buffer.from(cipher, 'base64')].reverse()).toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-mod-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const newStore = async () => new ProfileStore(await mkdtemp(path.join(root, 'r-')), fakeProtector);
const exists = (p: string) => stat(p).then(() => true, () => false);

test('обновление: имя, прокси, ресурсы меняются, id и отпечаток остаются', async () => {
  const store = await newStore();
  const before = await store.create({ name: 'Старое', proxyUrl: OLD_PROXY, ...RESOURCES });
  const updated = await store.update(before.id, { name: 'Новое', proxyUrl: `socks5://u2:${encodeURIComponent(PASSWORD)}@new.example.com:2080`, memoryMb: 8192, cpus: 4 });
  assert.equal(updated.id, before.id);
  assert.equal(updated.name, 'Новое');
  assert.equal(updated.proxy.host, 'new.example.com');
  assert.equal(updated.memoryMb, 8192);
  assert.equal(updated.cpus, 4);
  assert.deepEqual(updated.fingerprint, before.fingerprint);
  assert.equal(updated.createdAt, before.createdAt);

  const reread = await store.get(before.id);
  assert.deepEqual(reread, updated);
  assert.equal(reread.proxy.password, PASSWORD);
});

test('обновление: пароль на диске не открытым текстом, поле остаётся только зашифрованным', async () => {
  const store = await newStore();
  const p = await store.create({ name: 'A', proxyUrl: OLD_PROXY, ...RESOURCES });
  await store.update(p.id, { proxyUrl: `socks5://u:${encodeURIComponent(PASSWORD)}@h.example.com:1` });
  const text = await readFile(path.join(store.rootDir, 'profiles', p.id, 'profile.json'), 'utf8');
  assert.ok(!text.includes(PASSWORD));
  assert.ok(!text.includes('oldpass'));
  assert.ok(!/"password"\s*:/.test(text));
});

test('обновление без пароля убирает старый пароль', async () => {
  const store = await newStore();
  const p = await store.create({ name: 'A', proxyUrl: OLD_PROXY, ...RESOURCES });
  const updated = await store.update(p.id, { proxyUrl: 'http://plain.example.com:3128' });
  assert.equal(updated.proxy.password, undefined);
  const text = await readFile(path.join(store.rootDir, 'profiles', p.id, 'profile.json'), 'utf8');
  assert.ok(!text.includes('passwordProtected'));
});

test('обновление: частичное — остальное не трогается', async () => {
  const store = await newStore();
  const p = await store.create({ name: 'A', proxyUrl: OLD_PROXY, ...RESOURCES });
  const updated = await store.update(p.id, { name: 'Только имя' });
  assert.equal(updated.name, 'Только имя');
  assert.deepEqual(updated.proxy, p.proxy);
  assert.equal(updated.memoryMb, p.memoryMb);
});

test('обновление: плохие данные отвергаются, файл не меняется', async () => {
  const store = await newStore();
  const p = await store.create({ name: 'A', proxyUrl: OLD_PROXY, ...RESOURCES });
  const file = path.join(store.rootDir, 'profiles', p.id, 'profile.json');
  const original = await readFile(file, 'utf8');
  await assert.rejects(store.update(p.id, { proxyUrl: 'socks5://h.ru:70000' }), ProfileError);
  await assert.rejects(store.update(p.id, { name: '   ' }), ProfileError);
  await assert.rejects(store.update(p.id, { memoryMb: 0 }), ProfileError);
  await assert.rejects(store.update(p.id, { cpus: -1 }), ProfileError);
  await assert.rejects(store.update(p.id, { cpus: 1.5 }), ProfileError);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('обновление: запись атомарная — рядом не остаётся временных файлов', async () => {
  const store = await newStore();
  const p = await store.create({ name: 'A', proxyUrl: OLD_PROXY, ...RESOURCES });
  await store.update(p.id, { name: 'B' });
  assert.deepEqual(await readdir(path.join(store.rootDir, 'profiles', p.id)), ['profile.json']);
});

test('обновление: несуществующий и «чужой» id — ошибка', async () => {
  const store = await newStore();
  await assert.rejects(store.update('nope123', { name: 'x' }), (e: unknown) => e instanceof ProfileError && e.code === 'not-found');
  await assert.rejects(store.update('..\\..\\x', { name: 'x' }), ProfileError);
});

test('удаление: папка профиля исчезает, соседний профиль цел', async () => {
  const store = await newStore();
  const a = await store.create({ name: 'A', proxyUrl: OLD_PROXY, ...RESOURCES });
  const b = await store.create({ name: 'B', proxyUrl: OLD_PROXY, ...RESOURCES });
  await store.delete(a.id);
  assert.equal(await exists(path.join(store.rootDir, 'profiles', a.id)), false);
  assert.equal((await store.get(b.id)).name, 'B');
  assert.deepEqual((await store.list()).map((p) => p.id), [b.id]);
});

test('удаление: несуществующий профиль — понятная ошибка', async () => {
  const store = await newStore();
  await assert.rejects(store.delete('nope123'), (e: unknown) => e instanceof ProfileError && e.code === 'not-found');
});

test('удаление: id вида ..\\.. не выходит за папку профилей', async () => {
  const store = await newStore();
  const outside = path.join(store.rootDir, 'important');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep.txt'), 'x');
  for (const evil of ['..', '..\\important', '../important', '.', '']) {
    await assert.rejects(store.delete(evil), ProfileError, evil);
  }
  assert.equal(await exists(path.join(outside, 'keep.txt')), true);
});

test('удаление: папка без profile.json (чужая/испорченная) не удаляется', async () => {
  const store = await newStore();
  const dir = path.join(store.rootDir, 'profiles', 'foreign1');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'data.txt'), 'x');
  await assert.rejects(store.delete('foreign1'), ProfileError);
  assert.equal(await exists(path.join(dir, 'data.txt')), true);
});

test('UDP прокси: сохраняется и читается только для SOCKS5; по умолчанию нет', async () => {
  const store = await newStore();
  const udp = await store.create({ name: 'A', proxyUrl: OLD_PROXY, proxyUdp: true, ...RESOURCES });
  assert.equal((await store.get(udp.id)).proxyUdp, true);
  const plain = await store.create({ name: 'B', proxyUrl: OLD_PROXY, ...RESOURCES });
  assert.equal((await store.get(plain.id)).proxyUdp, undefined);
  const http = await store.create({ name: 'C', proxyUrl: 'http://h.example.com:8080', proxyUdp: true, ...RESOURCES });
  assert.equal((await store.get(http.id)).proxyUdp, undefined);
});
