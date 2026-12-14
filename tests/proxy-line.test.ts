import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProbeInput, parseProxyLineInput } from '../src/app-input.ts';
import { ProfileError } from '../src/errors.ts';
import { parseProxy } from '../src/proxy.ts';
import { splitProxyLine, trimProxyField } from '../src/proxy-line.ts';

/** Спецификация: tests/spec/proxy-line.md */

const NO_CREDS = { username: '', password: '' };

test('адрес:порт', () => {
  assert.deepEqual(splitProxyLine('1.2.3.4:1080'), { host: '1.2.3.4', port: '1080', ...NO_CREDS });
});

test('адрес:порт:логин:пароль', () => {
  assert.deepEqual(splitProxyLine('proxy.example.com:1080:user:pass'), { host: 'proxy.example.com', port: '1080', username: 'user', password: 'pass' });
});

test('логин:пароль@адрес:порт', () => {
  assert.deepEqual(splitProxyLine('user:pass@1.2.3.4:1080'), { host: '1.2.3.4', port: '1080', username: 'user', password: 'pass' });
});

test('схемы: socks5, socks5h, socks, http, https (без учёта регистра)', () => {
  assert.equal(splitProxyLine('socks5://u:p@1.2.3.4:1080').scheme, 'socks5');
  assert.equal(splitProxyLine('SOCKS5H://1.2.3.4:1080').scheme, 'socks5');
  assert.equal(splitProxyLine('socks://1.2.3.4:1080').scheme, 'socks5');
  assert.equal(splitProxyLine('http://1.2.3.4:8080').scheme, 'http');
  assert.equal(splitProxyLine('https://1.2.3.4:8080').scheme, 'http');
  assert.equal('scheme' in splitProxyLine('1.2.3.4:8080'), false);
  assert.deepEqual(splitProxyLine('socks5://user:pass@1.2.3.4:1080'), { scheme: 'socks5', host: '1.2.3.4', port: '1080', username: 'user', password: 'pass' });
});

test('пароль с двоеточием внутри: всё после третьего двоеточия', () => {
  assert.equal(splitProxyLine('1.2.3.4:1080:user:pa:ss:word').password, 'pa:ss:word');
  assert.equal(splitProxyLine('user:pa:ss@1.2.3.4:1080').password, 'pa:ss');
  assert.equal(splitProxyLine('user:pa:ss@1.2.3.4:1080').username, 'user');
});

test('пароль с @ внутри: адрес — после последнего @', () => {
  const r = splitProxyLine('user:p@ss@1.2.3.4:1080');
  assert.deepEqual([r.host, r.port, r.username, r.password], ['1.2.3.4', '1080', 'user', 'p@ss']);
});

test('IPv6 в скобках не ломается', () => {
  assert.deepEqual(splitProxyLine('[2001:db8::1]:1080'), { host: '[2001:db8::1]', port: '1080', ...NO_CREDS });
  const r = splitProxyLine('[2001:db8::1]:1080:user:pa:ss');
  assert.deepEqual([r.host, r.port, r.username, r.password], ['[2001:db8::1]', '1080', 'user', 'pa:ss']);
  assert.equal(splitProxyLine('socks5://u:p@[::1]:1080').host, '[::1]');
});

test('пробелы и двоеточия по краям убираются, середина пароля — нет', () => {
  assert.deepEqual(splitProxyLine('  1.2.3.4:1080:  '), { host: '1.2.3.4', port: '1080', ...NO_CREDS });
  assert.deepEqual(splitProxyLine(':1.2.3.4:1080:'), { host: '1.2.3.4', port: '1080', ...NO_CREDS });
  assert.deepEqual(splitProxyLine(' http://  user : pa ss @ 1.2.3.4 : 8080 '), { scheme: 'http', host: '1.2.3.4', port: '8080', username: 'user', password: 'pa ss' });
});

test('trimProxyField: только края', () => {
  assert.equal(trimProxyField(' :: a:b c :  '), 'a:b c');
  assert.equal(trimProxyField(':::'), '');
  assert.equal(trimProxyField('abc'), 'abc');
});

