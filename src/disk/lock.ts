import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { hasCode, removeFile } from './files.js';

/** Times in milliseconds. */
export interface LockTimes {
  /** How long a lock may stay the same if its process doesn't run any more. */
  readonly dead: number;
  /** The same if that can't be told, because the process may be on another computer. */
  readonly unknown: number;
  /** When to give up. */
  readonly timeout: number;
}

const defaultTimes: LockTimes = { dead: 5_000, unknown: 60_000, timeout: 120_000 };

const lockName = '.lock';

/** Whether the process of a lock has ended. Its number may belong to another one by now, so it isn't certain. */
const isDead = (content: string): boolean => {
  // It writes its name right after it has created the lock, wherever it runs, so it stopped in between.
  if (content === '') {
    return true;
  }
  const [, pid, host] = content.split(' ');
  if (host !== hostname() || Number(pid) === process.pid) {
    // This process waits in a queue for its own locks, so one with its number is from an earlier process.
    return host === hostname();
  }
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
};

const read = (path: string): Promise<string | undefined> =>
  readFile(path, 'utf8').catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  });

/** Takes away a lock that nobody holds any more, unless somebody else has done that and locked again. */
const breakLock = async (path: string, content: string): Promise<void> => {
  const aside = `${path}-${randomUUID()}`;
  try {
    await rename(path, aside);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return;
    }
    throw error;
  }
  if ((await read(aside)) !== content) {
    await link(aside, path).catch(() => undefined);
  }
  await removeFile(aside);
};

const acquire = async (folder: string, content: string, times: LockTimes): Promise<void> => {
  const path = join(folder, lockName);
  const start = performance.now();
  let seen: { readonly content: string; readonly since: number } | undefined;
  for (;;) {
    try {
      await mkdir(folder, { recursive: true });
      await writeFile(path, content, { flag: 'wx' });
      return;
    } catch (error) {
      // Without the folder, somebody else has just deleted it because it was empty.
      if (!hasCode(error, 'EEXIST', 'ENOENT')) {
        throw error;
      }
    }
    // It measures how long a lock stays the same, because the clocks of two computers can differ.
    const current = await read(path);
    const now = performance.now();
    if (current === undefined) {
      // It is free again, so there is no reason to wait.
      seen = undefined;
      if (now - start <= times.timeout) {
        continue;
      }
    } else if (current !== seen?.content) {
      seen = { content: current, since: now };
    } else if (now - seen.since > (isDead(current) ? times.dead : times.unknown)) {
      await breakLock(path, current);
      seen = undefined;
      continue;
    }
    if (now - start > times.timeout) {
      throw new Error('A cluster on disk is locked by another process.');
    }
    await wait(5 + Math.random() * 20);
  }
};

/** The last one that waits for each folder in this process. */
const queues = new Map<string, Promise<unknown>>();

/** Locks folders below a directory, so that only one process at a time renames files there. */
export class Locks {
  readonly #directory: string;
  readonly #times: LockTimes;

  constructor(directory: string, times: Partial<LockTimes> = {}) {
    this.#directory = directory;
    this.#times = { ...defaultTimes, ...times };
  }

  /** Does some work while a folder is locked. It creates the folder, and deletes it if it is empty at the end. */
  async run<T>(folder: string, work: () => Promise<T>): Promise<T> {
    const before = queues.get(folder);
    const result = (async () => {
      await before?.catch(() => undefined);
      const content = `${randomUUID()} ${process.pid} ${hostname()}`;
      await acquire(folder, content, this.#times);
      try {
        return await work();
      } finally {
        const path = join(folder, lockName);
        // If this took so long that somebody else has broken the lock, the present one isn't ours.
        if ((await read(path)) === content) {
          await removeFile(path);
        }
        await this.#removeEmpty(folder);
      }
    })();
    queues.set(folder, result);
    try {
      return await result;
    } finally {
      if (queues.get(folder) === result) {
        queues.delete(folder);
      }
    }
  }

  /** Locks several folders. Always in the same order, so that two processes don't wait for each other. */
  runAll<T>(folders: readonly string[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = [...new Set(folders)].sort();
    return first === undefined ? work() : this.run(first, () => this.runAll(rest, work));
  }

  async #removeEmpty(folder: string): Promise<void> {
    for (let path = folder; relative(this.#directory, path) !== ''; path = dirname(path)) {
      try {
        await rmdir(path);
      } catch {
        // It isn't empty, or somebody else was faster.
        return;
      }
    }
  }
}
