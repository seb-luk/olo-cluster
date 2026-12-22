import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ClusterRef, Element, ElementChange, ElementState } from '../element.js';
import { isValidAt } from '../lifecycle.js';
import type { ElementQuery, QueryState } from '../module.js';
import { toKey } from '../storage-key.js';
import type { AssetData, AssetSource } from '../types.js';
import { hasCode, list, mapAll, moveFile, removeFile, type TemporaryFiles } from './files.js';
import type { Locks } from './lock.js';
import { type FileEntry, formatFile, fromEnding, parseFile, toEnding, toSlot } from './names.js';

/** What the parts of the module share. */
export interface Disk {
  readonly locks: Locks;
  readonly temporary: TemporaryFiles;
  /** The folder of a cluster. */
  toFolder(ref: ClusterRef): string;
  /** Whether a field is a file of its own. Otherwise it is a property, which is stored as JSON. */
  isAsset(cluster: string, field: string): boolean;
}

/** A file with its parsed name. */
interface StoredFile extends FileEntry {
  readonly name: string;
}

const parseFiles = (names: readonly string[]): StoredFile[] =>
  names.flatMap((name) => {
    const entry = parseFile(name);
    return entry ? [{ ...entry, name }] : [];
  });

const isSameSlot = (a: FileEntry, b: FileEntry): boolean => a.field === b.field && a.locale === b.locale;

/**
 * Whether two files are the same element before and after its value was replaced. Both exist for a moment, and stay
 * if the process stops there.
 */
const isSameElement = (a: FileEntry, b: FileEntry): boolean =>
  isSameSlot(a, b) &&
  a.state.stage === b.state.stage &&
  (a.state.stage === 'draft' || (a.state.stage !== 'removed' && a.state.published === b.state.published));

/** The files that were replaced by a newer one. */
const findOutdated = (files: readonly StoredFile[]): StoredFile[] =>
  files.filter((file) => files.some((other) => isSameElement(file, other) && other.revision > file.revision));

const isInState = (state: QueryState, element: ElementState): boolean => {
  if (state === 'all') {
    return true;
  }
  return state === 'latest' ? element.stage !== 'removed' : isValidAt(element, state.at);
};

/**
 * Names an element: its file, and when its content was written. After a draft was deleted, the next one can have the
 * same file name. A rename doesn't change the time.
 */
const toId = async (folder: string, name: string): Promise<{ readonly id: string; readonly size: number }> => {
  const { mtimeNs, size } = await stat(join(folder, name), { bigint: true });
  return { id: `${name} ${mtimeNs}`, size: Number(size) };
};

const openFile = async (folder: string, file: StoredFile, id: string): Promise<ReadableStream<Uint8Array>> => {
  const toStream = async (name: string) => {
    const handle = await open(join(folder, name));
    // It closes the file at the end, and also if the stream is cancelled.
    return Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>;
  };
  let { name } = file;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await toStream(name);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) {
        throw error;
      }
    }
    // A publish has renamed it since it was read. The content has the same time.
    const written = id.split(' ')[1];
    for (const other of parseFiles(await list(folder)).filter((one) => isSameSlot(one, file))) {
      const found = await toId(folder, other.name).catch(() => undefined);
      if (found?.id.split(' ')[1] === written) {
        name = other.name;
      }
    }
  }
  throw new Error('The file of an asset was deleted or replaced after it was read.');
};

type FromQuery = Extract<ElementQuery, { from: unknown }>;

/** Reads elements. A file is opened only if its value is needed, and the content of an asset not at all. */
export async function readElements(disk: Disk, queries: readonly ElementQuery[]): Promise<Element[]> {
  const byRef = new Map<string, FromQuery[]>();
  for (const query of queries) {
    // There are no links here, so nothing points to a cluster.
    if ('from' in query) {
      const ref = toKey(query.from);
      byRef.set(ref, [...(byRef.get(ref) ?? []), query]);
    }
  }

  const readCluster = async (own: readonly FromQuery[]): Promise<Element[]> => {
    const { from } = own[0] as FromQuery;
    const folder = disk.toFolder(from);
    const files = parseFiles(await list(folder));
    const outdated = new Set(findOutdated(files));
    const elements: Element[] = [];
    for (const file of files) {
      const { field, locale, state, revision, ending, name } = file;
      const matching = own.filter(
        (query) =>
          (!query.fields || query.fields.includes(field)) && isInState(query.state, state as unknown as ElementState),
      );
      if (outdated.has(file) || matching.length === 0) {
        continue;
      }
      const { id, size } = await toId(folder, name);
      const needsValue = matching.some(({ locales }) => !locales || locale === undefined || locales.includes(locale));
      let value: unknown;
      if (needsValue && disk.isAsset(from.cluster, field)) {
        const type = fromEnding(ending) ?? 'application/octet-stream';
        value = { type, size, open: () => openFile(folder, file, id) } satisfies AssetData;
      } else if (needsValue) {
        value = JSON.parse(await readFile(join(folder, name), 'utf8'));
      }
      elements.push({ ...state, slot: toSlot(from, file), id, revision, value } as Element);
    }
    return elements;
  };

  const clusters = await mapAll([...byRef.values()], async (own) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await readCluster(own);
      } catch (error) {
        // A file was renamed or deleted after the folder was listed.
        if (attempt === 100 || !hasCode(error, 'ENOENT')) {
          throw error;
        }
      }
    }
  });
  return clusters.flat();
}

