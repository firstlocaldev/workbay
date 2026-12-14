import os from 'node:os';
import path from 'node:path';
import {
  FIRST_BOOT_ISO_NAME, GATEWAY_LOG_FILE_NAME, GATEWAY_SEED_ISO_NAME, GATEWAY_VM_NAME_PREFIX, HOME_DIR_NAME, HOME_ENV, INTNET_PREFIX,
  PROFILES_DIR_NAME, PROFILE_FILE_NAME, SHARED_FILES_ISO_NAME, SHARED_FILES_ISO_TEMP_NAME, VM_NAME_PREFIX,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { assertValidProfileId } from './profile-id.ts';

export interface ProfilePaths {
  dir: string;
  file: string;
  vmName: string;
  gatewayVmName: string;
  intnetName: string;
  /** Лог COM1 шлюза (VirtualBox пишет его в файл). */
  gatewayLogFile: string;
  /** ISO настроек шлюза с паролем прокси: существует только между сборкой и сигналом готовности. */
  gatewaySeedFile: string;
  /** ISO первого запуска Windows профиля (имя ПК, пояс, язык); удаляется после первого запуска. */
  firstBootIsoFile: string;
  /** ISO «Передать файлы» (подключён к ВМ) и временный файл, пока собирается новый. */
  sharedFilesIsoFile: string;
  sharedFilesTempIsoFile: string;
}

/** Папка данных: WORKBAY_HOME или %LOCALAPPDATA%\workbay. */
export function resolveHomeDir(env: Record<string, string | undefined> = process.env): string {
  return env[HOME_ENV] ?? path.join(env['LOCALAPPDATA'] ?? os.homedir(), HOME_DIR_NAME);
}

/** Все пути и имена строятся только из проверенного id; имя профиля для людей сюда не попадает. */
export function profilePaths(rootDir: string, id: string): ProfilePaths {
  assertValidProfileId(id);
  const profilesDir = path.resolve(rootDir, PROFILES_DIR_NAME);
  const dir = path.join(profilesDir, id);
  if (path.dirname(dir) !== profilesDir) {
    throw new ProfileError('bad-path', 'Путь профиля выходит за пределы рабочей папки.');
  }
  return {
    dir,
    file: path.join(dir, PROFILE_FILE_NAME),
    vmName: `${VM_NAME_PREFIX}${id}`,
    gatewayVmName: `${GATEWAY_VM_NAME_PREFIX}${id}`,
    intnetName: `${INTNET_PREFIX}${id}`,
    gatewayLogFile: path.join(dir, GATEWAY_LOG_FILE_NAME),
    gatewaySeedFile: path.join(dir, GATEWAY_SEED_ISO_NAME),
    firstBootIsoFile: path.join(dir, FIRST_BOOT_ISO_NAME),
    sharedFilesIsoFile: path.join(dir, SHARED_FILES_ISO_NAME),
    sharedFilesTempIsoFile: path.join(dir, SHARED_FILES_ISO_TEMP_NAME),
  };
}
