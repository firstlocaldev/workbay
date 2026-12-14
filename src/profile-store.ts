import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PROFILES_DIR_NAME, TEMPLATE_DEFAULT_VM_NAME } from './constants.ts';
import { isValidVmsFolder } from './drives.ts';
import { ProfileError } from './errors.ts';
import { generateUniqueFingerprint, type Fingerprint } from './fingerprint.ts';
import { isImageId } from './image-catalog.ts';
import { profilePaths } from './paths.ts';
import { generateProfileId, isValidProfileId } from './profile-id.ts';
import { DEFAULT_KEYBOARD_LAYOUT_IDS, normalizeKeyboardLayouts } from './keyboard-layouts.ts';
import { assertPositiveInt, normalizeProfileName, pickGeo, type Profile, type ProfileGeo } from './profile.ts';
import { parseProxy, type ProxyConfig } from './proxy.ts';
import { systemRng, type Rng } from './rng.ts';

/** Шифрует и расшифровывает секреты (в работе — DPAPI, в тестах — подмена). */
export interface SecretProtector {
  protect(plain: string): Promise<string>;
  unprotect(cipher: string): Promise<string>;
}

export interface CreateProfileInput extends ProfileGeo {
  name: string;
  proxyUrl: string;
  proxyUdp?: boolean;
  /** Папка ВМ на выбранном диске; её строит служба (`vmsFolderForDrive`), здесь проверяется ещё раз. */
  vmsFolder?: string;
  /** Образ, из которого сделан профиль (имя ВМ-образа); не указан — старый шаблон. */
  imageId?: string;
  /** Раскладки клавиатуры (id из таблицы); не указаны — по умолчанию. */
  keyboardLayouts?: readonly string[];
  memoryMb: number;
  cpus: number;
}

export interface UpdateProfileInput {
  name?: string;
  proxyUrl?: string;
  memoryMb?: number;
  cpus?: number;
}

const TEMP_FILE_SUFFIX = '.tmp';
const STORE_FORMAT_VERSION = 1;
const MAX_ID_ATTEMPTS = 10;

/** Вид профиля на диске: пароль только в зашифрованном виде. */
interface StoredProfile {
  version: number;
  id: string;
  name: string;
  /** Логин и пароль — только зашифрованными (DPAPI). Поле username — формат старых файлов, читается, но не пишется. */
  proxy: Omit<ProxyConfig, 'password' | 'username'> & { passwordProtected?: string; usernameProtected?: string; username?: string };
  proxyUdp?: boolean;
  vmsFolder?: string;
  imageId?: string;
  keyboardLayouts?: string[];
  country?: string;
  timezone?: string;
  fingerprint: Fingerprint;
  memoryMb: number;
  cpus: number;
  createdAt: string;
}

/** Хранилище профилей: <корень>/profiles/<id>/profile.json. */
export class ProfileStore {
  readonly rootDir: string;
  private readonly protector: SecretProtector;
  private readonly rng: Rng;

  constructor(rootDir: string, protector: SecretProtector, rng: Rng = systemRng) {
    this.rootDir = rootDir;
    this.protector = protector;
    this.rng = rng;
  }

  async create(input: CreateProfileInput): Promise<Profile> {
    // Сначала всё проверяем — папка появляется только для корректного профиля.
    const name = normalizeProfileName(input.name);
    const proxy = parseProxy(input.proxyUrl);
    if (input.vmsFolder !== undefined && !isValidVmsFolder(input.vmsFolder)) {
      throw new ProfileError('bad-drive', 'Папка профиля указана неверно.');
    }
    if (input.imageId !== undefined && !isImageId(input.imageId)) throw new ProfileError('bad-image', 'Недопустимое имя образа.');
    const existing = await this.list();
    const fingerprint = generateUniqueFingerprint(this.rng, existing.map((p) => p.fingerprint));

    const id = await this.reserveId();
    const profile: Profile = {
      id,
      name,
      proxy,
      ...(proxy.scheme === 'socks5' && input.proxyUdp === true ? { proxyUdp: true } : {}),
      ...(input.vmsFolder !== undefined ? { vmsFolder: input.vmsFolder } : {}),
      imageId: input.imageId ?? TEMPLATE_DEFAULT_VM_NAME,
      // Всегда пишем: наличие поля = у профиля есть прямые горячие клавиши раскладок (нужны «Вставить текст»).
      keyboardLayouts: normalizeKeyboardLayouts(input.keyboardLayouts ?? DEFAULT_KEYBOARD_LAYOUT_IDS),
      ...pickGeo(input),
      fingerprint,
      memoryMb: input.memoryMb,
      cpus: input.cpus,
      createdAt: new Date().toISOString(),
    };
    await this.writeProfile(profile);
    return profile;
  }

  /** Меняет имя, прокси и ресурсы; id, отпечаток и дата создания остаются. Плохие данные — отказ, файл не тронут. */
  async update(id: string, changes: UpdateProfileInput): Promise<Profile> {
    const current = await this.get(id);
    const next: Profile = {
      ...current,
      name: changes.name === undefined ? current.name : normalizeProfileName(changes.name),
      proxy: changes.proxyUrl === undefined ? current.proxy : parseProxy(changes.proxyUrl),
      memoryMb: changes.memoryMb ?? current.memoryMb,
      cpus: changes.cpus ?? current.cpus,
    };
    assertPositiveInt('память (МБ)', next.memoryMb);
    assertPositiveInt('ядра', next.cpus);
    await this.writeProfile(next);
    return next;
  }

