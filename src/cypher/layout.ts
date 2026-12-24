import { type ClusterDefinition, getIdKeys, getKeyValues, isSameList } from '../define-cluster.js';
import type { ClusterRef, Element, ElementState, Slot } from '../element.js';
import type { Head, HeadState, NewHead } from '../module.js';
import { fromKey, joinKey, toKey } from '../storage-key.js';
import { Version, type VersionData } from '../version.js';

/**
 * How clusters look in the graph:
 *
 * ```text
 * (:Cluster:Entity {_key: 'entity/lotr/sam', role: 'gardener', role_published: …})   head and published properties
 *    ├─[:FRIEND {_field: 'friends', _stage: 'public', …}]─▶ (:Cluster:Entity)        one per link and stage
 *    ├─[:RECORD]─▶ (:Draft {role: 'hero', role_base: '0.1', …})                      all drafts of properties
 *    └─[:RECORD]─▶ (:Recording {_field: 'role', role: 'cook', _published: …})        one per old value
 * ```
 *
 * Names of fields contain no `_`, so what the module adds can't meet them.
 */

/** Properties of a node or relationship. `null` removes one. */
export type Properties = Readonly<Record<string, unknown>>;

/** The type of the relationships to drafts and old values. */
export const recordType = 'RECORD';

/** The labels that the module uses itself. */
export const reservedLabels = ['Cluster', 'Draft', 'Recording', 'Unfinished'];

/** The label of a kind of cluster: `entity` becomes `Entity`. */
export const toLabel = (cluster: string): string => `${cluster.charAt(0).toUpperCase()}${cluster.slice(1)}`;

/** A name inside a statement. Values are always parameters. */
export const quote = (name: string): string => `\`${name.replaceAll('`', '``')}\``;

/** The keys of an id besides `storeBy`, which is part of `_key`. Each has a property of its own: `_key/id`. */
export const getOtherKeys = (
  definition: ClusterDefinition,
): readonly { readonly names: readonly string[]; readonly property: string }[] =>
  getIdKeys(definition)
    .filter((names) => !isSameList(names, definition.storeBy))
    .map((names) => ({ names, property: `_key/${joinKey(names)}` }));

/**
 * The other keys of an id as texts. In an id, a number and its text are the same, but not in the database, so a
 * constraint on the values themselves would let both through.
 */
export const toKeyProperties = (definition: ClusterDefinition, id: unknown): Readonly<Record<string, string>> =>
  Object.fromEntries(
    getOtherKeys(definition).flatMap(({ names, property }) => {
      const values = getKeyValues(definition, names, id);
      return values ? [[property, joinKey(values)]] : [];
    }),
  );

/** A version as text. An empty text stands for `null`, which means that nothing was published yet. */
const toBase = (base: VersionData | null | undefined): string | null =>
  base === undefined ? null : base === null ? '' : Version.format(base);

const parseVersion = (text: unknown): VersionData => Version.parse(text as string) as VersionData;

/** Leaves out what a database returns as `null`. */
const compact = (value: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null));

// Elements

/** The state of an element as properties. They start with the name of the field if several elements share a node. */
const toStateProperties = (prefix: string, element: ElementState & { readonly revision: number }): Properties => ({
  [`${prefix}_stage`]: element.stage,
  [`${prefix}_published`]: element.published ?? null,
  [`${prefix}_removed`]: element.removed ?? null,
  [`${prefix}_base`]: toBase(element.base),
  [`${prefix}_complete`]: element.complete ?? null,
  [`${prefix}_revision`]: element.revision,
});

const fromStateProperties = (prefix: string, properties: Properties): Record<string, unknown> => {
  const base = properties[`${prefix}_base`];
  return compact({
    stage: properties[`${prefix}_stage`],
    published: properties[`${prefix}_published`],
    removed: properties[`${prefix}_removed`],
    complete: properties[`${prefix}_complete`],
    revision: properties[`${prefix}_revision`],
    ...(typeof base === 'string' && base !== '' && { base: parseVersion(base) }),
  });
};

/** `base` has to stay `null` if it was, which `compact` would drop. */
const withBase = (prefix: string, properties: Properties, state: Record<string, unknown>): Record<string, unknown> =>
  properties[`${prefix}_base`] === '' ? { ...state, base: null } : state;

const stateNames = ['stage', 'published', 'removed', 'base', 'complete', 'revision'];

/** The properties of a field on the node of the cluster or its drafts. All are `null` if there is no element. */
export const toFieldProperties = (field: string, element: Element | undefined): Properties =>
  element
    ? { [field]: element.value, ...toStateProperties(field, element) }
    : Object.fromEntries([field, ...stateNames.map((name) => `${field}_${name}`)].map((name) => [name, null]));

