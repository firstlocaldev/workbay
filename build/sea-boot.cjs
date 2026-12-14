// Загрузчик Workbay.exe (Node SEA). Исходники программы лежат внутри exe как вложения «src/<имя>.ts» (типы уже вырезаны сборкой),
// страница окна — «ui/<имя>». Здесь они подключаются как обычные модули по адресу workbay-sea:///… — на диск ничего не распаковывается.
'use strict';
const sea = require('node:sea');
const { registerHooks } = require('node:module');

const PREFIX = 'workbay-sea:///';
const ENTRY = 'src/exe-main.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL;
    const fromBundle = typeof parent === 'string' && parent.startsWith(PREFIX);
    if (specifier.startsWith(PREFIX) || (fromBundle && (specifier.startsWith('./') || specifier.startsWith('../')))) {
      return { url: new URL(specifier, parent || PREFIX).href, format: 'module', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(PREFIX)) {
      return { format: 'module', source: sea.getAsset(url.slice(PREFIX.length), 'utf8'), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

import(PREFIX + ENTRY).catch((error) => {
  console.error('Workbay не запустился:', error && error.message ? error.message : error);
  process.exit(1);
});
