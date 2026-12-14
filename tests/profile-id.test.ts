import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { generateProfileId, isValidProfileId } from '../src/profile-id.ts';
import { profilePaths } from '../src/paths.ts';
import { ProfileError } from '../src/errors.ts';

test('сгенерированный id подходит под [a-z0-9-]{1,32}', () => {
  for (let i = 0; i < 200; i++) {
    const id = generateProfileId();
    assert.match(id, /^[a-z0-9-]{1,32}$/);
    assert.ok(isValidProfileId(id));
  }
});

test('id не повторяются на 1000 генераций', () => {
  const ids = new Set(Array.from({ length: 1000 }, () => generateProfileId()));
  assert.equal(ids.size, 1000);
});

test('плохие id отвергаются', () => {
  for (const bad of ['', 'A', 'a b', '..\\..\\x', '../x', 'a/b', 'a'.repeat(33), 'ё', 'a\n', '-rf', 'x;y', 'a.b']) {
    assert.equal(isValidProfileId(bad), false, `должен быть отвергнут: ${JSON.stringify(bad)}`);
  }
});

test('пути строятся только из id и остаются внутри корня', () => {
  const root = path.resolve('C:/workbay-test-root');
  const p = profilePaths(root, 'abc-123');
  assert.equal(p.dir, path.join(root, 'profiles', 'abc-123'));
  assert.equal(p.file, path.join(root, 'profiles', 'abc-123', 'profile.json'));
  assert.equal(p.vmName, 'workbay-abc-123');
  assert.equal(p.gatewayVmName, 'workbay-gw-abc-123');
  assert.equal(p.intnetName, 'workbay-abc-123');
});

test('атака ..\\..\\x в id не даёт выйти из папки', () => {
  const root = path.resolve('C:/workbay-test-root');
  for (const evil of ['..\\..\\x', '../../x', '..', 'a/../../b', 'C:\\Windows']) {
    assert.throws(() => profilePaths(root, evil), ProfileError);
  }
});
