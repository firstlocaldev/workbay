import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ProfileError } from '../src/errors.ts';
import { parseProxy } from '../src/proxy.ts';
import { promptProxy, type ProxyPromptIo } from '../src/proxy-prompt.ts';
import { readHiddenLine, type HiddenInputSource } from '../src/console-input.ts';

/** Подменный диалог: ответы по очереди; запоминает вопросы, вывод и какие вопросы были «секретными». */
function fakeIo(answers: string[]) {
  const queue = [...answers];
  const log = { questions: [] as string[], secrets: [] as string[], printed: [] as string[] };
  const next = (question: string): string => {
    log.questions.push(question);
    const answer = queue.shift();
    if (answer === undefined) throw new ProfileError('test-eof', 'нет ответа');
    return answer;
  };
  const io: ProxyPromptIo = {
    ask: async (question) => next(question),
    askSecret: async (question) => {
      log.secrets.push(question);
      return next(question);
    },
    print: (line) => log.printed.push(line),
  };
  return { io, log };
}

test('SOCKS5 с логином, паролем и UDP: адрес собирается и разбирается parseProxy', async () => {
  const { io, log } = fakeIo(['1', 'proxy.example.com', '1080', 'workbay', 'p@ss:w/ord%', 'да']);
  const choice = await promptProxy(io);
  assert.equal(choice.proxyUdp, true);
  assert.deepEqual(parseProxy(choice.proxyUrl), { scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: 'workbay', password: 'p@ss:w/ord%' });
  assert.equal(log.secrets.length, 1, 'только пароль спрашивается скрытно');
  assert.ok(!log.printed.join('\n').includes('p@ss'));
});

test('HTTP без логина: пароль и UDP не спрашиваются', async () => {
  const { io, log } = fakeIo(['2', '203.0.113.7', '8080', '']);
  const choice = await promptProxy(io);
  assert.deepEqual(parseProxy(choice.proxyUrl), { scheme: 'http', host: '203.0.113.7', port: 8080 });
  assert.equal(choice.proxyUdp, false);
  assert.equal(log.questions.length, 4);
  assert.equal(log.secrets.length, 0);
});

test('HTTP: UDP всегда нет, SOCKS5: по умолчанию (Enter) нет', async () => {
  assert.equal((await promptProxy(fakeIo(['http', 'h.example.com', '80', 'u', 'p']).io)).proxyUdp, false);
  assert.equal((await promptProxy(fakeIo(['1', 'h.example.com', '80', '', '']).io)).proxyUdp, false);
});

test('неверный тип прокси: сообщение, вопрос повторяется', async () => {
  const { io, log } = fakeIo(['3', '1', 'proxy.example.com', '1080', '', '']);
  const choice = await promptProxy(io);
  assert.equal(parseProxy(choice.proxyUrl).scheme, 'socks5');
  assert.equal(log.printed.length, 1);
  assert.match(log.printed[0]!, /1.*SOCKS5.*2.*HTTP/);
});

test('неверный адрес: ссылка, пробелы, порт и путь внутри, чужой логин — отказ с сообщением и повтор', async () => {
  for (const bad of ['socks5://h.example.com', 'bad host!', '203.0.113.7:1080', 'a@b.example.com', 'h.example.com/x', '', '-bad.example.com']) {
    const { io, log } = fakeIo(['1', bad, 'proxy.example.com', '1080', '', '']);
    const choice = await promptProxy(io);
    assert.equal(parseProxy(choice.proxyUrl).host, 'proxy.example.com', bad);
    assert.equal(log.printed.length, 1, bad);
  }
});

test('неверный порт: не число, 0, больше 65535, отрицательный, с хвостом — отказ с сообщением и повтор', async () => {
  for (const bad of ['abc', '0', '70000', '-1', '80/', '1e3', '', '12345678']) {
    const { io, log } = fakeIo(['1', 'proxy.example.com', bad, '1080', '', '']);
    const choice = await promptProxy(io);
    assert.equal(parseProxy(choice.proxyUrl).port, 1080, bad);
    assert.equal(log.printed.length, 1, bad);
  }
});

