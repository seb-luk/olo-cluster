import type { ClusterDefinition } from '../define-cluster.js';
import type { FindCondition, FindQuery, Head, HeadChange, HeadQuery } from '../module.js';
import { toKey } from '../storage-key.js';
import type { Fields, MongoChange, MongoClient, MongoSteps } from './client.js';
import {
  headCollection as collection,
  elementCollection,
  fromHeadDocument,
  isUnfinished,
  toHeadDocument,
  toKeys,
  toUpdate,
} from './layout.js';

/** Finds the definition of a kind of cluster by its name. */
export type FindDefinition = (cluster: string) => ClusterDefinition;

/** How many places go into one filter. */
const maxPlaces = 1000;

/** The order of the database, which compares whole characters, while JavaScript compares halves of rare ones. */
const compare = (a: string, b: string): number => {
  const [left, right] = [[...a], [...b]];
  const index = left.findIndex((char, position) => char !== right[position]);
  return index === -1
    ? left.length - right.length
    : (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? -1);
};

/** The places of the clusters with a matching property. */
async function findByProperty(
  client: MongoClient,
  { cluster, view }: FindQuery,
  { field, values }: Extract<FindCondition, { type: 'property' }>,
): Promise<Set<string>> {
  const findRefs = async (more: Fields): Promise<string[]> => {
    const filter = { cluster, field, property: { $in: values }, ...more };
    return (await client.find(elementCollection, filter, { fields: ['ref'] })).map(({ ref }) => ref as string);
  };
  if (view === 'recent') {
    return new Set(await findRefs({ stage: { $ne: 'removed' } }));
  }
  if (view !== 'current') {
    // It doesn't matter when a value ended, because a publish may not be finished. The engine compares the times.
    return new Set(await findRefs({ stage: { $ne: 'draft' }, published: { $not: { $gt: view.at } } }));
  }
  const found = await findRefs({ stage: { $nin: ['draft', 'removed'] } });
  // During a publish, a value that has ended is still the current one. This has to come second: if the publish starts
  // after the first search, that one has found the value, and if it ends before this one, the value isn't current.
  const unfinished = await client.find(collection, { cluster, unfinished: true }, { fields: ['_id'] });
  const refs = unfinished.map(({ _id }) => _id);
  return new Set(refs.length > 0 ? [...found, ...(await findRefs({ stage: 'removed', ref: { $in: refs } }))] : found);
}

/**
 * Finds the heads that match all conditions, and maybe a few more. It ignores conditions for links, because the
 * module can't hold any.
 */
async function findHeads(client: MongoClient, query: FindQuery): Promise<Head[]> {
  const { cluster, where, after, limit } = query;
  const start = after && toKey(after);
  let places: Set<string> | undefined;
  for (const condition of where) {
    if (condition.type !== 'link') {
      const found =
        condition.type === 'place'
          ? new Set(condition.refs.map(toKey))
          : await findByProperty(client, query, condition);
      const known = places;
      places = known ? new Set([...found].filter((place) => known.has(place))) : found;
    }
  }
  if (!places) {
    const filter = { cluster, ...(start !== undefined && { _id: { $gt: start } }) };
    const options = { sort: { _id: 1 }, ...(limit !== undefined && { limit }) } as const;
    return (await client.find(collection, filter, options)).map(fromHeadDocument);
  }

  const sorted = [...places].filter((place) => start === undefined || compare(place, start) > 0).sort(compare);
  const heads: Head[] = [];
  // A place may have no head, so it goes on until there are enough. Fewer than `limit` mean that there are no more.
  for (let index = 0; index < sorted.length && heads.length < (limit ?? Infinity); index += maxPlaces) {
    const filter = { cluster, _id: { $in: sorted.slice(index, index + maxPlaces) } };
    const options = { sort: { _id: 1 }, ...(limit !== undefined && { limit: limit - heads.length }) } as const;
    heads.push(...(await client.find(collection, filter, options)).map(fromHeadDocument));
  }
  return heads;
}

