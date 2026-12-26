import { type ClusterDefinition, getFields } from '../define-cluster.js';
import { type ClusterRef, type Element, type ElementChange, formatSlot } from '../element.js';
import { isValidAt } from '../lifecycle.js';
import type { ElementQuery, QueryState } from '../module.js';
import { fromKey, toKey } from '../storage-key.js';
import { type CypherClient, type CypherRun, lockClusters } from './client.js';
import {
  fromFieldProperties,
  fromLinkProperties,
  fromRecording,
  type Properties,
  recordType,
  toFieldProperties,
  toLinkProperties,
  toRecording,
} from './layout.js';

/** The fields of one kind of cluster that the graph holds. */
export interface GraphFields {
  /** The paths of the properties. */
  readonly properties: readonly string[];
  /** The types of the links, by their paths. */
  readonly links: ReadonlyMap<string, string>;
}

/** Finds the fields of a kind of cluster by its name. */
export type FindFields = (cluster: string) => GraphFields;

export const getGraphFields = (definition: ClusterDefinition): GraphFields => {
  const fields = getFields(definition);
  return {
    properties: fields.flatMap(({ path, field }) => (field.kind === 'property' ? [path] : [])),
    links: new Map(
      fields.flatMap(({ path, field }) => (field.kind === 'link' && !field.reverse ? [[path, field.type]] : [])),
    ),
  };
};

const isInState = (state: QueryState, element: Element): boolean => {
  if (state === 'all') {
    return true;
  }
  return state === 'latest' ? element.stage !== 'removed' : isValidAt(element, state.at);
};

/** Where a query is about: the time, and whether old values count. */
const toStateParameters = (state: QueryState): Properties => ({
  all: state === 'all',
  latest: state === 'latest',
  time: typeof state === 'object' ? state.at : null,
});

/** The condition for an old value, or for a link. It has the same meaning as `isInState`. */
const inState = (item: string): string => `(
  q.all
  OR (q.latest AND ${item}._stage <> 'removed')
  OR (${item}._stage <> 'draft' AND coalesce(${item}._published, q.time) <= q.time
      AND (${item}._removed IS NULL OR q.time < ${item}._removed))
)`;

/**
 * A publish may be written while this runs, and Neo4j doesn't read everything at the same moment. A value moves from
 * the draft to the node and then to a recording. So they are read in this order, each with a `WITH` of its own: then a
 * value may be found twice, but it is never missed.
 */
const readPropertiesStatement = `
  UNWIND $queries AS q
  MATCH (n:Cluster {_key: q.key})
  WITH q, n, [(n)-[:${recordType}]->(d:Draft) WHERE q.time IS NULL | properties(d)] AS drafts
  WITH q, n, drafts, properties(n) AS node
  RETURN q.index AS index, node, drafts,
    [(n)-[:${recordType}]->(o:Recording) WHERE NOT q.latest AND o._field IN q.fields AND ${inState('o')}
      | {id: elementId(o), properties: properties(o)}] AS recordings`;

const readLinksStatement = `
  UNWIND $queries AS q
  MATCH (n:Cluster {_key: q.key})-[r:$any(q.types)]->(t:Cluster)
  WHERE r._field IN q.fields AND ${inState('r')}
  RETURN n._key AS source, t._key AS target, elementId(r) AS id, properties(r) AS properties`;

const readIncomingStatement = `
  UNWIND $queries AS q
  MATCH (t:Cluster {_key: q.key})<-[r:$any(q.types)]-(n:Cluster)
  WHERE r._field IN q.fields AND n._key STARTS WITH q.prefix AND ${inState('r')}
  RETURN n._key AS source, t._key AS target, elementId(r) AS id, properties(r) AS properties`;

interface Stored {
  readonly id: string;
  readonly properties: Properties;
}

interface LinkRow extends Stored {
  readonly source: string;
  readonly target: string;
}

const toLink = ({ source, target, id, properties }: LinkRow): Element =>
  fromLinkProperties(fromKey(source), fromKey(target), id, properties);

/** The elements on the nodes of one cluster, without its links. */
const toPropertyElements = (
  ref: ClusterRef,
  fields: readonly string[],
  node: Properties,
  drafts: readonly Properties[],
  recordings: readonly Stored[],
): Element[] => [
  ...fields.flatMap((field) => fromFieldProperties(ref, field, 'node', node) ?? []),
  ...drafts.flatMap((draft) => fields.flatMap((field) => fromFieldProperties(ref, field, 'draft', draft) ?? [])),
  ...recordings.map(({ id, properties }) => fromRecording(ref, id, properties)),
];

