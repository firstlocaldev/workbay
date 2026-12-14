// Маленькая кнопка «EN | RU». Сама не переводится (data-no-i18n) и от словаря не зависит.
const STYLE = `.page-i18n-toggle{display:inline-flex;gap:0;border:1px solid currentColor;border-radius:6px;overflow:hidden;font:inherit;font-size:.8em;line-height:1}
.page-i18n-toggle button{all:unset;cursor:pointer;padding:.35em .6em;opacity:.55}
.page-i18n-toggle button[aria-pressed="true"]{opacity:1;font-weight:600;background:color-mix(in srgb,currentColor 18%,transparent)}
.page-i18n-toggle button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}`;
export function mountToggle(host, binding, options = {}) {
    const doc = host.ownerDocument;
    if (options.injectStyle !== false && !doc.querySelector('style[data-page-i18n]')) {
        const style = doc.createElement('style');
        style.setAttribute('data-page-i18n', '');
        style.textContent = STYLE;
        doc.head.append(style);
    }
    const group = doc.createElement('div');
    group.className = 'page-i18n-toggle';
    group.setAttribute('role', 'group');
    group.setAttribute('data-no-i18n', '');
    if (options.title)
        group.title = options.title;
    const buttons = new Map();
    for (const lang of binding.languages) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = options.labels?.[lang] ?? lang.toUpperCase();
        button.lang = lang;
        button.addEventListener('click', () => binding.select(lang));
        buttons.set(lang, button);
        group.append(button);
    }
    const refresh = () => buttons.forEach((button, lang) => button.setAttribute('aria-pressed', String(lang === binding.current())));
    refresh();
    const unsubscribe = binding.subscribe(refresh);
    host.append(group);
    return () => {
        unsubscribe();
        group.remove();
    };
}
