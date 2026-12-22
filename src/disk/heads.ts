import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ClusterDefinition,
  getIdKeys,
  getKeyValues,
  getStorageKey,
  isSameList,
  sharesKey,
} from '../define-cluster.js';
import type { ClusterRef } from '../element.js';
import type { Head, HeadChange, HeadQuery } from '../module.js';
import { toKey } from '../storage-key.js';
import type { Disk } from './elements.js';
import { hasCode, list, listOnce, mapAll, moveFile, removeFile } from './files.js';
import { decodeName, formatHead, parseHead } from './names.js';

/** What reading and writing heads needs. */
export interface HeadDisk extends Disk {
  readonly directory: string;
  readonly definitions: ReadonlyMap<string, ClusterDefinition>;
  findDefinition(cluster: string): ClusterDefinition;
}

/** A file that exists as soon as there was a head. Without it, all folders would have to be searched for one. */
const getMark = (disk: HeadDisk): string => join(disk.directory, '.home');

const getRevisions = (names: readonly string[]): number[] =>
  names.flatMap((name) => parseHead(name) ?? []).sort((a, b) => a - b);

async function readHead(disk: Disk, ref: ClusterRef): Promise<Head | undefined> {
  const folder = disk.toFolder(ref);
  for (let attempt = 1; ; attempt += 1) {
    // Two may exist for a moment. The newest counts.
    const revision = getRevisions(await list(folder)).at(-1);
    if (revision === undefined) {
      return undefined;
    }
    try {
      const state = JSON.parse(await readFile(join(folder, formatHead(revision)), 'utf8'));
      return { ...state, cluster: ref.cluster, key: ref.key, revision };
    } catch (error) {
      // It was replaced after the folder was listed.
      if (attempt === 100 || !hasCode(error, 'ENOENT')) {
        throw error;
      }
    }
  }
}

const readAll = async (disk: Disk, refs: readonly ClusterRef[]): Promise<Head[]> =>
  (await mapAll(refs, (ref) => readHead(disk, ref))).flatMap((head) => head ?? []);

/** All places of a kind where something is stored, in an order that is always the same. */
async function listPlaces(disk: HeadDisk, { name: cluster, storeBy }: ClusterDefinition): Promise<ClusterRef[]> {
  let keys: (readonly string[])[] = [[]];
  for (const _ of storeBy) {
    const next = await mapAll(keys, async (key) => {
      const names = await listOnce(disk.toFolder({ cluster, key }));
      return names.flatMap((name) => {
        const text = decodeName(name);
        return text === undefined ? [] : [[...key, text]];
      });
    });
    keys = next.flat();
  }
  const places = keys.map((key) => ({ cluster, key }));
  const texts = new Map(places.map((place) => [place, toKey(place)]));
  return places.sort((a, b) => ((texts.get(a) as string) < (texts.get(b) as string) ? -1 : 1));
}

/** Whether an id has a key besides the one that says where it is stored. */
const hasOtherKey = (definition: ClusterDefinition, id: unknown): boolean =>
  getIdKeys(definition).some(
    (key) => !isSameList(key, definition.storeBy) && getKeyValues(definition, key, id) !== undefined,
  );

async function findByIds(disk: HeadDisk, definition: ClusterDefinition, ids: readonly unknown[]): Promise<Head[]> {
  const { name: cluster, id: idClass } = definition;
  const places = ids.flatMap((id) => {
    const key = getStorageKey(definition, id);
    return key ? [{ cluster, key }] : [];
  });
  const direct = await readAll(disk, places);
  const found = direct.filter((head) => ids.some((id) => idClass.isSame(head.id, id)));
  // The folder tells only one key. For the others, all heads have to be read.
  const missing = ids.filter((id) => hasOtherKey(definition, id) && !found.some((head) => idClass.isSame(head.id, id)));
  if (missing.length > 0) {
    const all = await readAll(disk, await listPlaces(disk, definition));
    found.push(...all.filter((head) => missing.some((id) => idClass.isSame(head.id, id))));
  }
  return [...new Map(found.map((head) => [toKey(head), head])).values()];
}

const isUnfinished = ({ publishing, removing, purging }: Head): boolean =>
  publishing !== undefined || removing !== undefined || purging === true;

