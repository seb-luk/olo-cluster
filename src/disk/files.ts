import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssetSource } from '../types.js';

/** Whether an error of the file system has one of these codes. */
export const hasCode = (error: unknown, ...codes: readonly string[]): boolean =>
  codes.includes((error as { code?: string } | null)?.code ?? '');

/**
 * Works on all items, but not on all at once, because a process can open only some hundred files.
 * After a failure, it starts nothing new, and throws when the rest has ended.
 */
export async function mapAll<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length && errors.length === 0) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index] as T);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, items.length) }, run));
  if (errors.length > 0) {
    throw errors[0];
  }
  return results;
}

/** The names in a folder, without hidden ones. A folder that doesn't exist is empty. */
export async function listOnce(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).filter((name) => !name.startsWith('.')).sort();
  } catch (error) {
    // No cluster can have an id that is too long for a folder.
    if (hasCode(error, 'ENOENT', 'ENOTDIR', 'ENAMETOOLONG')) {
      return [];
    }
    throw error;
  }
}

const maxListings = 100;

/**
 * The names in a folder at one moment.
 *
 * While a file is renamed, a list may contain neither its old nor its new name. So it lists until nothing changes.
 */
export async function list(folder: string): Promise<string[]> {
  let names = await listOnce(folder);
  for (let count = 0; count < maxListings; count += 1) {
    const again = await listOnce(folder);
    if (again.join('\n') === names.join('\n')) {
      return names;
    }
    names = again;
  }
  throw new Error('The files of a cluster changed too often while they were read.');
}

/** Deletes a file that may be gone already. */
export const removeFile = async (path: string): Promise<void> => {
  await unlink(path).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) {
      throw error;
    }
  });
};

const maxAge = 24 * 60 * 60 * 1000;

/** The folder for files that aren't complete yet. It is beside the clusters, so that a rename can move a file there. */
export class TemporaryFiles {
  readonly folder: string;

  constructor(directory: string) {
    this.folder = join(directory, '.temporary');
  }

  /** Writes a new file and returns its path. If that fails, nothing is left. */
  async write(content: string | AssetSource): Promise<string> {
    const path = join(this.folder, randomUUID());
    const reader = typeof content === 'string' ? undefined : content.open().getReader();
    await mkdir(this.folder, { recursive: true });
    const file = await open(path, 'wx');
    try {
      if (reader) {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          await file.writeFile(part.value as Uint8Array);
        }
      } else {
        await file.writeFile(content as string);
      }
      // Otherwise the file could have its name, but no content, after a power failure.
      await file.sync();
      await file.close();
    } catch (error) {
      await file.close().catch(() => undefined);
      await removeFile(path);
      throw error;
    }
    return path;
  }

  /** Deletes what a process has left that stopped while it was writing. */
  async clean(): Promise<void> {
    await mapAll(await listOnce(this.folder), async (name) => {
      const path = join(this.folder, name);
      const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: Number.POSITIVE_INFINITY }));
      if (mtimeMs < Date.now() - maxAge) {
        await rm(path, { force: true });
      }
    });
  }
}

/** Gives a complete file its place. */
export const moveFile = rename;
