import type { ClusterRef, Element, ElementChange } from '../element.js';
import type { ElementQuery, QueryState } from '../module.js';
import { toKey } from '../storage-key.js';
import type { Fields, MongoChange, MongoClient } from './client.js';
import {
  elementCollection as collection,
  fromElementDocument,
  toElementDocument,
  toElementUpdate,
  type ValueKind,
} from './layout.js';

/** Finds out where the value of a field is. */
export type FindKind = (cluster: string, field: string) => ValueKind;

/** Everything but the value. */
const stateFields = ['ref', 'field', 'locale', 'stage', 'published', 'removed', 'base', 'complete', 'revision'];

/** How many alternatives a filter may have. The database plans each of them on its own. */
const maxAlternatives = 200;

/** The condition for a state. It has the same meaning as `isValidAt`. `$not` also matches if there is no time. */
const inState = (state: QueryState): Fields => {
  if (state === 'all') {
    return {};
  }
  // Not a list of stages: the database could then read from the index of the stages, and miss an element whose stage
  // changes in the meantime.
  return state === 'latest'
    ? { stage: { $ne: 'removed' } }
    : { stage: { $ne: 'draft' }, published: { $not: { $gt: state.at } }, removed: { $not: { $lte: state.at } } };
};

const split = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

type FromQuery = Extract<ElementQuery, { from: unknown }>;

/** Reads elements. The values in locales that nobody needs aren't even loaded. */
export async function readElements(client: MongoClient, queries: readonly ElementQuery[]): Promise<Element[]> {
  // Queries that differ only in the cluster become one. There are no links here, so nothing points to a cluster.
  const groups = new Map<string, { readonly query: FromQuery; readonly refs: Set<string> }>();
  for (const query of queries) {
    if ('from' in query && query.fields?.length !== 0) {
      const { from, fields, locales, state } = query;
      const name = JSON.stringify([fields ?? null, locales ?? null, state]);
      const group = groups.get(name) ?? { query, refs: new Set() };
      group.refs.add(toKey(from));
      groups.set(name, group);
    }
  }

  const complete: Fields[] = [];
  const withoutValue: Fields[] = [];
  for (const { query, refs } of groups.values()) {
    const { fields, locales, state } = query;
    const filter = { ref: { $in: [...refs] }, ...(fields && { field: { $in: fields } }), ...inState(state) };
    if (locales) {
      // `null` stands for elements without a locale.
      complete.push({ ...filter, locale: { $in: [null, ...locales] } });
      withoutValue.push({ ...filter, locale: { $nin: [null, ...locales] } });
    } else {
      complete.push(filter);
    }
  }
  const find = async (filters: readonly Fields[], fields?: readonly string[]) =>
    (
      await Promise.all(
        split(filters, maxAlternatives).map((part) => client.find(collection, { $or: part }, fields && { fields })),
      )
    ).flat();
  const [rest, found] = await Promise.all([find(withoutValue, stateFields), find(complete)]);
  // An element that matches several queries is returned once, with its value if one of them needs it.
  const documents = new Map([...rest, ...found].map((document) => [document._id, document]));
  return [...documents.values()].map(fromElementDocument);
}

const toChange = (change: ElementChange, findKind: FindKind): MongoChange => {
  const { slot } = change.element;
  const kind = findKind(slot.cluster, slot.field);
  if (change.type === 'add') {
    return { type: 'insert', collection, document: toElementDocument(change.element, kind) };
  }
  const { id, revision } = change.element;
  const filter = { _id: id, revision };
  if (change.type === 'delete') {
    return { type: 'delete', collection, filter };
  }
  const { set, unset } = toElementUpdate(change.set, kind);
  return { type: 'update', collection, filter, set: { ...set, revision: revision + 1 }, unset };
};

/** Stores all elements of a cluster at another place. There are no links here, so nothing else has to change. */
export async function moveElements(client: MongoClient, from: ClusterRef, to: ClusterRef): Promise<void> {
  const documents = await client.find(collection, { ref: toKey(from) }, { fields: ['revision'] });
  const results = await client.write(
    documents.map(({ _id, revision }) => ({
      type: 'update',
      collection,
      filter: { _id, revision },
      set: { ref: toKey(to), cluster: to.cluster, revision: (revision as number) + 1 },
    })),
  );
  if (results.some((result) => result !== 'done')) {
    throw new Error('The elements of a cluster have changed while they were moved to another id.');
  }
}

/** Whether a change frees the place of a draft or a published value. */
const makesRoom = (change: ElementChange): boolean =>
  change.type === 'delete' || (change.type === 'update' && change.set.stage === 'removed');

/**
 * Applies changes and returns the refused ones.
 *
 * An index allows only one draft and one public value in a slot. So old values have to end before the new ones take
 * their place, although the engine lists them the other way round. If it is interrupted in between, the next attempt
 * finds the draft and goes on.
 */
export async function commitElements(
  client: MongoClient,
  findKind: FindKind,
  changes: readonly ElementChange[],
): Promise<readonly ElementChange[]> {
  if (changes.length === 0) {
    return [];
  }
  const sorted = [...changes.filter(makesRoom), ...changes.filter((change) => !makesRoom(change))];
  const results = await client.write(sorted.map((change) => toChange(change, findKind)));
  const refused = new Set(sorted.filter((_, index) => results[index] !== 'done'));
  return changes.filter((change) => refused.has(change));
}
