/** Stores properties and contents in MongoDB. */

import { type ClusterDefinition, getFields } from '../define-cluster.js';
import type { HomeModule } from '../module.js';
import type { MongoClient } from './client.js';
import { commitElements, type FindKind, moveElements, readElements } from './elements.js';
import { commitHeads, readHeads } from './heads.js';
import { elementCollection, headCollection, toKeyNames, toKeys } from './layout.js';

export type { MongoChange, MongoChangeResult, MongoClient, MongoDocument, MongoSteps } from './client.js';

const createIndexes = async (client: MongoClient): Promise<void> => {
  await client.createIndexes(elementCollection, [
    { name: 'cluster', fields: { ref: 1, field: 1 } },
    {
      name: 'slot',
      fields: { ref: 1, field: 1, locale: 1, stage: 1 },
      unique: true,
      where: { stage: { $in: ['draft', 'public', 'deprecated'] } },
    },
    // One for all properties, because a collection can have only 64 indexes.
    {
      name: 'property',
      fields: { cluster: 1, field: 1, property: 1 },
      where: { property: { $exists: true } },
    },
  ]);
  await client.createIndexes(headCollection, [
    // It makes every key of an id unique, however many there are.
    { name: 'keys', fields: { keys: 1 }, unique: true },
    { name: 'cluster', fields: { cluster: 1, _id: 1 } },
    { name: 'unfinished', fields: { unfinished: 1 }, where: { unfinished: true } },
  ]);
};

/** Clusters may be older than a key that was added to the definition. */
async function updateKeys(client: MongoClient, definition: ClusterDefinition): Promise<void> {
  const keyNames = toKeyNames(definition);
  const outdated = await client.find(
    headCollection,
    { cluster: definition.name, keyNames: { $ne: keyNames } },
    { fields: ['id'] },
  );
  const results = await client.write(
    outdated.map(({ _id, id }) => ({
      type: 'update',
      collection: headCollection,
      filter: { _id },
      set: { keys: toKeys(definition, id), keyNames },
    })),
  );
  const taken = results.indexOf('taken');
  if (taken !== -1) {
    throw new Error(
      `The cluster "${outdated[taken]?._id}" has the same values for a key of its id as another one, so the key can't be used.`,
    );
  }
}

/**
 * Keeps contents in MongoDB, and also properties and the heads of clusters if there is no graph.
 *
 * It uses the collections `elements` and `clusters`. With a replica set, several clusters are published at once.
 *
 * @example
 * const clusters = createClusters({ definitions, locales, modules: [mongodbModule(mongoClient)] });
 */
export function mongodbModule(client: MongoClient): HomeModule {
  let definitions: ReadonlyMap<string, ClusterDefinition> = new Map();

  const findDefinition = (cluster: string): ClusterDefinition => {
    const definition = definitions.get(cluster);
    if (!definition) {
      throw new Error(`There is no definition for the cluster "${cluster}". Was setup called?`);
    }
    return definition;
  };
  const findKind: FindKind = (cluster, name) => {
    const kind = getFields(findDefinition(cluster)).find(({ path }) => path === name)?.field.kind;
    if (kind !== 'property' && kind !== 'content') {
      throw new Error(`MongoDB can't hold the field "${name}" of the cluster "${cluster}".`);
    }
    return kind;
  };

  return {
    holds: ['property', 'content'],

    async setup(all) {
      await createIndexes(client);
      for (const definition of all) {
        await updateKeys(client, definition);
      }
      definitions = new Map(all.map((definition) => [definition.name, definition]));
    },

    read: (queries) => readElements(client, queries),
    commit: (changes) => commitElements(client, findKind, changes),
    heads: (query) => readHeads(client, findDefinition, query),
    commitHeads: (changes) => commitHeads(client, findDefinition, changes),
    // Without `moveHead`: as the home, it can't give a cluster another id so far.
    move: (from, to) => moveElements(client, from, to),
  };
}