export async function readHeads(disk: HeadDisk, query: HeadQuery): Promise<Head[]> {
  if ('ids' in query) {
    return findByIds(disk, disk.findDefinition(query.cluster), query.ids);
  }
  if ('refs' in query) {
    return readAll(disk, [...new Map(query.refs.map((ref) => [toKey(ref), ref])).values()]);
  }
  if ('find' in query) {
    // The engine checks the conditions, for which it would have to read the same files again anyway.
    const { cluster, after, limit = Number.POSITIVE_INFINITY } = query.find;
    const start = after && toKey(after);
    const places = (await listPlaces(disk, disk.findDefinition(cluster))).filter(
      (place) => start === undefined || toKey(place) > start,
    );
    const heads: Head[] = [];
    while (places.length > 0 && heads.length < limit) {
      heads.push(...(await readAll(disk, places.splice(0, 100))));
    }
    return heads.slice(0, limit);
  }

  if (!(await stat(getMark(disk)).catch(() => undefined))) {
    return [];
  }
  const found: Head[] = [];
  for (const definition of disk.definitions.values()) {
    const places = await listPlaces(disk, definition);
    while (places.length > 0) {
      const heads = await readAll(disk, places.splice(0, 100));
      if ('any' in query && heads[0]) {
        return [heads[0]];
      }
      found.push(...heads.filter(isUnfinished));
    }
  }
  return found;
}

/**
 * Applies all changes, or none if one is refused. Returns the refused ones.
 *
 * All clusters concerned are locked meanwhile. Only if the process stops in the middle, some are applied and others not.
 */
export async function commitHeads(disk: HeadDisk, changes: readonly HeadChange[]): Promise<readonly HeadChange[]> {
  const added = changes.filter(({ type }) => type === 'add');
  // Two new clusters with the same value for another key have different folders, so the whole kind is locked for them.
  const checked = added.filter(({ head }) => hasOtherKey(disk.findDefinition(head.cluster), head.id));
  const kinds = [...new Set(checked.map(({ head }) => head.cluster))];

  const files = new Map<HeadChange, string>();
  const commit = async (): Promise<readonly HeadChange[]> => {
    const stored = new Map(
      (
        await readAll(
          disk,
          changes.map(({ head }) => head),
        )
      ).map((head) => [toKey(head), head]),
    );
    const known: Pick<Head, 'cluster' | 'id'>[] = [];
    for (const kind of kinds) {
      known.push(...(await readAll(disk, await listPlaces(disk, disk.findDefinition(kind)))));
    }
    const revisions = new Map<string, number | undefined>([...stored].map(([ref, { revision }]) => [ref, revision]));
    const refused = changes.filter((change) => {
      const ref = toKey(change.head);
      if (change.type !== 'add') {
        const isKnown = revisions.get(ref) === change.head.revision;
        // A second change to the same head comes too late.
        revisions.delete(ref);
        return !isKnown;
      }
      const { cluster, id } = change.head;
      const definition = disk.findDefinition(cluster);
      const isTaken =
        revisions.has(ref) || known.some((other) => other.cluster === cluster && sharesKey(definition, other.id, id));
      revisions.set(ref, undefined);
      known.push(change.head);
      return isTaken;
    });
    if (refused.length > 0) {
      return refused;
    }

    if (added.length > 0) {
      await writeFile(getMark(disk), '');
    }
    for (const change of changes) {
      const folder = disk.toFolder(change.head);
      const old = getRevisions(await list(folder));
      const file = files.get(change);
      if (file) {
        const revision = change.type === 'update' ? change.head.revision + 1 : 1;
        await moveFile(file, join(folder, formatHead(revision)));
      }
      // The newest is deleted last, so that an older one doesn't come back.
      for (const revision of old) {
        await removeFile(join(folder, formatHead(revision)));
      }
    }
    return [];
  };

  try {
    await mapAll(changes, async (change) => {
      if (change.type !== 'delete') {
        const { cluster: _, key: __, ...state } = change.head;
        const { revision: ___, ...content } = { revision: 0, ...state, ...(change.type === 'update' && change.set) };
        files.set(change, await disk.temporary.write(JSON.stringify(content)));
      }
    });
    const kindFolders = kinds.map((cluster) => disk.toFolder({ cluster, key: [] }));
    const folders = changes.map(({ head }) => disk.toFolder(head));
    return await disk.locks.runAll(kindFolders, () => disk.locks.runAll(folders, commit));
  } finally {
    await mapAll([...files.values()], removeFile);
  }
}