export async function readHeads(
  client: MongoClient,
  findDefinition: FindDefinition,
  query: HeadQuery,
): Promise<Head[]> {
  if ('find' in query) {
    return findHeads(client, query.find);
  }
  if ('ids' in query) {
    const definition = findDefinition(query.cluster);
    const keys = [...new Set(query.ids.flatMap((id) => toKeys(definition, id)))];
    const found = keys.length > 0 ? await client.find(collection, { keys: { $in: keys } }) : [];
    // One key is enough to be found, but an id with another value for an earlier key means something else.
    return found.map(fromHeadDocument).filter((head) => query.ids.some((id) => definition.id.isSame(head.id, id)));
  }
  if ('refs' in query) {
    const refs = [...new Set(query.refs.map(toKey))];
    return refs.length > 0 ? (await client.find(collection, { _id: { $in: refs } })).map(fromHeadDocument) : [];
  }
  const found =
    'unfinished' in query
      ? await client.find(collection, { unfinished: true })
      : await client.find(collection, {}, { limit: 1 });
  return found.map(fromHeadDocument);
}

const toChange = (change: HeadChange, findDefinition: FindDefinition): MongoChange => {
  if (change.type === 'add') {
    const document = toHeadDocument(findDefinition(change.head.cluster), change.head);
    return { type: 'insert', collection, document };
  }
  const { head } = change;
  const filter = { _id: toKey(head), revision: head.revision };
  if (change.type === 'delete') {
    return { type: 'delete', collection, filter };
  }
  const { set, unset } = toUpdate(change.set as Fields);
  const unfinished = isUnfinished({ ...head, ...change.set });
  return { type: 'update', collection, filter, set: { ...set, unfinished, revision: head.revision + 1 }, unset };
};

/** The changes that can't be applied to the heads as they are now. */
async function findRefused(
  steps: MongoSteps,
  findDefinition: FindDefinition,
  changes: readonly HeadChange[],
): Promise<readonly HeadChange[]> {
  const refs = [...new Set(changes.map(({ head }) => toKey(head)))];
  const keysOf = ({ head }: HeadChange): readonly string[] => toKeys(findDefinition(head.cluster), head.id);
  const added = changes.filter(({ type }) => type === 'add').flatMap(keysOf);
  const stored = await steps.find(
    collection,
    { $or: [{ _id: { $in: refs } }, { keys: { $in: added } }] },
    { fields: ['keys', 'revision'] },
  );
  const revisions = new Map(stored.map(({ _id, revision }) => [_id, revision]));
  const takenKeys = new Set(stored.flatMap(({ keys }) => keys as readonly string[]));
  return changes.filter((change) => {
    const ref = toKey(change.head);
    if (change.type !== 'add') {
      const isKnown = revisions.get(ref) === change.head.revision;
      // A second change to the same head comes too late.
      revisions.delete(ref);
      return !isKnown;
    }
    const keys = keysOf(change);
    const isTaken = revisions.has(ref) || keys.some((key) => takenKeys.has(key));
    revisions.set(ref, undefined);
    for (const key of keys) {
      takenKeys.add(key);
    }
    return isTaken;
  });
}

/** Stops a transaction. */
class Refused extends Error {}

/** How often to try again if somebody else changes the same heads at the same time. */
const maxAttempts = 3;

const isConstraintError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'kind' in error && error.kind === 'constraint';

/**
 * Applies all changes, or none if one is refused. Returns the refused ones.
 *
 * Without transactions, it can happen that some are applied although others are refused, if somebody else changes the
 * same heads at the same moment. The engine then goes on from there.
 */
export async function commitHeads(
  client: MongoClient,
  findDefinition: FindDefinition,
  changes: readonly HeadChange[],
): Promise<readonly HeadChange[]> {
  if (changes.length === 0) {
    return [];
  }
  const all = changes.map((change) => toChange(change, findDefinition));
  // A single change needs no transaction, and neither the check before it.
  if (changes.length === 1) {
    return (await client.write(all))[0] === 'done' ? [] : changes;
  }
  if (!(await client.supportsTransactions())) {
    const refused = await findRefused(client, findDefinition, changes);
    if (refused.length > 0) {
      return refused;
    }
    const results = await client.write(all);
    return changes.filter((_, index) => results[index] !== 'done');
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await client.transaction(async (steps) => {
        const refused = await findRefused(steps, findDefinition, changes);
        if (refused.length === 0 && (await steps.write(all)).some((result) => result !== 'done')) {
          throw new Refused('A head has changed.');
        }
        return refused;
      });
    } catch (error) {
      // The next attempt sees what somebody else has done, and tells which change is refused.
      if (attempt === maxAttempts || !(error instanceof Refused || isConstraintError(error))) {
        throw error;
      }
    }
  }
}
