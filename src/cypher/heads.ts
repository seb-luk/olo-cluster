import type { ClusterDefinition } from '../define-cluster.js';
import { getStorageKey, sharesKey } from '../define-cluster.js';
import type { Head, HeadChange, HeadQuery, NewHead } from '../module.js';
import { toKey } from '../storage-key.js';
import { type CypherClient, type CypherRun, lockClusters } from './client.js';
import { compileFind } from './find.js';
import {
  fromHeadProperties,
  getOtherKeys,
  type Properties,
  quote,
  recordType,
  toHeadProperties,
  toKeyProperties,
  toLabel,
  toNewHeadProperties,
} from './layout.js';

/** Finds the definition of a kind of cluster by its name. */
export type FindDefinition = (cluster: string) => ClusterDefinition;

const byKeyStatement = 'UNWIND $keys AS key MATCH (n:Cluster {_key: key}) RETURN properties(n) AS head';

const toHead = (row: Properties): Head => fromHeadProperties(row['head'] as Properties);

/** Finds the heads that have the same values as one of the ids for any key. Every key has an index. */
async function findByKeys(run: CypherRun, definition: ClusterDefinition, ids: readonly unknown[]): Promise<Head[]> {
  const cluster = definition.name;
  const keys = ids.flatMap((id) => {
    const key = getStorageKey(definition, id);
    return key ? [toKey({ cluster, key })] : [];
  });
  const others = ids.map((id) => toKeyProperties(definition, id));

  const rows = keys.length > 0 ? await run(byKeyStatement, { keys }) : [];
  for (const { property } of getOtherKeys(definition)) {
    const values = others.flatMap((one) => one[property] ?? []);
    if (values.length > 0) {
      const statement = `UNWIND $keys AS key MATCH (n:${quote(toLabel(cluster))} {${quote(property)}: key}) RETURN properties(n) AS head`;
      rows.push(...(await run(statement, { keys: values })));
    }
  }
  return [...new Map(rows.map(toHead).map((head) => [toKey(head), head])).values()];
}

export async function readHeads(
  client: CypherClient,
  findDefinition: FindDefinition,
  query: HeadQuery,
): Promise<Head[]> {
  if ('find' in query) {
    const { statement, parameters } = compileFind(findDefinition(query.find.cluster), query.find);
    return (await client.run(statement, parameters)).map(toHead);
  }
  if ('ids' in query) {
    // One key is enough to be found, but an id with another value for an earlier key means something else.
    const { id: idClass } = findDefinition(query.cluster);
    const heads = await findByKeys(client.run, findDefinition(query.cluster), query.ids);
    return heads.filter((head) => query.ids.some((id) => idClass.isSame(head.id, id)));
  }
  if ('refs' in query) {
    const keys = [...new Set(query.refs.map(toKey))];
    return keys.length > 0 ? (await client.run(byKeyStatement, { keys })).map(toHead) : [];
  }
  const statement =
    'unfinished' in query
      ? 'MATCH (n:Unfinished) RETURN properties(n) AS head'
      : 'MATCH (n:Cluster) RETURN properties(n) AS head LIMIT 1';
  return (await client.run(statement)).map(toHead);
}

const isUnfinished = ({ publishing, purging }: Partial<Head>): boolean => publishing !== undefined || purging === true;

/** How often to try again if somebody else takes an id at the same time. */
const maxAttempts = 3;

const isConstraintError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'kind' in error && error.kind === 'constraint';

/**
 * If somebody else takes an id between the check and the write, the constraint refuses the whole transaction. The next
 * attempt finds the id and tells what is refused.
 */
async function runAgain<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt === maxAttempts || !isConstraintError(error)) {
        throw error;
      }
    }
  }
}