/** Runs a statement for several queries at once, or not at all if there are none. */
const readAll = async (run: CypherRun, statement: string, queries: readonly Properties[]): Promise<unknown[]> =>
  queries.length > 0 ? run(statement, { queries }) : [];

/** Reads elements with at most three statements, however many queries there are. */
export async function readElements(
  client: CypherClient,
  findFields: FindFields,
  queries: readonly ElementQuery[],
): Promise<Element[]> {
  const nodes: Properties[] = [];
  const outgoing: Properties[] = [];
  const incoming: Properties[] = [];
  for (const [index, query] of queries.entries()) {
    const state = toStateParameters(query.state);
    if ('to' in query) {
      const type = findFields(query.cluster).links.get(query.field);
      if (type !== undefined) {
        const prefix = `${toKey({ cluster: query.cluster, key: [] })}/`;
        incoming.push({ ...state, key: toKey(query.to), prefix, types: [type], fields: [query.field] });
      }
      continue;
    }
    const known = findFields(query.from.cluster);
    const isAsked = (path: string): boolean => !query.fields || query.fields.includes(path);
    const key = toKey(query.from);
    const fields = known.properties.filter(isAsked);
    const links = [...known.links].filter(([path]) => isAsked(path));
    if (fields.length > 0) {
      nodes.push({ ...state, index, key, fields });
    }
    if (links.length > 0) {
      const types = [...new Set(links.map(([, type]) => type))];
      outgoing.push({ ...state, key, types, fields: links.map(([path]) => path) });
    }
  }

  const [nodeRows, ...linkRows] = await Promise.all([
    readAll(client.run, readPropertiesStatement, nodes),
    readAll(client.run, readLinksStatement, outgoing),
    readAll(client.run, readIncomingStatement, incoming),
  ]);
  const found = (nodeRows as { index: number; node: Properties; drafts: Properties[]; recordings: Stored[] }[]).flatMap(
    ({ index, node, drafts, recordings }) => {
      const { from, fields: asked, state } = queries[index] as Extract<ElementQuery, { from: ClusterRef }>;
      const fields = findFields(from.cluster).properties.filter((path) => !asked || asked.includes(path));
      return toPropertyElements(from, fields, node, drafts, recordings).filter((element) => isInState(state, element));
    },
  );
  const links = (linkRows.flat() as LinkRow[]).map(toLink);
  // Several queries may find the same element.
  return [...new Map([...found, ...links].map((element) => [element.id, element])).values()];
}

/**
 * Counts up the number that becomes the revision of all elements that change. It starts with the time, so that a
 * cluster which is created again doesn't repeat the revisions of the old one.
 */
const countStatement = `
  UNWIND $keys AS key
  MATCH (n:Cluster {_key: key})
  SET n._change = coalesce(n._change, timestamp()) + 1
  REMOVE n._lock
  RETURN key, n._change AS change`;

const loadStatement = `
  UNWIND $keys AS key
  MATCH (n:Cluster {_key: key})
  RETURN key, properties(n) AS node,
    [(n)-[:${recordType}]->(d:Draft) | properties(d)] AS drafts,
    [(n)-[:${recordType}]->(o:Recording) WHERE elementId(o) IN $ids | {id: elementId(o), properties: properties(o)}]
      AS recordings`;

const loadLinksStatement = `
  UNWIND $keys AS key
  MATCH (n:Cluster {_key: key})-[r:$any($types)]->(t:Cluster)
  WHERE elementId(r) IN $ids OR (r._stage <> 'removed' AND t._key IN $targets)
  RETURN n._key AS source, t._key AS target, elementId(r) AS id, properties(r) AS properties`;

const isLink = ({ slot }: Pick<Element, 'slot'>): boolean => slot.target !== undefined;
const isPublished = ({ stage }: Element): boolean => stage === 'public' || stage === 'deprecated';

