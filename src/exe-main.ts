import { spawn } from 'node:child_process';
import { runMain } from './cli.ts';

/**
 * Точка входа Workbay.exe. Без параметров (двойной клик) — открыть окно приложения: exe запускает себя заново скрытно
 * (без чёрного окна консоли) и сразу завершается. С параметрами работают те же команды, что у `node src/cli.ts`.
 */
const args = process.argv.slice(2);
if (args.length === 0) {
  spawn(process.execPath, ['app'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  process.exitCode = 0;
} else {
  process.exitCode = await runMain(args);
}