const GARBAGE: Array<[string, string]> = [
  ['', 'proxy-empty'],
  ['   ', 'proxy-empty'],
  ['ftp://1.2.3.4:21', 'proxy-scheme'],
  ['1.2.3.4', 'proxy-port'],
  ['1.2.3.4:', 'proxy-port'],
  ['1.2.3.4:abc', 'proxy-port'],
  ['1.2.3.4:70000', 'proxy-port'],
  ['1.2.3.4:0', 'proxy-port'],
  [':1080', 'proxy-host'],
  ['user:pass@:1080', 'proxy-host'],
  ['bad host!:1080', 'proxy-host'],
  ['1.2.3.4:1080:user', 'proxy-format'],
  ['2001:db8::1', 'proxy-format'],
  ['2001:db8::1:1080:u:p', 'proxy-format'],
  ['[2001:db8::1]', 'proxy-port'],
  ['1.2.3.4:1080/path', 'proxy-port'],
  ['a'.repeat(2000), 'proxy-format'],
  ['1.2.3.4:1080:user:pa\u0000ss', 'proxy-credentials'],
];

test('мусор → понятная ошибка ProfileError', () => {
  for (const [line, code] of GARBAGE) {
    assert.throws(() => splitProxyLine(line), (error: unknown) => {
      assert.ok(error instanceof ProfileError, `${line.slice(0, 20)}: не ProfileError`);
      assert.equal(error.code, code, `${line.slice(0, 20)}: код ${error.code}`);
      assert.ok(error.message.length > 5);
      return true;
    });
  }
});

test('тексты ошибок не содержат пароль, логин и строку', () => {
  const lines = ['ftp://Us3r:S3cretPass@1.2.3.4:21', 'Us3r:S3cretPass@1.2.3.4:99999', 'Us3r:S3cretPass@bad host:1080', '1.2.3.4:1080:Us3r', 'Us3r:S3cretPass@:80', '1.2.3.4:1080:Us3r:S3cret\u0001Pass'];
  for (const line of lines) {
    try {
      splitProxyLine(line);
      assert.fail('ошибки не было');
    } catch (error) {
      assert.ok(error instanceof ProfileError);
      assert.ok(!error.message.includes('S3cretPass') && !error.message.includes('S3cret') && !error.message.includes('Us3r'), error.message);
    }
  }
});

test('не-строка → ошибка, а не падение', () => {
  assert.throws(() => splitProxyLine(undefined as never), ProfileError);
  assert.throws(() => splitProxyLine(42 as never), ProfileError);
});

test('результат разбора принимает parseProxy через сервер', () => {
  const r = splitProxyLine('socks5://user:pa:ss@1.2.3.4:1080');
  const input = parseProbeInput({ scheme: r.scheme, host: r.host, port: r.port, username: r.username, password: r.password });
  const parsed = parseProxy(input.proxyUrl);
  assert.equal(parsed.password, 'pa:ss');
  assert.equal(parsed.host, '1.2.3.4');
});

test('сервер: края логина/пароля/адреса/порта чистятся, середина пароля нет', () => {
  const input = parseProbeInput({ scheme: 'socks5', host: ' 1.2.3.4: ', port: ' 1080: ', username: ':user ', password: ' pa:ss: ' });
  const parsed = parseProxy(input.proxyUrl);
  assert.deepEqual([parsed.host, parsed.port, parsed.username, parsed.password], ['1.2.3.4', 1080, 'user', 'pa:ss']);
});

test('сервер: порт-число и пароль только из пробелов/двоеточий', () => {
  const input = parseProbeInput({ scheme: 'http', host: '1.2.3.4', port: 8080, username: 'u', password: ' : ' });
  assert.equal(parseProxy(input.proxyUrl).password, undefined);
});

test('сервер: ошибки не содержат пароль', () => {
  assert.throws(() => parseProbeInput({ scheme: 'http', host: 'bad host', port: '1', username: 'u', password: 'S3cretPass' }), (error: unknown) => {
    assert.ok(error instanceof ProfileError);
    assert.ok(!error.message.includes('S3cretPass'));
    return true;
  });
});

test('тело запроса разбора: нужна строка line, лишние поля и не-строка — bad-input', () => {
  assert.equal(parseProxyLineInput({ line: 'u:p@1.2.3.4:1080' }).username, 'u');
  for (const body of [{}, { line: '' }, { line: 5 }, { line: 'a', extra: 1 }, null, [], 'x', { line: 'a'.repeat(1025) }]) {
    assert.throws(() => parseProxyLineInput(body), (error: unknown) => error instanceof ProfileError && error.code === 'bad-input', JSON.stringify(body)?.slice(0, 30));
  }
});
