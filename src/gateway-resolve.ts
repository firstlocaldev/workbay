import { isIPv4 } from 'node:net';
import { resolve4 } from 'node:dns/promises';
import { ProfileError } from './errors.ts';
import { checkProxyShape, type GatewayInput } from './gateway-input.ts';

/** Возвращает A-записи (IPv4) домена. Внедряется параметром, в тестах подменяется. */
export type Resolver = (hostname: string) => Promise<string[]>;

export const resolveIpv4: Resolver = (hostname) => resolve4(hostname);

const NOT_FOUND = 'Ошибка прокси: не удалось найти адрес прокси, проверьте имя и подключение к интернету.';

/**
 * Домен прокси резолвится здесь, на хосте, до генерации конфигов: шлюзу уходит только IP,
 * поэтому ему не нужен ни прямой DNS, ни правило «любой адрес на порт прокси».
 * Берётся первая корректная A-запись; ответ проверяется (в фаервол попадает только IPv4).
 */
export async function resolveGatewayInput(input: GatewayInput, resolver: Resolver = resolveIpv4): Promise<GatewayInput> {
  const { proxy } = input;
  checkProxyShape(proxy);
  if (isIPv4(proxy.host)) return input;

  let records: string[];
  try {
    records = await resolver(proxy.host);
  } catch {
    throw new ProfileError('proxy-resolve', NOT_FOUND);
  }
  const ip = records.find((r) => isIPv4(r));
  if (ip === undefined) throw new ProfileError('proxy-resolve', NOT_FOUND);
  return { ...input, proxy: { ...proxy, host: ip } };
}