/** Whether a change frees the place of a draft or a published value. */
const makesRoom = (change: ElementChange): boolean =>
  change.type === 'delete' || (change.type === 'update' && change.set.stage === 'removed');

/** A change with the complete file of its new value, if it has one. */
interface PreparedChange {
  readonly change: ElementChange;
  readonly file?: string;
  readonly ending?: string;
}

const prepare = async (disk: Disk, change: ElementChange): Promise<PreparedChange> => {
  const { value } = change.type === 'add' ? change.element : change.type === 'update' ? change.set : {};
  if (value === undefined) {
    return { change };
  }
  const { cluster, field } = change.element.slot;
  if (disk.isAsset(cluster, field)) {
    const source = value as AssetSource;
    return { change, file: await disk.temporary.write(source), ending: toEnding(source.type) };
  }
  return { change, file: await disk.temporary.write(JSON.stringify(value)), ending: 'json' };
};

const isPublished = ({ state }: FileEntry): boolean => state.stage === 'public' || state.stage === 'deprecated';

/** Applies changes to one cluster while its folder is locked. Returns the refused ones. */
async function applyChanges(folder: string, changes: readonly PreparedChange[]): Promise<ElementChange[]> {
  let files = parseFiles(await list(folder));
  // The process that replaced a value may have stopped before it deleted the old one.
  for (const outdated of findOutdated(files)) {
    await removeFile(join(folder, outdated.name));
    files = files.filter((file) => file !== outdated);
  }

  const apply = async ({ change, file, ending }: PreparedChange): Promise<boolean> => {
    let current: StoredFile | undefined;
    if (change.type !== 'add') {
      const [name] = change.element.id.split(' ');
      current = files.find((one) => one.name === name);
      if (!current || (await toId(folder, current.name)).id !== change.element.id) {
        return false;
      }
      if (change.type === 'delete') {
        await removeFile(join(folder, current.name));
        files = files.filter((one) => one !== current);
        return true;
      }
    }

    const { slot, stage, published, removed, base, complete } = {
      ...change.element,
      ...(change.type === 'update' && change.set),
    } as ElementState & Pick<Element, 'slot'>;
    let entry: FileEntry = {
      field: slot.field,
      ...(slot.locale !== undefined && { locale: slot.locale }),
      state: { stage, published, removed, base, complete } as FileEntry['state'],
      revision: (current?.revision ?? 0) + 1,
      ending: ending ?? current?.ending ?? '',
    };
    const others = files.filter((one) => one !== current && isSameSlot(one, entry));
    const isTaken =
      stage === 'draft'
        ? others.some((one) => one.state.stage === 'draft')
        : stage !== 'removed' && others.some(isPublished);
    if (isTaken) {
      return false;
    }
    // A rename would replace another file without a warning.
    while (files.some(({ name }) => name === formatFile(entry))) {
      entry = { ...entry, revision: entry.revision + 1 };
    }
    const name = formatFile(entry);
    if (file) {
      await moveFile(file, join(folder, name));
      if (current) {
        await removeFile(join(folder, current.name));
      }
    } else if (current) {
      await moveFile(join(folder, current.name), join(folder, name));
    }
    files = [...files.filter((one) => one !== current), { ...entry, name }];
    return true;
  };

  const refused: ElementChange[] = [];
  // Old values end before new ones take their place. If it is interrupted in between, the next attempt goes on.
  for (const one of [...changes].sort((a, b) => Number(makesRoom(b.change)) - Number(makesRoom(a.change)))) {
    if (!(await apply(one))) {
      refused.push(one.change);
    }
  }
  return refused;
}

/**
 * Applies changes and returns the refused ones.
 *
 * New files are written completely before a folder is locked, so that a lock lasts only for a few renames.
 */
export async function commitElements(disk: Disk, changes: readonly ElementChange[]): Promise<readonly ElementChange[]> {
  const prepared: PreparedChange[] = [];
  try {
    await mapAll([...changes.entries()], async ([index, change]) => {
      prepared[index] = await prepare(disk, change);
    });
    const folders = new Map<string, PreparedChange[]>();
    for (const one of prepared) {
      const folder = disk.toFolder(one.change.element.slot);
      folders.set(folder, [...(folders.get(folder) ?? []), one]);
    }
    const refused = await mapAll([...folders], ([folder, own]) =>
      disk.locks.run(folder, () => applyChanges(folder, own)),
    );
    const all = new Set(refused.flat());
    return changes.filter((change) => all.has(change));
  } finally {
    // Those of refused changes are still there.
    await mapAll(
      prepared.flatMap((one) => one?.file ?? []),
      removeFile,
    );
  }
}