/** Applies changes to elements in memory. Returns the elements as they are afterwards, and the refused changes. */
function applyChanges(
  changes: readonly ElementChange[],
  stored: ReadonlyMap<string, Element>,
  /** The new revisions of the clusters that exist, by their keys. */
  revisions: ReadonlyMap<string, number>,
): { readonly elements: ReadonlyMap<string, Element>; readonly refused: ReadonlySet<ElementChange> } {
  const elements = new Map(stored);
  const refused = new Set<ElementChange>();
  for (const [index, change] of changes.entries()) {
    const { target } = change.element.slot;
    const revision = revisions.get(toKey(change.element.slot));
    const current = change.type === 'add' ? undefined : elements.get(change.element.id);
    if (change.type === 'add') {
      const { element } = change;
      const slot = formatSlot(element.slot);
      const isTaken =
        element.stage !== 'removed' &&
        [...elements.values()].some((other) => other.stage === element.stage && formatSlot(other.slot) === slot);
      // A link needs both ends, and a property its cluster.
      if (revision === undefined || isTaken || (target && !revisions.has(toKey(target)))) {
        refused.add(change);
      } else {
        const id = `new ${index}`;
        elements.set(id, { ...element, id, revision });
      }
    } else if (revision === undefined || !current || current.revision !== change.element.revision) {
      refused.add(change);
    } else if (change.type === 'delete') {
      elements.delete(current.id);
    } else {
      // A change that sets the stage also sets its times, but TypeScript can't follow that through the spread.
      elements.set(current.id, { ...current, ...change.set, revision } as Element);
    }
  }
  return { elements, refused };
}

/** The slots of properties that would have two drafts or two published values, for which a node has no room. */
const findOverfull = (elements: Iterable<Element>): Set<string> => {
  const seen = new Set<string>();
  const overfull = new Set<string>();
  for (const element of elements) {
    if (!isLink(element) && element.stage !== 'removed') {
      const slot = formatSlot(element.slot);
      const place = `${isPublished(element)} ${slot}`;
      if (seen.has(place)) {
        overfull.add(slot);
      }
      seen.add(place);
    }
  }
  return overfull;
};

const write = async (run: CypherRun, statement: string, items: readonly Properties[]): Promise<void> => {
  if (items.length > 0) {
    await run(`UNWIND $items AS c ${statement}`, { items });
  }
};

/** Writes the links that differ. */
async function writeLinks(
  run: CypherRun,
  findFields: FindFields,
  before: ReadonlyMap<string, Element>,
  after: ReadonlyMap<string, Element>,
): Promise<void> {
  const changed = [...after.values()].filter((element) => isLink(element) && before.get(element.id) !== element);
  const ended = [...before.values()].filter((element) => isLink(element) && !after.has(element.id));
  await write(
    run,
    'MATCH (n:Cluster {_key: c.key})-[r:$(c.type)]->() WHERE elementId(r) = c.id DELETE r',
    ended.map((element) => ({
      id: element.id,
      key: toKey(element.slot),
      type: findFields(element.slot.cluster).links.get(element.slot.field),
    })),
  );
  const items = changed.map((element) => ({
    id: element.id,
    key: toKey(element.slot),
    target: toKey(element.slot.target as ClusterRef),
    type: findFields(element.slot.cluster).links.get(element.slot.field),
    properties: toLinkProperties(element),
  }));
  await write(
    run,
    'MATCH (n:Cluster {_key: c.key})-[r:$(c.type)]->() WHERE elementId(r) = c.id SET r = c.properties',
    items.filter(({ id }) => before.has(id)),
  );
  await write(
    run,
    'MATCH (n:Cluster {_key: c.key}), (t:Cluster {_key: c.target}) CREATE (n)-[r:$(c.type)]->(t) SET r = c.properties',
    items.filter(({ id }) => !before.has(id)),
  );
}

