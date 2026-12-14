import { VBOX_PUBLISHER, VCREDIST_PUBLISHER } from './constants.ts';
import { createSignatureReader, isSignedBy, type SignatureReader } from './authenticode.ts';

/** Проверка подписи Windows (Authenticode) у скачанного установщика: подпись действительна и издатель — ровно `publisher`. */
export function createSignatureCheck(publisher: string, read: SignatureReader = createSignatureReader()): (file: string) => Promise<boolean> {
  return async (file) => isSignedBy(await read(file), publisher);
}

export const createOracleSignatureCheck = (read?: SignatureReader) => createSignatureCheck(VBOX_PUBLISHER, read);
export const createMicrosoftSignatureCheck = (read?: SignatureReader) => createSignatureCheck(VCREDIST_PUBLISHER, read);
