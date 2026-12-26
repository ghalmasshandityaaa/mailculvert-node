import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';

import { fileStore, Mailculvert, mysqlStore, postgresStore, type Store } from 'mailculvert';

import { open, type Place, shared } from './databases.mts';
import { brevo, BREVO_OK, directory, MESSAGE, vendor } from './support.mts';

const memory: Place = { kind: 'memory', at: '' };
for (const { place, skip } of [{ place: memory, skip: false }, ...shared(directory)]) {
  test(`what every store promises: ${place.kind}`, { skip }, async (t) => {
    // All at once, because two processes can create the table at the same time.
    const opened = Array.from({ length: place.kind === 'memory' ? 1 : 5 }, () => open(place));
    t.after(() => Promise.all(opened.map(({ close }) => close())));
    const stores = opened.map(({ store }) => store);
    assert.deepEqual(
      await Promise.all(stores.map((store) => store.load('a'))),
      stores.map(() => null),
    );
    const race = async (value: string, version: number) => {
      const saves = Array.from({ length: 20 }, (_, i) => stores[i % stores.length]!.save('a', `${value}${i}`, version));
      const results = await Promise.all(saves);
      assert.equal(results.filter(Boolean).length, 1);
      const found = { value: `${value}${results.indexOf(true)}`, version: version + 1 };
      for (const store of stores) assert.deepEqual(await store.load('a'), found);
    };
    await race('first', 0);
    await race('second', 1);
    const [store] = stores as [Store];
    for (const version of [0, 1, 3, 99]) assert.equal(await store.save('a', 'x', version), false);
    assert.equal(await store.save('b', 'x', 1), false, 'there is nothing to replace');
    assert.equal(await store.load('b'), null);

    assert.ok(await store.save('A', 'another key', 0));
    assert.equal((await store.load('a'))!.version, 2);
    const large = `{"é🎉\\u0000'\\"\\\\": "${'x'.repeat(300_000)}"}`;
    assert.ok(await store.save(`account/${'n'.repeat(200)}`, large, 0));
    assert.equal((await store.load(`account/${'n'.repeat(200)}`))!.value, large);
    for (let version = 2; version < 30; version++) assert.ok(await store.save('a', String(version), version));
    assert.deepEqual(await store.load('a'), { value: '29', version: 30 });
  });
}

const isWindows = process.platform === 'win32';
/** Windows has no such modes. */
const hasMode = (path: string, mode: number) => isWindows || (statSync(path).mode & 0o777) === mode;

test('files: only the owner reads them, git does not see them, and old ones go away', async () => {
  const root = join(directory(), 'a', 'b');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const left = (digit: string) => `${digit.repeat(64)}.${randomUUID()}.tmp`;
  const [stale, fresh] = [left('a'), left('b')];
  for (const name of [stale, fresh]) writeFileSync(join(root, name), '');
  utimesSync(join(root, stale), 0, 0);
  const store = fileStore(root);
  for (let version = 0; version < 40; version++) await store.save('key', '1', version);
  const files = readdirSync(root).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 32);
  assert.ok(files.every((name) => /^[0-9a-f]{64}\.\d+\.json$/.test(name) && hasMode(join(root, name), 0o600)));
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '*\n');
  assert.deepEqual(
    readdirSync(root).filter((name) => name.endsWith('.tmp')),
    [fresh],
  );
  const shared = directory();
  writeFileSync(join(shared, 'report.tmp'), '');
  utimesSync(join(shared, 'report.tmp'), 0, 0);
  await fileStore(shared).load('key');
  assert.deepEqual(readdirSync(shared), ['report.tmp']);
  const made = join(directory(), 'made');
  await fileStore(made).load('key');
  assert.ok(hasMode(made, 0o700));
});

