import type { IdClass } from 'olo-id';
import type { ClusterField, ValueField } from './fields.js';

/** A class that `defineId` of `olo-id` creates. */
export type ClusterIdClass = IdClass<unknown, unknown>;

/** A key of an id class, such as `['universe', 'name']`. */
export type KeyOf<Id extends ClusterIdClass> = Id extends { parse(text: string, key?: infer Key): unknown }
  ? Extract<Key, readonly string[]>
  : never;

/** The fields of a definition by name. */
export type ClusterFieldMap = Readonly<Record<string, ClusterField>>;

/** What a kind of cluster consists of. */
export interface ClusterDefinition<
  Name extends string = string,
  Id extends ClusterIdClass = ClusterIdClass,
  Fields extends ClusterFieldMap = ClusterFieldMap,
> {
  readonly name: Name;
  readonly id: Id;
  /** The key of the id under which all stores keep the data. */
  readonly storeBy: readonly string[];
  readonly fields: Fields;
}

/** A field with its place in the definition. */
export interface FieldEntry {
  /** The name of the field, after the name of its group if it is in one: `metaData.authors`. */
  readonly path: string;
  readonly field: ValueField;
}

export const isSameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/** Names are stored in databases and file names, so they have to work everywhere. */
const namePattern = /^[a-z][A-Za-z\d]*$/;

/** The type of a link becomes part of a query, where it can't be a parameter. */
const linkTypePattern = /^[A-Z][A-Z\d_]*$/;

/**
 * All fields with a value, also those in groups.
 *
 * @example
 * getFields(EntityCluster).map(({ path }) => path); // ['role', 'metaData.text', 'metaData.authors']
 */
export function getFields(definition: Pick<ClusterDefinition, 'fields'>): readonly FieldEntry[] {
  return Object.entries(definition.fields).flatMap(([name, field]): FieldEntry[] =>
    field.kind === 'group'
      ? Object.entries(field.fields).map(([inner, value]) => ({ path: `${name}.${inner}`, field: value }))
      : [{ path: name, field }],
  );
}

/** The keys of an id class. Each of them identifies a cluster on its own. */
export const getIdKeys = ({ id }: Pick<ClusterDefinition, 'id'>): readonly (readonly string[])[] =>
  id.keys as readonly (readonly string[])[];

/** The values of a key as texts, or `undefined` if the id doesn't have all of them. */
export function getKeyValues(
  { id }: Pick<ClusterDefinition, 'id'>,
  key: readonly string[],
  raw: unknown,
): readonly string[] | undefined {
  const data = id.from(raw) as Readonly<Record<string, unknown>> | undefined;
  // `from` drops the fields of incomplete keys, so a field that is there has a value.
  return data && key.every((name) => Object.hasOwn(data, name)) ? key.map((name) => String(data[name])) : undefined;
}

/**
 * Whether two ids have the same values for any key, so that only one of them can be taken.
 *
 * `isSame` is something else: there, only the first key that both have decides.
 */
export const sharesKey = (definition: Pick<ClusterDefinition, 'id'>, a: unknown, b: unknown): boolean =>
  getIdKeys(definition).some((key) => {
    const values = getKeyValues(definition, key, a);
    const others = getKeyValues(definition, key, b);
    return values !== undefined && others !== undefined && isSameList(values, others);
  });

/**
 * The values under which the data of a cluster is stored, in the order of `storeBy`,
 * or `undefined` if the id doesn't have all of them.
 *
 * @example
 * getStorageKey(EntityCluster, { id: 5, universe: 'lotr', name: 'sam' }); // ['lotr', 'sam']
 * getStorageKey(EntityCluster, { id: 5 }); // undefined
 */
export function getStorageKey(
  definition: Pick<ClusterDefinition, 'id' | 'storeBy'>,
  id: unknown,
): readonly string[] | undefined {
  return getKeyValues(definition, definition.storeBy, id);
}

/**
 * Describes a kind of cluster: its name, its id and its fields.
 *
 * The names of the cluster and its fields are stored, and `storeBy` decides where. Changing one of them loses the
 * data stored so far.
 * Throws a `TypeError` if the definition can't work.
 *
 * @example
 * const UniverseCluster = defineCluster({
 *   name: 'universe',
 *   id: UniverseId,
 *   storeBy: ['slug'],
 *   fields: {
 *     label: property(z.string(), { indexed: true }),
 *     members: link('MEMBER', { to: ['entity'], many: true }),
 *   },
 * });
 */
export function defineCluster<
  const Name extends string,
  Id extends ClusterIdClass,
  Fields extends ClusterFieldMap,
>(definition: {
  readonly name: Name;
  readonly id: Id;
  /** The key of the id under which all stores keep the data. */
  readonly storeBy: KeyOf<Id>;
  readonly fields: Fields;
}): ClusterDefinition<Name, Id, Fields> {
  const { name, id } = definition;
  const storeBy = Object.freeze([...definition.storeBy]);
  const fields = Object.freeze({ ...definition.fields });

  const fail = (problem: string): never => {
    throw new TypeError(`The cluster "${name}" can't be defined: ${problem}`);
  };
  const checkNames = (names: readonly string[], owner: string): void => {
    if (names.length === 0) {
      fail(`${owner} has no fields.`);
    }
    for (const key of names) {
      if (!namePattern.test(key)) {
        fail(`"${key}" isn't a lower-case letter followed by letters and digits.`);
      }
      // Every object has methods with these names, so a field that is left out would look as if it were there.
      if (key in Object.prototype) {
        fail(`"${key}" is the name of a method that every object has.`);
      }
    }
  };

  if (!namePattern.test(name)) {
    fail("its name isn't a lower-case letter followed by letters and digits.");
  }
  // The types allow only a key of the id. This finds the same mistake in code without types.
  if (!getIdKeys({ id }).some((key) => isSameList(key, storeBy))) {
    fail(`"storeBy" isn't a key of its id.`);
  }

  checkNames(Object.keys(fields), 'it');
  for (const [key, field] of Object.entries(fields)) {
    if (field.kind === 'group') {
      checkNames(Object.keys(field.fields), `the group "${key}"`);
    }
  }

  const entries = getFields({ fields });
  const links = new Set(entries.filter(({ field }) => field.kind === 'link' && !field.reverse).map(({ path }) => path));

  for (const { path, field } of entries) {
    if (field.kind === 'link' && !linkTypePattern.test(field.type)) {
      fail(`the type "${field.type}" of the link "${path}" isn't made of upper-case letters, digits and "_".`);
    }
    if (field.kind === 'link' && field.to.length === 0) {
      fail(`the link "${path}" has no targets.`);
    }
    if (field.kind === 'link' && field.reverse && !field.versioned) {
      fail(`the reverse link "${path}" can't be without versions. Only the link that it shows can.`);
    }
    if (field.kind === 'asset' && field.types.length === 0) {
      fail(`the asset "${path}" allows no media type.`);
    }
    if (field.kind === 'content') {
      for (const target of Object.keys(field.references)) {
        if (!links.has(target)) {
          fail(`the content "${path}" has references for "${target}", which isn't a link that starts here.`);
        }
      }
    }
  }

  return Object.freeze({ name, id, storeBy, fields });
}
