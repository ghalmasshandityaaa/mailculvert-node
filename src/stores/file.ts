import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { textOf } from '../net.js';
import type { Store } from './store.js';

/** How many versions of a document stay on the disk. On a busy machine others can write 8 while one process waits. */
const KEPT = 32;
const LEFT_OVER = 3_600_000;
/** How long Windows may keep a file from us, in milliseconds. */
const PATIENCE = 1000;
/** Only names of our own form are touched: the directory may hold files of others. */
const OURS = /^[0-9a-f]{64}\.(?:\d+\.json|[0-9a-f-]{36}\.tmp)$/;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * On Windows a file that another process is just deleting, or that a virus scanner looks at, answers "access denied" or
 * "sharing violation". That passes within moments; a real lack of permission looks the same and stays.
 */
const isHeld = (error: unknown) =>
  process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(error) ?? '');

/**
 * Files in a directory, for all processes of one machine.
 *
 * Node cannot lock a file, and a lock file of our own would outlive a killed process: to tell a dead owner from a
 * slow one is guesswork, and two processes could take the same old lock over. So there is no lock. Each version of a
 * document is a file of its own, `<sha256 of the key>.<version>.json`, and the highest version is the current one.
 * `link` creates it complete and fails if it exists, so of all writers of a version exactly one wins, and one that is
 * killed at any moment leaves the old version or the new one.
 *
 * Limits: `link` and a directory listing must be exact for every process at once. Local disks do that. Network disks
 * (NFS, SMB) and folders that a program synchronises do not, and some memory cards have no `link` at all.
 */
export function fileStore(directory = '.mailculvert'): Store {
  const root = resolve(directory);
  let isOpen = false;

  /** Highest first. */
  const versions = (name: string): number[] =>
    readdirSync(root)
      .filter((file) => file.startsWith(`${name}.`) && file.endsWith('.json'))
      .map((file) => Number(file.slice(name.length + 1, -5)))
      .filter(Number.isInteger)
      .sort((a, b) => b - a);
  const pathOf = (name: string, version: number) => join(root, `${name}.${version}.json`);

  /** `work` begins anew with a fresh look at the directory while Windows holds a file. */
  const attempt = async <T>(work: () => T): Promise<T> => {
    const end = performance.now() + PATIENCE;
    for (;;) {
      try {
        open();
        return work();
      } catch (error) {
        if (!isHeld(error) || performance.now() > end) {
          // The advice comes before the reason, because a long text is cut.
          const message = `cannot keep the state in ${root}: choose another directory with fileStore('...'), or a database (${textOf(error)})`;
          throw new Error(message, { cause: error });
        }
      }
      await sleep(5 + Math.random() * 45);
    }
  };

  const open = () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (isOpen) return;
    const files = readdirSync(root);
    if (files.every((name) => OURS.test(name))) writeFileSync(join(root, '.gitignore'), '*\n', { mode: 0o600 });
    for (const file of files.filter((name) => OURS.test(name) && name.endsWith('.tmp'))) {
      const { mtimeMs } = statSync(join(root, file), { throwIfNoEntry: false }) ?? {};
      if (mtimeMs !== undefined && Date.now() - mtimeMs > LEFT_OVER) removeQuietly(join(root, file));
    }
    isOpen = true;
  };

  const load = (key: string, name: string) => {
    for (;;) {
      const [version] = versions(name);
      if (version === undefined) return null;
      let text: string;
      try {
        text = readFileSync(pathOf(name, version), 'utf8');
      } catch (error) {
        // Several newer versions came between the two steps.
        if (codeOf(error) === 'ENOENT') continue;
        throw error;
      }
      return { value: valueOf(text, key, version), version };
    }
  };

  const save = (key: string, name: string, value: string, expectedVersion: number): boolean => {
    if ((versions(name)[0] ?? 0) !== expectedVersion) return false;
    const version = expectedVersion + 1;
    const temporary = join(root, `${name}.${randomUUID()}.tmp`);
    try {
      write(temporary, JSON.stringify({ key, version, value }));
      linkSync(temporary, pathOf(name, version));
    } catch (error) {
      // A second name means that the link is there, whatever the answer was: nobody else links this file.
      if (statSync(temporary, { throwIfNoEntry: false })?.nlink !== 2) {
        if (codeOf(error) === 'EEXIST') return false;
        throw error;
      }
    } finally {
      removeQuietly(temporary);
    }
    syncDirectory(root);
    let all: number[];
    try {
      all = versions(name);
    } catch (error) {
      // The document has been saved. Without the code of the error `attempt` does not save it again.
      throw new Error(textOf(error));
    }
    // This process stood still while others went on. Either they built on this version, or its number was free again
    // and nobody will read it. Nothing here tells which, and "somebody was faster" could count a change twice.
    if (all[0]! - version >= KEPT) throw new Error('others were so fast that nobody knows whether this change counted');
    for (const old of all.filter((one) => one <= version - KEPT)) removeQuietly(pathOf(name, old));
    return true;
  };

  return {
    load: async (key) => attempt(() => load(key, nameOf(key))),
    save: async (key, value, expectedVersion) => attempt(() => save(key, nameOf(key), value, expectedVersion)),
  };
}

const nameOf = (key: string) => createHash('sha256').update(key).digest('hex');

/** The error does not repeat the content, as the one of `JSON.parse` does. */
function valueOf(text: string, key: string, version: number): string {
  try {
    const document = JSON.parse(text);
    if (document.key === key && document.version === version && typeof document.value === 'string')
      return document.value;
  } catch {
    // Said below.
  }
  throw new Error('a file is damaged');
}

function write(path: string, text: string): void {
  const file = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** Makes the new name durable. Windows cannot open a directory. */
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const directory = openSync(path, 'r');
  try {
    fsyncSync(directory);
  } catch (error) {
    if (codeOf(error) !== 'EINVAL') throw error;
  } finally {
    closeSync(directory);
  }
}

/** What is not needed any more must not fail what has been done. Windows keeps a file that somebody reads. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // The next save, or the next process an hour later, tries again.
  }
}
