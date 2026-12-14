import { ProfileError } from '../../src/errors.ts';
import type { VBoxCommandRunner } from '../../src/vbox-runner.ts';

/**
 * Подставной VBoxManage: записывает вызванные аргументы и отдаёт заранее заданный вывод.
 * Ключ ответа — начало команды ("list runningvms", "showvminfo workbay-a"); берётся первый подошедший.
 */
export class FakeVBoxRunner implements VBoxCommandRunner {
  readonly calls: string[][] = [];
  private readonly outputs: Array<[string, string]>;
  private readonly failing: string[];

  constructor(outputs: Record<string, string> = {}, failing: string[] = []) {
    this.outputs = Object.entries(outputs);
    this.failing = failing;
  }

  async run(args: readonly string[]): Promise<string> {
    this.calls.push([...args]);
    const line = args.join(' ');
    if (this.failing.some((prefix) => line.startsWith(prefix))) {
      throw new ProfileError('vbox-failed', `VirtualBox не выполнил команду «${args[0]}».`);
    }
    const found = this.outputs.find(([prefix]) => line.startsWith(prefix));
    return found ? found[1] : '';
  }

  /** Все вызовы одной строкой — удобно сверять в тестах. */
  get lines(): string[] {
    return this.calls.map((c) => c.join(' '));
  }
}

export function showVmInfo(name: string, state: string, nics: Array<[string, string?]> = [['intnet', `workbay-${name}`]]): string {
  const rows = [`name="${name}"`, 'groups="/"', 'ostype="Windows 11 (64-bit)"', `VMState="${state}"`, 'VMStateChangeTime="2026-12-13T10:00:00.000000000"'];
  for (let i = 0; i < 8; i++) {
    const nic = nics[i];
    rows.push(`nic${i + 1}="${nic ? nic[0] : 'none'}"`);
    if (nic && nic[1]) rows.push(`intnet${i + 1}="${nic[1]}"`);
  }
  return rows.join('\n') + '\n';
}
