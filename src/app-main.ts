import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { restrictToCurrentUser } from './acl.ts';
import { AppController } from './app-controller.ts';
import { InstanceFile, isInstanceAlive } from './app-instance.ts';
import { AppServer, TOKEN_QUERY } from './app-server.ts';
import { createAppShortcut, hiddenProfileLauncher } from './app-shortcut.ts';
import { openAppWindow, openInBrowser, pickFolderPath, pickImageFile, pickIsoFile } from './app-window.ts';
import { ProfileError } from './errors.ts';
import { HyperVSwitch } from './hyperv.ts';
import { findNearbyImages } from './nearby-image.ts';
import { resolveHomeDir } from './paths.ts';
import { ProxyCheckHistory } from './proxy-checks.ts';
import { createServiceDeps, createVBoxInstaller } from './real-deps.ts';
import { CLI_PATH, IS_EXE, UI_DIR, readAppVersion, readUiAssetFromExe } from './runtime.ts';
import { ShortcutManager, resolveDesktopDir } from './shortcut.ts';
import { runElevated } from './virtualbox-installer.ts';

/** Окно закрыто и никто ничего не спрашивает столько мс — приложение выходит само (если нет долгой операции). */
export const IDLE_EXIT_MS = 5 * 60_000;
const IDLE_CHECK_MS = 30_000;
const NO_WINDOW_FLAG = '--no-window';

type Print = (line: string) => void;

/** Команды `app` и `app-shortcut`. Возвращает код выхода. */
export async function runAppCommand(kind: 'app' | 'app-shortcut', args: readonly string[], print: Print): Promise<number> {
  try {
    if (kind === 'app-shortcut') {
      if (args.length > 0) throw new ProfileError('usage', 'Команда app-shortcut ничего не принимает.');
      const home = resolveHomeDir();
      const link = await createAppShortcut(new ShortcutManager(await resolveDesktopDir(), await hiddenProfileLauncher(home, process.execPath, CLI_PATH)), home, process.execPath, CLI_PATH);
      print(`Ярлык «Workbay» создан: ${link}`);
      return 0;
    }
    const unknown = args.find((arg) => arg !== NO_WINDOW_FLAG);
    if (unknown !== undefined) throw new ProfileError('usage', `Неизвестный параметр «${unknown}». Допустим только ${NO_WINDOW_FLAG}.`);
    await runApp(!args.includes(NO_WINDOW_FLAG), print);
    return 0;
  } catch (error) {
    print(error instanceof ProfileError ? error.message : 'Не удалось запустить Workbay.');
    return error instanceof ProfileError && error.code === 'usage' ? 2 : 1;
  }
}

async function runApp(openWindow: boolean, print: Print): Promise<void> {
  const home = resolveHomeDir();
  await mkdir(home, { recursive: true });
  await restrictToCurrentUser(home);
  const instance = new InstanceFile(home);

  // Одна копия: если уже запущена — просто открываем её окно ещё раз.
  const existing = await instance.read();
  if (existing && (await isInstanceAlive(existing))) {
    if (openWindow) openAppWindow(`http://127.0.0.1:${existing.port}/?${TOKEN_QUERY}=${existing.token}`, home);
    print('Workbay уже запущен.');
    return;
  }

  const token = randomBytes(32).toString('hex');
  const controller = new AppController({
    createDeps: createServiceDeps,
    history: new ProxyCheckHistory(home),
    pickIso: pickIsoFile,
    pickFolder: pickFolderPath,
    pickImage: pickImageFile,
    installVirtualBox: (say) => createVBoxInstaller(say).install(),
    disableHyperV: () => new HyperVSwitch(runElevated).turnOff(),
    version: readAppVersion(),
    openExternal: openInBrowser,
    findNearbyImages: () => (IS_EXE ? findNearbyImages(path.dirname(process.execPath)) : Promise.resolve([])),
  });
  // Из exe страница лежит внутри файла, из исходников — в папке ui.
  const server = new AppServer({ api: controller, token, ...(UI_DIR !== undefined ? { uiDir: UI_DIR } : { readAsset: readUiAssetFromExe }) });
  const port = await server.start();
  await instance.write({ port, token, pid: process.pid });
  print(`Workbay запущен (порт ${port}).`);
  try {
    if (openWindow) openAppWindow(server.windowUrl(), home);
    await waitForExit(server, controller);
  } finally {
    await server.stop();
    await instance.removeIfOwn(process.pid);
  }
}

/** Ждёт Ctrl+C / завершения или долгой тишины от окна. */
function waitForExit(server: AppServer, controller: AppController): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!controller.busy && server.idleMs() > IDLE_EXIT_MS) done();
    }, IDLE_CHECK_MS);
    const done = () => {
      clearInterval(timer);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}
