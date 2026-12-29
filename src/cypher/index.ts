/** Stores properties and links in a graph database that speaks Cypher 25, such as Neo4j. */

import { type ClusterDefinition, getFields, getIdKeys } from '../define-cluster.js';
import type { HomeModule } from '../module.js';
import type { CypherClient } from './client.js';
import { commitElements, type GraphFields, getGraphFields, readElements } from './elements.js';
import { commitHeads, moveHead, readHeads } from './heads.js';
import {
  getOtherKeys,
  type Properties,
  quote,
  recordType,
  reservedLabels,
  toKeyProperties,
  toLabel,
} from './layout.js';

export type { CypherClient, CypherRow, CypherRun } from './client.js';

/** Throws a `TypeError` if a definition uses a name that the module needs itself. */
const checkNames = (definition: ClusterDefinition): void => {
  const label = toLabel(definition.name);
  if (reservedLabels.includes(label)) {
    throw new TypeError(
      `A cluster can't be named "${definition.name}" in a graph, because the module uses the label "${label}".`,
    );
  }
  for (const { path, field } of getFields(definition)) {
    if (field.kind === 'link' && field.type === recordType) {
      throw new TypeError(
        `The link "${path}" of "${definition.name}" can't have the type "${recordType}", because the module uses it.`,
      );
    }
  }
  const names = getIdKeys(definition).flat();
  const reserved = names.find((name) => name.startsWith('_'));
  if (reserved !== undefined) {
    throw new TypeError(
      `The id of "${definition.name}" can't have the field "${reserved}" in a graph, because the module uses "_" itself.`,
    );
  }
  const shared = names.find((name) => Object.hasOwn(definition.fields, name));
  if (shared !== undefined) {
    throw new TypeError(
      `The id and a field of "${definition.name}" are both named "${shared}", but a graph stores both in one place.`,
    );
  }
};

/**
 * Creates a constraint or an index if it is missing. If several processes start at the same time, `IF NOT EXISTS` isn't
 * enough: the statement can still fail because another process was faster. Then the result is what was wanted.
 */
async function createSchema(client: CypherClient, kind: 'CONSTRAINT' | 'INDEX', name: string, rest: string) {
  try {
    await client.run(`CREATE ${kind} ${quote(name)} IF NOT EXISTS ${rest}`);
  } catch (error) {
    const isUnavailable = (error as { kind?: unknown } | null)?.kind === 'unavailable';
    // A constraint has an index with the same name.
    if (isUnavailable || (await client.run('SHOW INDEXES YIELD name WHERE name = $name', { name })).length === 0) {
      throw error;
    }
  }
}

/** Makes every key of an id unique and fast to find. `_key` already does this for `storeBy`. */
async function createKeys(client: CypherClient, definition: ClusterDefinition): Promise<void> {
  const label = quote(toLabel(definition.name));
  const known = new Set((await client.run('SHOW CONSTRAINTS YIELD name')).map(({ name }) => name));
  const missing = getOtherKeys(definition)
    .map((key) => ({ ...key, constraint: `${definition.name}${key.property}` }))
    .filter(({ constraint }) => !known.has(constraint));
  if (missing.length === 0) {
    return;
  }
  // Clusters may be older than a key that was added to the definition.
  const rows = await client.run(`MATCH (n:${label}) RETURN n._key AS key, properties(n) AS properties`);
  const items = rows.map(({ key, properties }) => {
    const all = properties as Properties;
    const id = Object.fromEntries((all['_id'] as readonly string[]).map((name) => [name, all[name]]));
    return { key, properties: toKeyProperties(definition, id) };
  });
  if (items.length > 0) {
    await client.run('UNWIND $items AS c MATCH (n:Cluster {_key: c.key}) SET n += c.properties', { items });
  }
  for (const { property, constraint } of missing) {
    await createSchema(client, 'CONSTRAINT', constraint, `FOR (n:${label}) REQUIRE n.${quote(property)} IS UNIQUE`);
  }
}

/**
 * Keeps properties, links and the heads of clusters in a graph.
 *
 * A cluster is a node with its id and its published properties, and links are relationships. So the graph can be
 * queried directly as well.
 *
 * @example
 * const clusters = createClusters({ definitions, locales, modules: [cypherModule(neo4jClient)] });
 */
export function cypherModule(client: CypherClient): HomeModule {
  let definitions: ReadonlyMap<string, ClusterDefinition> = new Map();
  let fields: ReadonlyMap<string, GraphFields> = new Map();

  const find = <T>(map: ReadonlyMap<string, T>, cluster: string): T => {
    const found = map.get(cluster);
    if (!found) {
      throw new Error(`There is no definition for the cluster "${cluster}". Was setup called?`);
    }
    return found;
  };
  const findFields = (cluster: string): GraphFields => find(fields, cluster);
  const findDefinition = (cluster: string): ClusterDefinition => find(definitions, cluster);

  return {
    holds: ['property', 'link'],

    async setup(all) {
      all.forEach(checkNames);
      await createSchema(client, 'CONSTRAINT', 'cluster_key', 'FOR (n:Cluster) REQUIRE n._key IS UNIQUE');
      for (const definition of all) {
        await createKeys(client, definition);
        for (const { path, field } of getFields(definition)) {
          if (field.kind === 'property' && field.indexed) {
            const label = quote(toLabel(definition.name));
            await createSchema(client, 'INDEX', `${definition.name}_${path}`, `FOR (n:${label}) ON (n.${quote(path)})`);
            // All kinds share the nodes for drafts, so kinds with the same field share this index.
            await createSchema(client, 'INDEX', `draft_${path}`, `FOR (n:Draft) ON (n.${quote(path)})`);
          }
        }
      }
      await client.run('CALL db.awaitIndexes(60)');
      definitions = new Map(all.map((definition) => [definition.name, definition]));
      fields = new Map(all.map((definition) => [definition.name, getGraphFields(definition)]));
    },

    read: (queries) => readElements(client, findFields, queries),
    commit: (changes) => commitElements(client, findFields, changes),
    heads: (query) => readHeads(client, findDefinition, query),
    commitHeads: (changes) => commitHeads(client, findDefinition, changes),
    // Everything of a cluster hangs on its node, so it goes along with the head.
    move: async () => undefined,
    moveHead: (head, to) => moveHead(client, findDefinition, head, to),
  };
}
