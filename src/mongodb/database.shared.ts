import { MongoClient as Driver } from 'mongodb';
import { createMongoClient, type MongoClient } from 'olo-mongo-client';
import type { ClusterDefinition } from '../define-cluster.js';
import { getFields } from '../define-cluster.js';
import type { Slot } from '../element.js';
import type { HomeModule } from '../module.js';
import { mongodbModule } from './index.js';

// See compose.yaml in the root of the monorepo for the databases.
const {
  MONGO_TEST_URL: setUrl,
  MONGO_SINGLE_TEST_URL: singleUrl,
  MONGO_TEST_PASSWORD: password = 'olo-test-only',
  CI,
} = process.env;
if (!setUrl || !singleUrl) {
  if (CI) {
    throw new Error('MONGO_TEST_URL or MONGO_SINGLE_TEST_URL is missing. These specs must not be skipped in CI.');
  }
  console.warn('The specs with MongoDB are skipped. Set MONGO_TEST_URL and MONGO_SINGLE_TEST_URL to run them.');
}

/** A database that belongs to one file of specs, because files run at the same time. */
export interface TestDatabase {
  readonly client: MongoClient;
  /** The driver, for what the client can't do. */
  readonly driver: Driver;
  readonly name: string;
  clear(): Promise<void>;
  close(): Promise<void>;
}

/** `undefined` if there is no server of this kind. A replica set has transactions, a single server has none. */
export function createTestDatabase(kind: 'set' | 'single', name = `olo-cluster-${kind}`): TestDatabase | undefined {
  const url = kind === 'set' ? setUrl : singleUrl;
  if (!url) {
    return undefined;
  }
  const login = kind === 'single' ? { user: 'olo', password } : {};
  const client = createMongoClient({ url, database: name, ...login });
  const driver = new Driver(url, kind === 'single' ? { auth: { username: 'olo', password } } : {});
  return {
    client,
    driver,
    name,
    async clear() {
      // The collections stay, because creating their indexes again takes much longer.
      const database = driver.db(name);
      await Promise.all(['clusters', 'elements'].map((one) => database.collection(one).deleteMany({})));
    },
    async close() {
      await driver.db(name).dropDatabase();
      await Promise.all([client.close(), driver.close()]);
    },
  };
}

/** Replaces the memory module in the specs of the engine: whatever MongoDB can hold is there, the rest in memory. */
export const createMixedModule =
  (memoryModule: () => HomeModule, database: TestDatabase | undefined): (() => HomeModule) =>
  () => {
    const memory = memoryModule();
    if (!database) {
      return memory;
    }
    const mongo = mongodbModule(database.client);
    const inMongo = new Set<string>();
    let isReady = false;
    const isInMongo = ({ cluster, field }: Slot): boolean => inMongo.has(`${cluster} ${field}`);
    // The specs limit what a module holds. One without contents isn't a document database.
    const usesMongo = ({ holds }: HomeModule): boolean => holds.includes('content');
    return {
      ...memory,
      async setup(definitions: readonly ClusterDefinition[]) {
        await memory.setup(definitions);
        if (!usesMongo(this)) {
          return;
        }
        if (!isReady) {
          await database.clear();
          isReady = true;
        }
        for (const definition of definitions) {
          for (const { path, field } of getFields(definition)) {
            if (field.kind === 'property' || field.kind === 'content') {
              inMongo.add(`${definition.name} ${path}`);
            }
          }
        }
        await mongo.setup(definitions);
      },
      async read(queries) {
        const found = await memory.read(queries);
        return usesMongo(this) ? [...found, ...(await mongo.read(queries))] : found;
      },
      async commit(changes) {
        const own = changes.filter(({ element }) => isInMongo(element.slot));
        const others = changes.filter(({ element }) => !isInMongo(element.slot));
        const refused = new Set([...(await mongo.commit(own)), ...(await memory.commit(others))]);
        return changes.filter((change) => refused.has(change));
      },
      heads(query) {
        return (usesMongo(this) ? mongo : memory).heads(query);
      },
      commitHeads(changes) {
        return (usesMongo(this) ? mongo : memory).commitHeads(changes);
      },
      async move(from, to) {
        await memory.move?.(from, to);
        if (usesMongo(this)) {
          await mongo.move?.(from, to);
        }
      },
    };
  };