/** Applies all changes in one transaction, or none if one is refused. Returns the refused ones. */
export async function commitHeads(
  client: CypherClient,
  findDefinition: FindDefinition,
  changes: readonly HeadChange[],
): Promise<readonly HeadChange[]> {
  if (changes.length === 0) {
    return [];
  }
  const added = changes.flatMap((change) => (change.type === 'add' ? [change.head] : []));
  const existing = changes.flatMap((change) => (change.type === 'add' ? [] : [change.head]));

  const commit = async (run: CypherRun): Promise<readonly HeadChange[]> => {
    const kinds = [...new Set(added.map(({ cluster }) => cluster))].sort();
    // The place is looked up as well, because the id of a head isn't necessarily where it is stored.
    const taken = added.length > 0 ? (await run(byKeyStatement, { keys: added.map(toKey) })).map(toHead) : [];
    for (const kind of kinds) {
      const ids = added.filter(({ cluster }) => cluster === kind).map(({ id }) => id);
      taken.push(...(await findByKeys(run, findDefinition(kind), ids)));
    }
    const existingKeys = existing.map(toKey);
    await lockClusters(run, existingKeys);
    const locked =
      existing.length > 0
        ? await run(
            'UNWIND $keys AS key MATCH (n:Cluster {_key: key}) REMOVE n._lock RETURN key, n._revision AS revision',
            { keys: [...new Set(existingKeys)] },
          )
        : [];
    const revisions = new Map(locked.map(({ key, revision }) => [key, revision]));

    const accepted: Head[] = [];
    const refused = changes.filter((change) => {
      const { head } = change;
      if (change.type !== 'add') {
        const isKnown = revisions.get(toKey(head)) === change.head.revision;
        revisions.delete(toKey(head));
        return !isKnown;
      }
      const isTaken = [...taken, ...accepted].some(
        (other) =>
          toKey(other) === toKey(head) ||
          (other.cluster === head.cluster && sharesKey(findDefinition(head.cluster), other.id, head.id)),
      );
      accepted.push({ ...change.head, revision: 1 });
      return isTaken;
    });
    if (refused.length > 0) {
      return refused;
    }

    if (added.length > 0) {
      await run('UNWIND $items AS c CREATE (n:Cluster:$(c.label)) SET n = c.properties', {
        items: added.map((head) => ({
          label: toLabel(head.cluster),
          properties: toNewHeadProperties(findDefinition(head.cluster), head),
        })),
      });
    }
    const updates = changes.flatMap((change) => (change.type === 'update' ? [change] : []));
    const marks = [
      ...added.map((head) => ({ key: toKey(head), properties: {}, unfinished: isUnfinished(head) })),
      ...updates.map(({ head, set }) => ({
        key: toKey(head),
        properties: { ...toHeadProperties(set), _revision: head.revision + 1 },
        unfinished: isUnfinished({ ...head, ...set }),
      })),
    ];
    if (marks.length > 0) {
      await run(
        `UNWIND $items AS c
        MATCH (n:Cluster {_key: c.key})
        SET n += c.properties
        FOREACH (_ IN CASE WHEN c.unfinished THEN [1] ELSE [] END | SET n:Unfinished)
        FOREACH (_ IN CASE WHEN c.unfinished THEN [] ELSE [1] END | REMOVE n:Unfinished)`,
        { items: marks },
      );
    }
    const deleted = changes.flatMap(({ type, head }) => (type === 'delete' ? [toKey(head)] : []));
    if (deleted.length > 0) {
      await run(
        `UNWIND $keys AS key
        MATCH (n:Cluster {_key: key})
        OPTIONAL MATCH (n)-[:${recordType}]->(record)
        DETACH DELETE record, n`,
        { keys: deleted },
      );
    }
    return [];
  };

  return runAgain(() => client.transaction(commit));
}

/** Gives a node another id. Its elements and all links stay, and the links that lead to it count as changed. */
export async function moveHead(
  client: CypherClient,
  findDefinition: FindDefinition,
  head: Head,
  { key, id }: Pick<NewHead, 'key' | 'id'>,
): Promise<boolean> {
  const definition = findDefinition(head.cluster);
  const from = toKey(head);
  const to = toKey({ cluster: head.cluster, key });
  return runAgain(() =>
    client.transaction(async (run) => {
      await lockClusters(run, [from]);
      const others = await findByKeys(run, definition, [id]);
      const isTaken = (await run(byKeyStatement, { keys: [to] })).length > 0;
      if (isTaken || others.some((other) => toKey(other) !== from)) {
        return false;
      }
      const moved = await run(
        `MATCH (n:Cluster {_key: $from})
        WHERE n._revision = $revision
        SET n += $properties
        RETURN n._key AS key`,
        {
          from,
          revision: head.revision,
          properties: {
            ...(id as Properties),
            ...toKeyProperties(definition, id),
            _key: to,
            _id: Object.keys(id as Properties),
            _revision: head.revision + 1,
          },
        },
      );
      await run('MATCH (n:Cluster) WHERE n._key IN $keys REMOVE n._lock', { keys: [from, to] });
      await run('MATCH (:Cluster {_key: $to})<-[r]-(:Cluster) SET r._revision = r._revision + 1', { to });
      return moved.length > 0;
    }),
  );
}