  /** Удаляет файлы профиля (виртуальные машины убирает оркестратор). Папка без profile.json не трогается. */
  async delete(id: string): Promise<void> {
    await this.get(id);
    await rm(profilePaths(this.rootDir, id).dir, { recursive: true, force: true });
  }

  async get(id: string): Promise<Profile> {
    const { file } = profilePaths(this.rootDir, id);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      throw new ProfileError('not-found', 'Профиль не найден.');
    }
    return this.fromStored(id, text);
  }

  /** Все читаемые профили; испорченные пропускаются, чтобы один сбой не ломал список. */
  async list(): Promise<Profile[]> {
    let entries: string[];
    try {
      entries = await readdir(path.join(path.resolve(this.rootDir), PROFILES_DIR_NAME));
    } catch {
      return [];
    }
    const profiles: Profile[] = [];
    for (const entry of entries.filter(isValidProfileId)) {
      try {
        profiles.push(await this.get(entry));
      } catch (error) {
        if (!(error instanceof ProfileError)) throw error;
      }
    }
    return profiles;
  }

  /** Создаёт пустую папку под новый id; занятый id пробует заменить. */
  private async reserveId(): Promise<string> {
    await mkdir(path.join(path.resolve(this.rootDir), PROFILES_DIR_NAME), { recursive: true });
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const id = generateProfileId(this.rng);
      try {
        await mkdir(profilePaths(this.rootDir, id).dir);
        return id;
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }
    }
    throw new ProfileError('id-exhausted', 'Не удалось подобрать номер для нового профиля.');
  }

  /** Атомарная запись: во временный файл рядом, затем переименование — читатель не увидит половину файла. */
  private async writeProfile(profile: Profile): Promise<void> {
    const { file } = profilePaths(this.rootDir, profile.id);
    const temporary = `${file}.${process.pid}${TEMP_FILE_SUFFIX}`;
    try {
      await writeFile(temporary, JSON.stringify(await this.toStored(profile), null, 2), { flag: 'wx' });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  private async toStored(profile: Profile): Promise<StoredProfile> {
    const { password, username, ...proxyPlain } = profile.proxy;
    const proxy: StoredProfile['proxy'] = { ...proxyPlain };
    if (password) proxy.passwordProtected = await this.protector.protect(password);
    if (username) proxy.usernameProtected = await this.protector.protect(username);
    return {
      version: STORE_FORMAT_VERSION,
      id: profile.id,
      name: profile.name,
      proxy,
      ...(profile.proxyUdp ? { proxyUdp: true } : {}),
      ...(profile.vmsFolder !== undefined ? { vmsFolder: profile.vmsFolder } : {}),
      imageId: profile.imageId,
      ...(profile.keyboardLayouts ? { keyboardLayouts: profile.keyboardLayouts } : {}),
      ...pickGeo(profile),
      fingerprint: profile.fingerprint,
      memoryMb: profile.memoryMb,
      cpus: profile.cpus,
      createdAt: profile.createdAt,
    };
  }

  private async fromStored(id: string, text: string): Promise<Profile> {
    let data: StoredProfile;
    try {
      data = JSON.parse(text) as StoredProfile;
    } catch {
      throw new ProfileError('corrupt', `Файл профиля ${id} повреждён.`);
    }
    if (!data || data.version !== STORE_FORMAT_VERSION || data.id !== id || !data.proxy || !data.fingerprint) {
      throw new ProfileError('corrupt', `Файл профиля ${id} повреждён или неизвестной версии.`);
    }
    // Путь попадёт в VBoxManage: подложенный в файл — не принимаем.
    if (data.vmsFolder !== undefined && !isValidVmsFolder(data.vmsFolder)) {
      throw new ProfileError('corrupt', `Файл профиля ${id} повреждён.`);
    }
    // Старые профили без поля — из прежнего единственного шаблона; подложенное значение не принимаем.
    if (data.imageId !== undefined && !isImageId(data.imageId)) {
      throw new ProfileError('corrupt', `Файл профиля ${id} повреждён.`);
    }
    const { passwordProtected, usernameProtected, ...proxyWithoutSecret } = data.proxy;
    const proxy: ProxyConfig = { ...proxyWithoutSecret };
    if (usernameProtected) proxy.username = await this.protector.unprotect(usernameProtected);
    if (passwordProtected) proxy.password = await this.protector.unprotect(passwordProtected);
    return {
      id: data.id,
      name: data.name,
      proxy,
      ...(data.proxyUdp === true && proxy.scheme === 'socks5' ? { proxyUdp: true } : {}),
      ...(data.vmsFolder !== undefined ? { vmsFolder: data.vmsFolder } : {}),
      imageId: data.imageId ?? TEMPLATE_DEFAULT_VM_NAME,
      ...(data.keyboardLayouts !== undefined ? { keyboardLayouts: storedLayouts(id, data.keyboardLayouts) } : {}),
      ...pickGeo(data),
      fingerprint: data.fingerprint,
      memoryMb: data.memoryMb,
      cpus: data.cpus,
      createdAt: data.createdAt,
    };
  }
}

/** Раскладки из файла профиля: подложенное вне таблицы — повреждённый файл. */
function storedLayouts(id: string, raw: unknown): string[] {
  try {
    return normalizeKeyboardLayouts(raw);
  } catch {
    throw new ProfileError('corrupt', `Файл профиля ${id} повреждён.`);
  }
}
