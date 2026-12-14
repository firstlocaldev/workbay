import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { INSTALLER_CACHE_DIR_NAME, MB_PER_GB, VMS_DIR_NAME } from './constants.ts';
import { DpapiProtector } from './dpapi.ts';
import { restrictToCurrentUser } from './acl.ts';
import { ImageCatalog } from './image-catalog.ts';
import { ImageImporter } from './image-import.ts';
import { FirstBoot } from './first-boot.ts';
import { VBoxGatewayService } from './gateway-service.ts';
import { listFixedDrives } from './drives.ts';
import { detectHost, pickTemplateBuildResources } from './host-resources.ts';
import { resolveHomeDir } from './paths.ts';
import { SharedFilesDisc } from './shared-files.ts';
import { StartLock } from './start-lock.ts';
import { ProfileStore } from './profile-store.ts';
import type { ServiceDeps } from './profile-service.ts';
import { probeProxy } from './proxy-probe.ts';
import { hiddenProfileLauncher } from './app-shortcut.ts';
import { ShortcutManager, resolveDesktopDir } from './shortcut.ts';
import { CLI_PATH, readBundledWallpaper } from './runtime.ts';
import { loadWallpaper } from './wallpaper.ts';
import { InstallerProvider } from './template-apps.ts';
import { TemplateImporter } from './template-import.ts';
import { TemplateBuilder } from './template.ts';
import { VBoxOrchestrator } from './vbox.ts';
import { readHostClipboard } from './clipboard.ts';
import { ProfilePaster } from './paste-text.ts';
import { createMicrosoftSignatureCheck, createOracleSignatureCheck } from './installer-signature.ts';
import { downloadFile, downloadText, verifySha256File } from './gateway-image.ts';
import { VBoxInstaller, isVcRuntimeInstalled, runElevated } from './virtualbox-installer.ts';
import { BYTES_PER_GB, WindowsIsoSource } from './windows-iso-download.ts';

/** Настоящие зависимости: VirtualBox, DPAPI, рабочий стол. Ход долгих операций (шлюз, шаблон, первый запуск) идёт в progress. */
export async function createServiceDeps(progress: (line: string) => void): Promise<ServiceDeps> {
  const home = resolveHomeDir();
  const vmsFolder = path.join(home, VMS_DIR_NAME);
  await mkdir(vmsFolder, { recursive: true });
  await restrictToCurrentUser(home);
  const vbox = await VBoxOrchestrator.connect();
  const images = new ImageCatalog({ vbox, home });
  const wallpaper = () => loadWallpaper(home, readBundledWallpaper);
  return {
    store: new ProfileStore(home, new DpapiProtector()),
    vbox,
    shortcuts: new ShortcutManager(await resolveDesktopDir(), await hiddenProfileLauncher(home, process.execPath, CLI_PATH)),
    probeProxy,
    gateway: new VBoxGatewayService({ vbox, home, vmsFolder, progress }),
    firstBoot: new FirstBoot({ vbox, home, progress, wallpaper }),
    sharedFiles: new SharedFilesDisc({ vbox, home }),
    startLock: new StartLock(home),
    paste: new ProfilePaster({ vbox, readClipboard: readHostClipboard }),
    template: new TemplateBuilder({ vbox, home, vmsFolder, installers: new InstallerProvider({ cacheDir: path.join(home, INSTALLER_CACHE_DIR_NAME), progress }), images, buildResources: () => pickTemplateBuildResources(os.availableParallelism(), os.freemem() / MB_PER_GB ** 2), freeDiskGb: async () => (await detectHost(vmsFolder)).freeDiskGb, progress, wallpaper }),
    templateImport: new TemplateImporter({ vbox, home, vmsFolder, progress }),
    windowsIso: new WindowsIsoSource({ home, progress, freeBytes: async () => (await detectHost(home)).freeDiskGb * BYTES_PER_GB }),
    images,
    imageImport: new ImageImporter({ vbox, images, home, vmsFolder, progress }),
    detectHost: () => detectHost(home),
    vmsFolder,
    listDrives: listFixedDrives,
    ensureFolder: async (folder) => {
      await mkdir(folder, { recursive: true });
      // Права — на корневую папку Workbay диска (одна на все профили), а не на сам диск.
      await restrictToCurrentUser(path.win32.dirname(folder));
    },
  };
}

/** Установка VirtualBox: официальный сервер Oracle, сумма и подпись проверяются до запуска. Ход — в progress. */
export function createVBoxInstaller(progress: (line: string) => void): VBoxInstaller {
  return new VBoxInstaller({
    home: resolveHomeDir(),
    isReady: async () => {
      try {
        await VBoxOrchestrator.connect();
        return true;
      } catch {
        return false;
      }
    },
    fetchText: downloadText,
    download: (url, destination) => downloadFile(url, destination, 'installer'),
    verifySha256: verifySha256File,
    isSignedByOracle: createOracleSignatureCheck(),
    isVcRuntimeInstalled,
    isSignedByMicrosoft: createMicrosoftSignatureCheck(),
    runElevated,
    progress,
  });
}
