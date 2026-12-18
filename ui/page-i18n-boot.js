// Подключение одной строкой в HTML, без своего JS:
//   <script type="module" src="/ui/page-i18n-boot.js" data-dict="/ui/dict.json" data-toggle="#top"></script>
// Необязательно: data-skip="селектор" (что не переводить, например пользовательский текст), data-lang, data-default-lang ("auto" — по языку системы: русский → ru, иначе en), data-storage-key, data-storage="cookie" (помнить выбор, когда порт страницы меняется), data-inject-style="false" (не вставлять <style>: нужно при строгой CSP, кнопку стилизуете сами).
import { cookieStorage, createI18n } from "./page-i18n.js";
// Язык системы (браузер окна берёт его из Windows): русский — ru, всё остальное — en.
function systemLang() {
    return /^ru\b/i.test(navigator.language || '') ? 'ru' : 'en';
}
async function boot(script) {
    const { dict: dictUrl, toggle, skip, storageKey, defaultLang, lang, storage, injectStyle } = script.dataset;
    if (!dictUrl) {
        console.error('page-i18n: у <script> нет data-dict (адрес словаря JSON).');
        return;
    }
    let dict;
    try {
        const response = await fetch(dictUrl, { credentials: 'same-origin' });
        if (!response.ok)
            throw new Error(`HTTP ${response.status}`);
        dict = (await response.json());
    }
    catch (error) {
        console.error(`page-i18n: словарь «${dictUrl}» не загрузился (${error.message}), страница остаётся на исходном языке.`);
        return;
    }
    const i18n = createI18n({
        dict,
        ...(skip ? { skipSelector: skip } : {}),
        ...(storageKey ? { storageKey } : {}),
        ...(storage === 'cookie' ? { storage: cookieStorage() } : {}),
        ...(defaultLang ? { defaultLang: defaultLang === 'auto' ? systemLang() : defaultLang } : {}),
        ...(lang ? { lang } : {}),
    });
    globalThis.pageI18n = i18n;
    if (toggle) {
        const host = document.querySelector(toggle);
        if (host)
            i18n.mountToggle(host, injectStyle === 'false' ? { injectStyle: false } : {});
        else
            console.warn(`page-i18n: нет элемента «${toggle}» для кнопки EN/RU.`);
    }
}
const script = document.querySelector('script[type="module"][data-dict]');
if (script)
    await boot(script);
else
    console.error('page-i18n: не нашёл <script type="module" data-dict="…">.');
