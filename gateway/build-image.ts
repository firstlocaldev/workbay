/**
 * Сборка общих образов шлюза (один раз на ПК, без секретов): Alpine virt ISO + ISO «база» (пакеты + sing-box).
 *   node gateway/build-image.ts <папка-кэша> <путь-к-workbay-gw-base.iso>
 * Скачивает только с зашитых официальных адресов; Alpine ISO и sing-box проверяются по sha256,
 * пакеты — подписью Alpine при загрузке шлюза. Настройки профиля (с паролем) сюда не попадают.
 */
import { resolve } from 'node:path';
import { ProfileError } from '../src/errors.ts';
import { buildGatewayBase } from '../src/gateway-build.ts';

async function main(): Promise<void> {
  const [cacheArg, outArg] = process.argv.slice(2);
  if (!cacheArg || !outArg) throw new ProfileError('usage', 'Нужны папка кэша и путь к ISO «база».');
  const result = await buildGatewayBase(resolve(cacheArg), resolve(outArg));
  console.log(`Готово: ${result.baseIso}; Alpine: ${result.alpineIso}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof ProfileError ? error.message : 'Сборка образа шлюза не удалась.');
  process.exitCode = 1;
});