/** The element of a field on the node of a cluster or its drafts. */
export function fromFieldProperties(
  ref: ClusterRef,
  field: string,
  place: 'node' | 'draft',
  properties: Properties,
): Element | undefined {
  const value = properties[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  return {
    slot: { cluster: ref.cluster, key: ref.key, field },
    id: JSON.stringify([toKey(ref), place, field]),
    value,
    ...withBase(field, properties, fromStateProperties(field, properties)),
  } as Element;
}

/** An old value on its own node. */
export const toRecording = (element: Element): Properties => ({
  _field: element.slot.field,
  [element.slot.field]: element.value,
  ...toStateProperties('', element),
});

export const fromRecording = (ref: ClusterRef, id: string, properties: Properties): Element => {
  const field = properties['_field'] as string;
  return {
    slot: { cluster: ref.cluster, key: ref.key, field },
    id,
    value: properties[field],
    ...withBase('', properties, fromStateProperties('', properties)),
  } as Element;
};

/** What the element of a link holds. */
interface StoredLink {
  readonly properties?: Properties;
  readonly order?: number;
}

/** The properties of a relationship: those of the link, and its state. */
export function toLinkProperties(element: Element): Properties {
  const { properties, order } = (element.value ?? {}) as StoredLink;
  const reserved = Object.keys(properties ?? {}).find((name) => name.startsWith('_'));
  if (reserved !== undefined) {
    throw new TypeError(`The property "${reserved}" of a link can't be stored, because its name starts with "_".`);
  }
  return {
    ...properties,
    _field: element.slot.field,
    _order: order ?? null,
    // Tells a link with empty properties from one without.
    _properties: properties ? true : null,
    ...toStateProperties('', element),
  };
}

export function fromLinkProperties(from: ClusterRef, to: ClusterRef, id: string, properties: Properties): Element {
  const own = Object.fromEntries(Object.entries(properties).filter(([name]) => !name.startsWith('_')));
  const order = properties['_order'];
  const slot: Slot = { cluster: from.cluster, key: from.key, field: properties['_field'] as string, target: to };
  return {
    slot,
    id,
    value: {
      ...(properties['_properties'] === true && { properties: own }),
      ...(typeof order === 'number' && { order }),
    },
    ...withBase('', properties, fromStateProperties('', properties)),
  } as Element;
}

// Heads

/** The given parts of a head as properties. */
export const toHeadProperties = (state: Partial<HeadState>): Properties => {
  const has = (name: keyof HeadState): boolean => Object.hasOwn(state, name);
  return {
    ...(has('stage') && { _stage: state.stage }),
    ...(has('versions') && {
      _versions: state.versions?.map(({ version }) => Version.format(version)),
      _times: state.versions?.map(({ published }) => published),
      // A list can't contain `null`.
      _by: state.versions?.map(({ by }) => by ?? ''),
    }),
    ...(has('publishing') && {
      _publishing: state.publishing ? Version.format(state.publishing.version) : null,
      _publishingTime: state.publishing?.published ?? null,
      _publishingBy: state.publishing?.by ?? null,
    }),
    ...(has('purging') && { _purging: state.purging ?? null }),
  };
};

/** The properties of a new cluster. Its id is stored with the names of its fields, so that queries can use it. */
export const toNewHeadProperties = (definition: ClusterDefinition, head: NewHead): Properties => ({
  ...(head.id as Properties),
  ...toKeyProperties(definition, head.id),
  _key: toKey(head),
  _id: Object.keys(head.id as Properties),
  ...toHeadProperties({ stage: head.stage, versions: head.versions }),
  ...toHeadProperties(head),
  _revision: 1,
});

export const fromHeadProperties = (properties: Properties): Head => {
  const times = properties['_times'] as readonly number[];
  // A head that was stored without names has no such list.
  const names = (properties['_by'] ?? []) as readonly string[];
  const versions = (properties['_versions'] as readonly string[]).map((version, index) => ({
    version: parseVersion(version),
    published: times[index] as number,
    ...(names[index] && { by: names[index] }),
  }));
  return {
    ...fromKey(properties['_key'] as string),
    id: Object.fromEntries((properties['_id'] as readonly string[]).map((name) => [name, properties[name]])),
    versions,
    ...compact({
      stage: properties['_stage'],
      publishing: properties['_publishing'] && {
        version: parseVersion(properties['_publishing']),
        published: properties['_publishingTime'],
        ...(typeof properties['_publishingBy'] === 'string' && { by: properties['_publishingBy'] }),
      },
      purging: properties['_purging'],
      revision: properties['_revision'],
    }),
  } as unknown as Head;
};
