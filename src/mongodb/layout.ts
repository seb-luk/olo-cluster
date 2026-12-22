import { type ClusterDefinition, getIdKeys, getKeyValues } from '../define-cluster.js';
import type { Element, ElementUpdate, NewElement } from '../element.js';
import type { Head, HeadState, NewHead } from '../module.js';
import { fromKey, joinKey, toKey } from '../storage-key.js';
import type { Fields, MongoDocument } from './client.js';

/**
 * How clusters look in the database:
 *
 * ```text
 * clusters  { _id: 'entity/lotr/sam', cluster: 'entity', id: {…}, keys: ['entity/id/7', …], stage: 'public', … }
 * elements  { _id: '…', ref: 'entity/lotr/sam', field: 'contents', locale: 'de-DE', stage: 'draft', content: … }
 * ```
 *
 * `clusters` holds the heads, and is empty if another store is the home. The value of an element is in `content` or in
 * `property`, because only properties have an index.
 */
export const headCollection = 'clusters';
export const elementCollection = 'elements';

/** The kinds of values that the module holds. The value is in a field with this name. */
export type ValueKind = 'property' | 'content';

/** Splits new values into those to set and the names of those to remove. */
export const toUpdate = (values: Fields): { readonly set: Fields; readonly unset: readonly string[] } => ({
  set: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
  unset: Object.keys(values).filter((name) => values[name] === undefined),
});

// Elements

export const toElementDocument = (element: NewElement, kind: ValueKind): MongoDocument => {
  const { slot, value, ...state } = element;
  return {
    _id: crypto.randomUUID(),
    ref: toKey(slot),
    cluster: slot.cluster,
    field: slot.field,
    locale: slot.locale,
    ...state,
    [kind]: value,
    revision: 1,
  };
};

export const toElementUpdate = ({ value, ...state }: ElementUpdate & { readonly value?: unknown }, kind: ValueKind) =>
  toUpdate({ ...state, ...(value !== undefined && { [kind]: value }) });

export const fromElementDocument = (document: MongoDocument): Element => {
  const { _id, ref, cluster: _, field, locale, property, content, ...state } = document;
  return {
    ...state,
    id: _id,
    slot: { ...fromKey(ref as string), field, ...(locale !== undefined && { locale }) },
    // A content can be `null`, so it counts whether there is one.
    value: 'content' in document ? content : property,
  } as unknown as Element;
};

// Heads

/**
 * All keys of an id as texts, each with its names: `entity/universe%2Fname/lotr/sam`. In an id, a number and its text
 * are the same, but not in the database.
 */
export const toKeys = (definition: ClusterDefinition, id: unknown): readonly string[] =>
  getIdKeys(definition).flatMap((names) => {
    const values = getKeyValues(definition, names, id);
    return values ? [joinKey([definition.name, joinKey(names), ...values])] : [];
  });

/** Which keys the ids of a kind have. It is noted in each head, to find those that are older than a key. */
export const toKeyNames = (definition: ClusterDefinition): string => joinKey(getIdKeys(definition).map(joinKey));

export const isUnfinished = ({ publishing, removing, purging }: Partial<HeadState>): boolean =>
  publishing !== undefined || removing !== undefined || purging === true;

export const toHeadDocument = (definition: ClusterDefinition, head: NewHead): MongoDocument => {
  const { cluster, key: _, id, ...state } = head;
  return {
    _id: toKey(head),
    cluster,
    id,
    keys: toKeys(definition, id),
    keyNames: toKeyNames(definition),
    ...state,
    unfinished: isUnfinished(head),
    revision: 1,
  };
};

export const fromHeadDocument = (document: MongoDocument): Head => {
  const { _id, cluster: _, keys: _keys, keyNames: _names, unfinished: _unfinished, ...head } = document;
  return { ...fromKey(_id as string), ...head } as unknown as Head;
};
