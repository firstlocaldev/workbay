export const DEFAULT_ATTRIBUTES = ['title', 'placeholder', 'aria-label', 'alt'];
/** Элементы, чьё СОДЕРЖИМОЕ не переводим (код, поля ввода); их атрибуты (placeholder, title) переводятся. */
export const TEXT_ONLY_SELECTOR = 'script,style,noscript,code,pre,textarea';
/** Элементы, которые не трогаем целиком: правка текста руками и всё, что владелец страницы пометил `data-no-i18n`. */
export const BASE_BLOCK_SELECTOR = '[contenteditable]:not([contenteditable="false"]),[data-no-i18n]';
export class DomTranslator {
    texts = new WeakMap();
    attrs = new WeakMap();
    options;
    observer = null;
    constructor(options) {
        this.options = options;
    }
    /** Перевести всё поддерево и следить за новым текстом. */
    start() {
        this.visit(this.options.root, (text) => this.translateText(text), (el, name) => this.translateAttr(el, name));
        if (this.observer || typeof MutationObserver === 'undefined')
            return;
        this.observer = new MutationObserver((records) => this.onMutations(records));
        this.observer.observe(this.options.root, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: [...this.options.attributes],
        });
    }
    /** Вернуть исходный текст и перестать следить (в исходном языке слежка не нужна). */
    stop() {
        this.observer?.disconnect();
        this.observer = null;
        this.visit(this.options.root, (text) => this.restoreText(text), (el, name) => this.restoreAttr(el, name));
    }
    onMutations(records) {
        for (const record of records) {
            if (record.type === 'childList') {
                record.addedNodes.forEach((node) => this.translateSubtree(node));
            }
            else if (record.type === 'characterData') {
                if (record.target.nodeType === Node.TEXT_NODE && !this.textSkipped(record.target))
                    this.translateText(record.target);
            }
            else if (record.attributeName && record.target.nodeType === Node.ELEMENT_NODE && !this.attrSkipped(record.target)) {
                this.translateAttr(record.target, record.attributeName);
            }
        }
    }
    translateSubtree(node) {
        this.visit(node, (text) => this.translateText(text), (el, name) => this.translateAttr(el, name));
    }
    // Текст не переводим внутри блокирующих и «только-код» контейнеров (проверяем всех предков).
    textSkipped(node) {
        const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        return element?.closest(`${this.options.blockSelector},${TEXT_ONLY_SELECTOR}`) != null;
    }
    // Атрибуты самого поля ввода или кода переводим, а вот лежащие внутри «только-кода» или блокирующего контейнера — нет.
    attrSkipped(el) {
        return el.closest(this.options.blockSelector) != null || el.parentElement?.closest(TEXT_ONLY_SELECTOR) != null;
    }
    // Обход поддерева; пропускаемые части не заходим.
    visit(start, onText, onAttr) {
        if (start.nodeType === Node.TEXT_NODE) {
            if (!this.textSkipped(start))
                onText(start);
            return;
        }
        const isElement = start.nodeType === Node.ELEMENT_NODE;
        if (isElement && this.attrSkipped(start))
            return;
        const doc = start.ownerDocument ?? start;
        const walker = doc.createTreeWalker(start, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
            acceptNode: (node) => (this.walkable(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
        });
        const visitAttrs = (el) => {
            for (const name of this.options.attributes)
                if (el.hasAttribute(name))
                    onAttr(el, name);
        };
        if (isElement)
            visitAttrs(start);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.nodeType === Node.TEXT_NODE)
                onText(node);
            else
                visitAttrs(node);
        }
    }
    // Предки внутри обхода уже проверены, поэтому смотрим только сам узел и ближайший «только-код».
    walkable(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
            const el = node;
            return !el.matches(this.options.blockSelector) && el.parentElement?.closest(TEXT_ONLY_SELECTOR) == null;
        }
        return node.parentElement?.closest(TEXT_ONLY_SELECTOR) == null;
    }
    // Общая часть для текста и атрибута: что показать вместо current. Null — менять нечего.
    target(current, saved) {
        if (saved && current === saved.applied)
            return null; // это наша же запись
        if (!this.options.translator.hasSource(current))
            return null;
        const translated = this.options.translator.translate(current);
        if (translated === undefined) {
            this.options.onMissing(current.trim());
            return null;
        }
        // Шаблон мог перевести лишь часть («{a} · {b}», где {b} неизвестно): применяем, но сообщаем о пропуске.
        if (this.options.translator.hasSource(translated))
            this.options.onMissing(current.trim());
        return { original: current, applied: translated };
    }
    translateText(node) {
        const next = this.target(node.data, this.texts.get(node));
        if (!next)
            return;
        this.texts.set(node, next);
        node.data = next.applied;
    }
    translateAttr(el, name) {
        const saved = this.attrs.get(el)?.get(name);
        const next = this.target(el.getAttribute(name) ?? '', saved);
        if (!next)
            return;
        let perElement = this.attrs.get(el);
        if (!perElement)
            this.attrs.set(el, (perElement = new Map()));
        perElement.set(name, next);
        el.setAttribute(name, next.applied);
    }
    // Приложение успело само поменять текст — его новое значение не затираем.
    restoreText(node) {
        const saved = this.texts.get(node);
        if (saved && node.data === saved.applied)
            node.data = saved.original;
        this.texts.delete(node);
    }
    restoreAttr(el, name) {
        const saved = this.attrs.get(el)?.get(name);
        if (saved && el.getAttribute(name) === saved.applied)
            el.setAttribute(name, saved.original);
        this.attrs.get(el)?.delete(name);
    }
}
