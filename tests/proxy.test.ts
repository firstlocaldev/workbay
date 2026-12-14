import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProxy } from '../src/proxy.ts';
import { ProfileError } from '../src/errors.ts';

test('socks5 с логином и паролем', () => {
  const p = parseProxy('socks5://user:pa55@proxy.example.com:1080');
  assert.deepEqual(p, { scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: 'user', password: 'pa55' });
});

test('http без логина', () => {
  const p = parseProxy('http://1.2.3.4:8080');
  assert.equal(p.scheme, 'http');
  assert.equal(p.host, '1.2.3.4');
  assert.equal(p.port, 8080);
  assert.equal(p.username, undefined);
  assert.equal(p.password, undefined);
});

test('граничные порты 1 и 65535 принимаются', () => {
  assert.equal(parseProxy('socks5://h.ru:1').port, 1);
  assert.equal(parseProxy('socks5://h.ru:65535').port, 65535);
});

test('спецсимволы в пароле через %-кодирование принимаются как данные', () => {
  const p = parseProxy('socks5://us%40er:p%22a%26s%3Bs%7C%20w@h.ru:1080');
  assert.equal(p.username, 'us@er');
  assert.equal(p.password, 'p"a&s;s| w');
});

test('IPv6 в скобках', () => {
  assert.equal(parseProxy('socks5://[2001:db8::1]:1080').host, '2001:db8::1');
});

const BAD: Array<[string, RegExp]> = [
  ['socks5://h.ru:0', /порт/i],
  ['socks5://h.ru:70000', /порт/i],
  ['socks5://h.ru:65536', /порт/i],
  ['socks5://h.ru:abc', /порт|адрес/i],
  ['socks5://h.ru', /порт|адрес/i],
  ['socks5://:1080', /хост|адрес/i],
  ['ftp://h.ru:21', /socks5|http/i],
  ['h.ru:1080', /socks5|http/i],
  ['', /пуст|socks5|http/i],
  ['socks5://h .ru:1080', /хост|адрес/i],
  ['socks5://h.ru;calc:1080', /хост|адрес/i],
  ['socks5://h.ru:1080\ncalc', /адрес|хост|порт/i],
  ['socks5://us%0Aer:p@h.ru:1080', /символ/i],
  ['socks5://u:p%00@h.ru:1080', /символ/i],
  ['socks5://-h.ru:1080', /хост|адрес/i],
];
for (const [input, re] of BAD) {
  test(`отказ с понятным текстом: ${JSON.stringify(input)}`, () => {
    assert.throws(
      () => parseProxy(input),
      (e: unknown) => e instanceof ProfileError && re.test(e.message) && /[а-яё]/i.test(e.message),
    );
  });
}

test('пароль не попадает в текст ошибки', () => {
  try {
    parseProxy('socks5://u:SuperSecret123@h.ru:0');
    assert.fail('должна быть ошибка');
  } catch (e) {
    assert.ok(e instanceof ProfileError);
    assert.ok(!e.message.includes('SuperSecret123'));
  }
});
