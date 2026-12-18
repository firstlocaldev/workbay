// Переключатель языка готовой страницы: подменяет текст по словарю, ничего не требуя от кода окон.
import { BASE_BLOCK_SELECTOR, DEFAULT_ATTRIBUTES, DomTranslator } from "./page-i18n-dom.js";
import { mountToggle } from "./page-i18n-toggle.js";
import { Translator } from "./page-i18n-text.js";
const COOKIE_AGE_S = 365 * 24 * 60 * 60;
const DEFAULT_SOURCE_PATTERN = /[Ѐ-ӿ]/;
export function createI18n(options) {
    const sourceLang = options.sourceLang ?? 'ru';
    const targetLang = options.targetLang ?? 'en';
    const languages = [targetLang, sourceLang];
    const storageKey = options.storageKey ?? 'page-i18n.lang';
    const storage = options.storage === undefined ? safeLocalStorage() : options.storage;
    const root = options.root ?? document.documentElement;
    const isKnown = (lang) => typeof lang === 'string' && languages.includes(lang);
    const missing = new Set();
    const listeners = new Set();
    // Флаги g/y держат lastIndex между вызовами test() — убираем.
    const pattern = options.sourcePattern ?? DEFAULT_SOURCE_PATTERN;
    const translator = new Translator(options.dict, new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')));
    const dom = new DomTranslator({
        root,
        translator,
        attributes: options.attributes ?? DEFAULT_ATTRIBUTES,
        blockSelector: options.skipSelector ? `${BASE_BLOCK_SELECTOR},${options.skipSelector}` : BASE_BLOCK_SELECTOR,
        onMissing: (text) => missing.add(text),
    });
    let current = pickInitialLang();
    apply();
    function pickInitialLang() {
        if (isKnown(options.lang))
            return options.lang;
        const saved = readStorage();
        if (isKnown(saved))
            return saved;
        return isKnown(options.defaultLang) ? options.defaultLang : targetLang;
    }
    function readStorage() {
        try {
            return storage?.getItem(storageKey) ?? null;
        }
        catch {
            return null; // хранилище закрыто (приватный режим) — живём без него
        }
    }
    function apply() {
        if (options.setHtmlLang !== false && root.ownerDocument)
            root.ownerDocument.documentElement.lang = current;
        if (current === sourceLang)
            dom.stop();
        else
            dom.start();
    }
    const api = {
        get lang() {
            return current;
        },
        setLang(lang) {
            if (!isKnown(lang))
                throw new Error(`page-i18n: язык «${lang}» не поддерживается, доступны: ${languages.join(', ')}`);
            if (lang === current)
                return;
            current = lang;
            try {
                storage?.setItem(storageKey, lang);
            }
            catch {
                // не запомнилось — не страшно
            }
            apply();
            listeners.forEach((listener) => listener(lang));
        },
        t(text) {
            return current === sourceLang ? text : (translator.translate(text) ?? text);
        },
        missing: () => [...missing],
        onChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        mountToggle(host, toggleOptions) {
            return mountToggle(host, {
                languages,
                current: () => current,
                select: (lang) => api.setLang(lang),
                subscribe: (listener) => api.onChange(listener),
            }, toggleOptions);
        },
        destroy() {
            dom.stop();
            listeners.clear();
        },
    };
    return api;
}
/** Память выбора в cookie: она общая для всех портов адреса (у localStorage — своя на каждый порт, и окно на случайном порту забывает язык). */
export function cookieStorage(doc = document) {
    return {
        getItem(key) {
            const pair = doc.cookie.split('; ').find((item) => item.startsWith(`${key}=`));
            return pair ? decodeURIComponent(pair.slice(key.length + 1)) : null;
        },
        setItem(key, value) {
            doc.cookie = `${key}=${encodeURIComponent(value)}; path=/; max-age=${COOKIE_AGE_S}; SameSite=Strict`;
        },
    };
}
function safeLocalStorage() {
    try {
        return globalThis.localStorage ?? null;
    }
    catch {
        return null;
    }
}
