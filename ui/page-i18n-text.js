// Словарь «исходная строка → перевод» и поиск перевода для одного куска текста. DOM тут не нужен.
/** Длиннее — не трогаем (это уже не подпись интерфейса, а чей-то текст). */
export const MAX_TEXT = 2000;
/** Шаблоны ищем только в коротком тексте (подпись интерфейса, а не абзац). */
export const MAX_TEMPLATE_TEXT = 400;
export const MAX_PLACEHOLDERS = 4;
/** Перевод значения шаблона внутри шаблона глубже этого не идёт. */
const MAX_DEPTH = 3;
const PLACEHOLDER = /\{(\w+)\}/g;
/** Общий ключ для словаря и страницы: пробелы и переводы строк схлопнуты, края обрезаны. */
export function normalizeKey(text) {
    return text.replace(/\s+/g, ' ').trim();
}
// «Осталось {n} мин» → куски текста и имена значений. Null — запись не годится как шаблон.
function compileTemplate(key, target) {
    const names = [];
    const literals = [];
    let last = 0;
    for (const match of key.matchAll(PLACEHOLDER)) {
        literals.push(key.slice(last, match.index));
        names.push(match[1]);
        last = match.index + match[0].length;
    }
    literals.push(key.slice(last));
    if (names.length === 0 || names.length > MAX_PLACEHOLDERS)
        return null;
    // Два значения подряд без текста между ними (или шаблон из одних значений) совпали бы с чем угодно.
    const inner = literals.slice(1, -1);
    if (inner.some((part) => part.length === 0))
        return null;
    const literalLength = literals.reduce((sum, part) => sum + part.length, 0);
    if (literalLength === 0)
        return null;
    return { literalLength, literals, names, target };
}
export class Translator {
    // Map, а не объект: ключи «__proto__» и «constructor» не должны задевать прототип.
    exact = new Map();
    templates = [];
    sourcePattern;
    constructor(dict, sourcePattern) {
        this.sourcePattern = sourcePattern;
        for (const [rawKey, value] of Object.entries(dict)) {
            if (typeof value !== 'string' || value.trim() === '')
                continue; // пусто = ещё не переведено
            const key = normalizeKey(rawKey);
            if (!key)
                continue;
            const template = compileTemplate(key, value);
            if (template)
                this.templates.push(template);
            else
                this.exact.set(key, value);
        }
        this.templates.sort((a, b) => b.literalLength - a.literalLength);
    }
    /** Есть ли в тексте буквы исходного языка (иначе переводить нечего). */
    hasSource(text) {
        return this.sourcePattern.test(text);
    }
    /** Перевод куска текста с сохранением пробелов по краям; undefined — в словаре нет. */
    translate(raw) {
        const key = normalizeKey(raw);
        if (!key || key.length > MAX_TEXT)
            return undefined;
        const found = this.lookup(key, 0);
        if (found === undefined)
            return undefined;
        return raw.slice(0, raw.length - raw.trimStart().length) + found + raw.slice(raw.trimEnd().length);
    }
    lookup(key, depth) {
        const exact = this.exact.get(key);
        if (exact !== undefined)
            return exact;
        if (key.length > MAX_TEMPLATE_TEXT)
            return undefined;
        let partial;
        for (const template of this.templates) {
            const captured = matchTemplate(template, key);
            if (!captured)
                continue;
            const values = new Map();
            template.names.forEach((name, i) => {
                if (!values.has(name))
                    values.set(name, this.translateValue(captured[i], depth));
            });
            const result = template.target.replace(PLACEHOLDER, (whole, name) => values.get(name) ?? whole);
            if (!this.hasSource(result))
                return result;
            // Общий шаблон («{a} · {b}») мог разрезать текст не там: пробуем следующие, лучшим из неполных берём первый.
            partial ??= result;
        }
        return partial;
    }
    // Значение из шаблона тоже может быть подписью из словаря («Сейчас: {x}» + «загружен»).
    translateValue(value, depth) {
        if (depth >= MAX_DEPTH || !this.hasSource(value))
            return value;
        return this.lookup(normalizeKey(value), depth + 1) ?? value;
    }
}
// Ищем постоянные куски по порядку: первый — в начале, последний — в конце, средние — по первому вхождению.
// Без регулярных выражений: стоимость линейная, «взрыва» перебора на длинном тексте не бывает.
function matchTemplate(template, text) {
    const { literals } = template;
    const first = literals[0];
    const last = literals[literals.length - 1];
    if (!text.startsWith(first) || !text.endsWith(last))
        return null;
    const end = text.length - last.length;
    let cursor = first.length;
    const values = [];
    for (let i = 1; i < literals.length - 1; i++) {
        const at = text.indexOf(literals[i], cursor + 1); // значение не бывает пустым
        if (at < 0 || at + literals[i].length > end)
            return null;
        values.push(text.slice(cursor, at));
        cursor = at + literals[i].length;
    }
    if (end - cursor < 1)
        return null;
    values.push(text.slice(cursor, end));
    return values;
}