/** Writes the properties that differ: published ones to the cluster, drafts to one node, old ones to a node each. */
async function writeProperties(
  run: CypherRun,
  before: ReadonlyMap<string, Element>,
  after: ReadonlyMap<string, Element>,
): Promise<void> {
  const own = [...after.values()].filter((element) => !isLink(element));
  const touched = new Map<string, { readonly key: string; readonly field: string; readonly slot: string }>();
  for (const element of [
    ...own.filter((one) => before.get(one.id) !== one),
    ...[...before.values()].filter((one) => !isLink(one) && !after.has(one.id)),
  ]) {
    const slot = formatSlot(element.slot);
    touched.set(slot, { key: toKey(element.slot), field: element.slot.field, slot });
  }

  const toItems = (belongs: (element: Element) => boolean): Properties[] => {
    const elements = new Map(own.filter(belongs).map((element) => [formatSlot(element.slot), element]));
    return [...touched.values()].map(({ key, field, slot }) => ({
      key,
      properties: toFieldProperties(field, elements.get(slot)),
    }));
  };
  await write(run, 'MATCH (n:Cluster {_key: c.key}) SET n += c.properties', toItems(isPublished));

  const drafts = toItems(({ stage }) => stage === 'draft');
  const isEmpty = ({ properties }: Properties): boolean =>
    Object.values(properties as Properties).every((value) => value === null);
  await write(
    run,
    `MATCH (n:Cluster {_key: c.key}) MERGE (n)-[:${recordType}]->(d:Draft) SET d += c.properties`,
    drafts.filter((item) => !isEmpty(item)),
  );
  const cleared = drafts.filter(isEmpty);
  await write(run, `MATCH (n:Cluster {_key: c.key})-[:${recordType}]->(d:Draft) SET d += c.properties`, cleared);
  await write(
    run,
    `WITH DISTINCT c.key AS key
    MATCH (:Cluster {_key: key})-[:${recordType}]->(d:Draft) WHERE size(keys(d)) = 0 DETACH DELETE d`,
    cleared,
  );

  // Only an old value that was one before has a node. All others come from the cluster or from its drafts.
  const isRecording = (id: string): boolean => before.get(id)?.stage === 'removed';
  const recordings = own.filter((element) => element.stage === 'removed' && before.get(element.id) !== element);
  const toItem = (element: Element): Properties => ({
    id: element.id,
    key: toKey(element.slot),
    properties: toRecording(element),
  });
  const match = `MATCH (:Cluster {_key: c.key})-[:${recordType}]->(o:Recording) WHERE elementId(o) = c.id`;
  await write(run, `${match} SET o = c.properties`, recordings.filter(({ id }) => isRecording(id)).map(toItem));
  await write(
    run,
    `MATCH (n:Cluster {_key: c.key}) CREATE (n)-[:${recordType}]->(o:Recording) SET o = c.properties`,
    recordings.filter(({ id }) => !isRecording(id)).map(toItem),
  );
  await write(
    run,
    `${match} DETACH DELETE o`,
    [...before.values()]
      .filter(
        (element) => !isLink(element) && element.stage === 'removed' && after.get(element.id)?.stage !== 'removed',
      )
      .map((element) => ({ id: element.id, key: toKey(element.slot) })),
  );
}

/**
 * Applies changes in one transaction, and returns the refused ones.
 *
 * It locks the clusters, compares the revisions and works out the result in memory. So a value can move from the
 * cluster to its history while its draft takes the place, in whatever order the changes come.
 */
export async function commitElements(
  client: CypherClient,
  findFields: FindFields,
  changes: readonly ElementChange[],
): Promise<readonly ElementChange[]> {
  if (changes.length === 0) {
    return [];
  }
  const keys = [...new Set(changes.map(({ element }) => toKey(element.slot)))].sort();
  const added = changes.flatMap(({ type, element }) =>
    type === 'add' && element.slot.target ? [element.slot.target] : [],
  );
  const targets = [...new Set(added.map(toKey))];
  const ids = changes.flatMap((change) => (change.type === 'add' ? [] : [change.element.id]));
  const types = new Set(
    changes.flatMap(({ element: { slot } }) =>
      slot.target ? (findFields(slot.cluster).links.get(slot.field) ?? []) : [],
    ),
  );

  return client.transaction(async (run) => {
    await lockClusters(run, [...keys, ...targets]);
    const locked = await run(countStatement, { keys: [...new Set([...keys, ...targets])] });
    const revisions = new Map(locked.map(({ key, change }) => [key as string, change as number]));

    const rows = (await run(loadStatement, { keys, ids })) as unknown as {
      key: string;
      node: Properties;
      drafts: Properties[];
      recordings: Stored[];
    }[];
    const links = types.size > 0 ? await run(loadLinksStatement, { keys, ids, targets, types: [...types] }) : [];
    const before = new Map(
      [
        ...rows.flatMap(({ key, node, drafts, recordings }) => {
          const ref = fromKey(key);
          return toPropertyElements(ref, findFields(ref.cluster).properties, node, drafts, recordings);
        }),
        ...(links as unknown as LinkRow[]).map(toLink),
      ].map((element) => [element.id, element]),
    );

    let result = applyChanges(changes, before, revisions);
    const overfull = findOverfull(result.elements.values());
    if (overfull.size > 0) {
      const isKept = ({ element }: ElementChange): boolean => !overfull.has(formatSlot(element.slot));
      const rest = applyChanges(changes.filter(isKept), before, revisions);
      result = { ...rest, refused: new Set(changes.filter((one) => !isKept(one) || rest.refused.has(one))) };
    }
    await writeLinks(run, findFields, before, result.elements);
    await writeProperties(run, before, result.elements);
    return changes.filter((change) => result.refused.has(change));
  });
}