test('files: what Windows holds for a moment is tried again, and a link counts once', { skip: !isWindows }, async (t) => {
  const { linkSync, readFileSync, rmSync } = fs;
  t.after(() => Object.assign(fs, { linkSync, readFileSync, rmSync }));
  const held = () => {
    throw Object.assign(new Error('held'), { code: 'EPERM' });
  };
  const once = (name: 'linkSync' | 'readFileSync', first: (...all: any[]) => void) => {
    const usual = fs[name];
    Object.assign(fs, { [name]: (...all: any[]) => (Object.assign(fs, { [name]: usual }), first(...all)) });
  };
  const store = fileStore(directory());
  once('linkSync', held);
  assert.ok(await store.save('key', 'first', 0));
  once('linkSync', (from, to) => (linkSync(from, to), held()));
  assert.ok(await store.save('key', 'second', 1), 'the link is there although the answer was an error');
  once('readFileSync', held);
  assert.deepEqual(await store.load('key'), { value: 'second', version: 2 });
  fs.rmSync = held;
  assert.ok(await store.save('key', 'third', 2), 'the temporary file stays');
});

for (const [when, first] of [
  ['before it creates its version, whose number is free again', 1],
  ['after it created its version, on which the others build', 2],
] as const) {
  test(`files: a process that stands still for many versions does not claim to know: ${when}`, async (t) => {
    const root = directory();
    const [slow, fast] = [fileStore(root), fileStore(root)];
    assert.ok(await slow.save('key', 'first', 0));
    const link = fs.linkSync;
    t.after(() => (fs.linkSync = link));
    const others: Promise<boolean>[] = [];
    fs.linkSync = (from, to) => {
      fs.linkSync = link;
      if (first === 2) link(from, to);
      for (let version = first; version < 40; version++) others.push(fast.save('key', `fast${version}`, version));
      if (first === 1) link(from, to);
    };
    await assert.rejects(slow.save('key', 'slow', 1), /nobody knows whether this change counted/);
    assert.ok((await Promise.all(others)).every(Boolean));
    assert.deepEqual(await slow.load('key'), { value: 'fast39', version: 40 });
    assert.ok(await slow.save('key', 'next', 40));
    assert.equal(readdirSync(root).filter((name) => name.endsWith('.json')).length, 32, 'the old number is gone');
  });
}

test('files: a directory that cannot be used sends nothing and says what to do', async () => {
  const server = await vendor(() => BREVO_OK);
  const base = directory();
  writeFileSync(join(base, 'file'), '');
  const locked = join(base, 'locked');
  mkdirSync(locked);
  // Nobody may create files or directories in it.
  if (isWindows) execFileSync('icacls', [locked, '/deny', '*S-1-1-0:(WD,AD)'], { stdio: 'pipe' });
  else chmodSync(locked, 0o500);
  const roots = [join(base, 'file', 'x'), ...(process.getuid?.() === 0 ? [] : [locked, join(locked, 'x')])];
  for (const root of roots) {
    const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: fileStore(root) });
    await assert.rejects(mailculvert.send(MESSAGE), {
      code: 'store',
      message: /choose another directory with fileStore\('\.\.\.'\), or a database/,
    });
  }
  assert.equal(server.requests.length, 0);
});

test('mysql: a pool that rolls everything back is refused', async () => {
  const store = mysqlStore({ query: async () => [[{ autocommit: 0 }], undefined] });
  await assert.rejects(store.load('key'), /autocommit is off/);
});

test('postgres: a serialization failure means that somebody else was faster', async () => {
  const query = async (text: string) => {
    if (text.startsWith('SELECT')) return { rows: [], rowCount: 0 };
    throw Object.assign(new Error('could not serialize access'), { code: '40001' });
  };
  assert.equal(await postgresStore({ query }).save('key', '1', 1), false);
});

test('files: a damaged file is an error that does not repeat its content', async () => {
  const root = directory();
  const store = fileStore(root);
  await store.save('key', 'x', 0);
  const [name] = readdirSync(root).filter((file) => file.endsWith('.json'));
  for (const text of [
    '',
    'canary',
    '{"key":"other","version":1,"value":"canary"}',
    '{"key":"key","version":2,"value":"canary"}',
  ]) {
    writeFileSync(join(root, name!), text);
    await assert.rejects(
      store.load('key'),
      (error: Error) => /damaged/.test(error.message) && !/canary/.test(error.message),
    );
  }
});
