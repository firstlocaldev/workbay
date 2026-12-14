import { ProfileError } from '../../src/errors.ts';
import type { ImageInfo } from '../../src/image-catalog.ts';

/** Старый единственный шаблон: так выглядит образ без записи в images.json. */
export const LEGACY_IMAGE: ImageInfo = { id: 'workbay-template', title: 'workbay-template', os: 'windows', createdAt: '' };

/** Подставной каталог образов для тестов службы (список задаётся целиком, импорт — заглушка). */
export function fakeImageDeps(images: readonly ImageInfo[] = [LEGACY_IMAGE]) {
  const sorted = [...images].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    images: {
      list: async () => sorted,
      get: async (id: unknown) => {
        const found = sorted.find((image) => image.id === id);
        if (!found) throw new ProfileError('bad-image', 'Такого образа нет.');
        return found;
      },
    },
    imageImport: { import: async (): Promise<ImageInfo> => LEGACY_IMAGE },
  };
}