test('ответ про UDP: непонятное — повтор', async () => {
  const { io, log } = fakeIo(['1', 'proxy.example.com', '1080', '', 'может быть', 'да']);
  assert.equal((await promptProxy(io)).proxyUdp, true);
  assert.equal(log.printed.length, 1);
});

test('адрес IPv6 в скобках принимается', async () => {
  const ok = await promptProxy(fakeIo(['1', '[2001:db8::1]', '1080', '', '']).io);
  assert.equal(parseProxy(ok.proxyUrl).host, '2001:db8::1');
});

test('слишком много неверных ответов — остановка, а не бесконечный цикл', async () => {
  const { io } = fakeIo(Array.from({ length: 20 }, () => 'x'));
  await assert.rejects(promptProxy(io), (e: unknown) => e instanceof ProfileError && e.code === 'proxy-input');
});

test('пароль с управляющими символами отвергается, пароль нигде не печатается', async () => {
  const { io, log } = fakeIo(['1', 'h.example.com', '1', 'user', 'bad\u0007pass', 'GoodPass', '']);
  const choice = await promptProxy(io);
  assert.equal(parseProxy(choice.proxyUrl).password, 'GoodPass');
  const everything = [...log.printed, ...log.questions.filter((q) => !log.secrets.includes(q))].join('\n');
  assert.ok(!everything.includes('bad') && !everything.includes('GoodPass'));
});

// ---- скрытый ввод ----

class FakeStdin extends EventEmitter implements HiddenInputSource {
  isTTY: boolean | undefined = true;
  raw = false;
  paused = true;
  setRawMode(mode: boolean): this {
    this.raw = mode;
    return this;
  }
  resume(): this {
    this.paused = false;
    return this;
  }
  pause(): this {
    this.paused = true;
    return this;
  }
}

function hiddenSession(chunks: string[]) {
  const stdin = new FakeStdin();
  const written: string[] = [];
  const promise = readHiddenLine(stdin, { write: (text) => written.push(text) }, 'Пароль: ');
  assert.equal(stdin.raw, true, 'сырой режим включён');
  for (const chunk of chunks) stdin.emit('data', Buffer.from(chunk, 'utf8'));
  return { stdin, written, promise };
}

test('скрытый ввод: эха нет, Backspace стирает, Enter завершает и возвращает консоль в обычный режим', async () => {
  const { stdin, written, promise } = hiddenSession(['s', 'e', 'c', 'x', '\u007f', 'ret', '\r']);
  assert.equal(await promise, 'secret');
  assert.deepEqual(written, ['Пароль: ', '\n'], 'набранное не выводится');
  assert.equal(stdin.raw, false);
  assert.equal(stdin.paused, true);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('скрытый ввод: вставка одним куском, кириллица, управляющие символы и стрелки не попадают в пароль', async () => {
  const { promise } = hiddenSession(['пар\u001b[Aоль\u0001\u0007x\n']);
  assert.equal(await promise, 'парольx');
  const second = hiddenSession(['пароль🔑', '\u007f', '!\r\n']);
  assert.equal(await second.promise, 'пароль!');
});

test('скрытый ввод: Ctrl+C отменяет и возвращает консоль', async () => {
  const { stdin, promise } = hiddenSession(['abc', '\u0003']);
  await assert.rejects(promise, (e: unknown) => e instanceof ProfileError && e.code === 'cancelled');
  assert.equal(stdin.raw, false);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('скрытый ввод: без консоли (труба, файл) — отказ с подсказкой про переменную', async () => {
  const stdin = new FakeStdin();
  stdin.isTTY = undefined;
  await assert.rejects(
    readHiddenLine(stdin, { write: () => undefined }, 'Пароль: '),
    (e: unknown) => e instanceof ProfileError && e.code === 'no-console' && /WORKBAY_PROXY_URL/.test(e.message),
  );
  assert.equal(stdin.raw, false);
});
