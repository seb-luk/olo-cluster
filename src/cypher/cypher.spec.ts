import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import neo4j from 'neo4j-driver';
import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { Result } from 'olo-message';
import type { Neo4jClient } from 'olo-neo4j-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createClusters } from '../create-clusters.js';
import type { ClusterDefinition } from '../define-cluster.js';
import { defineCluster, getFields } from '../define-cluster.js';
import { diskModule } from '../disk/index.js';
import type { Slot } from '../element.js';
import { describeEntity } from '../entity.shared.js';
import { group, link, property } from '../fields.js';
import type { FindCondition, HomeModule } from '../module.js';
import { describeHome, describeLinks, describeModule, describeMoveHead, testHeads } from '../module.shared.js';
import { createTestDatabase } from '../mongodb/database.shared.js';
import { mongodbModule } from '../mongodb/index.js';
import { clearDatabase, createTestClient, hasDatabase, testPassword } from './database.shared.js';
import { compileFind } from './find.js';
import { cypherModule } from './index.js';

// A Neo4j that has just started plans each query for the first time, which took more than 8 seconds in CI.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The specs of the engine run a second time here, with a graph for everything that a graph can hold.
const client = hasDatabase ? createTestClient() : undefined;

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

vi.mock('../memory/index.js', async (importOriginal) => {
  const { memoryModule } = await importOriginal<typeof import('../memory/index.js')>();
  const createMixed = (): HomeModule => {
    const memory = memoryModule();
    if (!client) {
      return memory;
    }
    const graph = cypherModule(client);
    const inGraph = new Set<string>();
    let isReady = false;
    const isGraph = ({ cluster, field }: Slot): boolean => inGraph.has(`${cluster} ${field}`);
    // The specs limit what a module holds. One without links isn't a graph.
    const usesGraph = ({ holds }: HomeModule): boolean => holds.includes('link');
    return {
      ...memory,
      async setup(definitions: readonly ClusterDefinition[]) {
        await memory.setup(definitions);
        if (!usesGraph(this)) {
          return;
        }
        if (!isReady) {
          await clearDatabase(client);
          isReady = true;
        }
        for (const definition of definitions) {
          for (const { path, field } of getFields(definition)) {
            if (field.kind === 'property' || field.kind === 'link') {
              inGraph.add(`${definition.name} ${path}`);
            }
          }
        }
        await graph.setup(definitions);
      },
      async read(queries) {
        const found = await memory.read(queries);
        return usesGraph(this) ? [...found, ...(await graph.read(queries))] : found;
      },
      async commit(changes) {
        const own = changes.filter(({ element }) => isGraph(element.slot));
        const others = changes.filter(({ element }) => !isGraph(element.slot));
        const refused = new Set([...(await graph.commit(own)), ...(await memory.commit(others))]);
        return changes.filter((change) => refused.has(change));
      },
      heads(query) {
        return (usesGraph(this) ? graph : memory).heads(query);
      },
      commitHeads(changes) {
        return (usesGraph(this) ? graph : memory).commitHeads(changes);
      },
      async moveHead(head, to) {
        return (usesGraph(this) ? graph : memory).moveHead?.(head, to) ?? false;
      },
    };
  };
  return { memoryModule: createMixed };
});

// All specs with the database are in this file, because files run at the same time.
describe.skipIf(!client)('with a database', () => {
  const database = client as Neo4jClient;
  beforeAll(() => database.verify(), 60_000);
  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  const create = async (): Promise<HomeModule> => {
    await clearDatabase(database);
    return cypherModule(database);
  };
  /** Its clusters exist as soon as it is set up. */
  const createFilled = async (): Promise<HomeModule> => {
    const module = await create();
    let isFilled = false;
    return {
      ...module,
      async setup(definitions) {
        await module.setup(definitions);
        if (!isFilled) {
          await module.commitHeads(testHeads.map((head) => ({ type: 'add', head })));
          isFilled = true;
        }
      },
    };
  };

  describeModule('cypherModule', createFilled, { kind: 'property' });
  describeLinks('cypherModule', createFilled);
  describeHome('cypherModule', create);
  describeMoveHead('cypherModule', create);

  describe('the graph', () => {
    const EntityCluster = defineCluster({
      name: 'entity',
      id: OloId,
      storeBy: ['universe', 'name'],
      fields: {
        role: property(z.string(), { indexed: true }),
        scale: property(z.array(z.number())),
        about: group({ grade: property(z.string()) }),
        friends: link('FRIEND', { to: ['entity'], many: true, properties: z.object({ since: z.number() }) }),
      },
    });
    const createStore = () =>
      createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [cypherModule(database)] });
    let clusters: ReturnType<typeof createStore>;
    const sam = 'lotr/sam';

    beforeEach(async () => {
      await clearDatabase(database);
      clusters = createStore();
      await clusters.setup();
    });

    it('can be queried directly: current values on the node, drafts and old values beside it', async () => {
      await clusters.entity.create('lotr/frodo', {});
      await clusters.entity.create(sam, {
        role: 'cook',
        friends: [{ cluster: 'entity', id: 'lotr/frodo', properties: { since: 1 } }],
      });
      await clusters.entity.publish(sam);
      await clusters.entity.save(sam, { role: 'gardener' });
      await clusters.entity.publish(sam);
      await clusters.entity.save(sam, { role: 'mayor' });
      const rows = await database.run(`
        MATCH (n:Entity {universe: 'lotr', name: 'sam', role: 'gardener'})-[f:FRIEND {since: 1}]->(t:Entity)
        MATCH (n)-[:RECORD]->(d:Draft), (n)-[:RECORD]->(o:Recording)
        RETURN n._stage AS stage, n._versions AS versions, t.name AS friend, f._stage AS link, d.role AS draft,
          o.role AS old, o._published < o._removed AS ended`);
      expect(rows).toEqual([
        {
          stage: 'public',
          versions: ['0.1', '0.2'],
          friend: 'frodo',
          link: 'public',
          draft: 'mayor',
          old: 'cook',
          ended: true,
        },
      ]);

      // Nothing is left behind, neither by a publish nor by a purge.
      await clusters.entity.publish(sam);
      expect(await database.run('MATCH (d:Draft) RETURN d')).toEqual([]);
      await clusters.entity.purge(sam);
      expect(await database.run('MATCH (n:Cluster|Draft|Recording) RETURN n._key AS key')).toEqual([
        { key: 'entity/lotr/frodo' },
      ]);
    });

    it('reads heads that were stored before versions had a name, and adds to them', async () => {
      await clusters.entity.create(sam, { role: 'cook' });
      await clusters.entity.publish(sam);
      await database.run('MATCH (n:Entity) REMOVE n._by, n._publishingBy');
      const names = async () => (await clusters.entity.versions(sam)).content?.map(({ by }) => by);
      expect(await names()).toEqual([undefined]);
      await clusters.entity.save(sam, { role: 'mayor' });
      await clusters.entity.publish(sam, { by: 'person:sam' });
      expect(await names()).toEqual([undefined, 'person:sam']);
    });

    it('marks a deprecated cluster on its node', async () => {
      await clusters.entity.create(sam, { role: 'cook' });
      await clusters.entity.publish(sam);
      await clusters.entity.remove(sam);
      const visible =
        "MATCH (n:Entity {role: 'cook'}) WHERE n._stage IN ['public', 'deprecated'] RETURN n._stage AS stage";
      expect(await database.run(visible)).toEqual([{ stage: 'deprecated' }]);
      await clusters.entity.publish(sam);
      expect(await database.run(visible)).toEqual([]);
    });

    it('keeps numbers, lists, fields in groups, and ids of any text', async () => {
      const id = { id: 7, universe: 'a/b%2F', name: "x'}) DETACH DELETE (n) //`" };
      const fields = { role: '`"\\\'$', scale: [1, 2.5], about: { grade: 'good' } };
      await clusters.entity.create(id, fields);
      await clusters.entity.publish(id);
      const select = { role: true, scale: true, about: true } as const;
      expect((await clusters.entity.read(id, { select })).content).toMatchObject({ head: { id }, fields });
      // By another key, and with the number as text.
      expect((await clusters.entity.read({ id: 7 }, { select })).content?.fields).toEqual(fields);
      expect((await clusters.entity.read('7', { select })).content?.fields).toEqual(fields);
      await clusters.entity.save(id, { scale: [] });
      const recent = await clusters.entity.read(id, { select, version: 'recent' });
      expect(recent.content?.fields.scale).toEqual([]);
    });

    it('narrows down a search in the database, with an index', async () => {
      const module = cypherModule(database);
      await module.setup([EntityCluster]);
      for (const [name, role] of Object.entries({ sam: 'cook', frodo: 'hero', merry: 'hero' })) {
        await clusters.entity.create(`lotr/${name}`, { role });
        await clusters.entity.publish(`lotr/${name}`);
      }
      await clusters.entity.save('lotr/frodo', {
        friends: { add: [{ cluster: 'entity', id: sam, properties: { since: 1 } }] },
      });
      const search = async (where: FindCondition[], view: 'current' | 'recent') =>
        (await module.heads({ find: { cluster: 'entity', where, view } })).map(({ key }) => key[1]);
      const isHero: FindCondition = { type: 'property', field: 'role', values: ['hero'] };
      const isFriend: FindCondition = {
        type: 'link',
        field: 'friends',
        targets: [{ cluster: 'entity', key: ['lotr', 'sam'] }],
      };
      expect(await search([isHero], 'current')).toEqual(['frodo', 'merry']);
      expect(await search([isHero, isFriend], 'recent')).toEqual(['frodo']);
      expect(await search([isHero, isFriend], 'current')).toEqual([]);

      const { statement, parameters } = compileFind(EntityCluster, {
        cluster: 'entity',
        where: [isHero],
        view: 'current',
      });
      const driver = neo4j.driver(process.env['NEO4J_TEST_URL'] as string, neo4j.auth.basic('neo4j', testPassword));
      const { summary } = await driver.executeQuery(`CYPHER 25 EXPLAIN ${statement}`, parameters);
      await driver.close();
      const plan = JSON.stringify(summary.plan);
      expect(plan).toContain('NodeIndexSeek');
      expect(plan).not.toContain('AllNodesScan');
    });

    it('finds clusters by every key with an index, also by a key that was added later', async () => {
      await clusters.entity.create({ id: 7, universe: 'lotr', name: 'sam' }, {});
      class NewId extends defineId({ keys: [['id'], ['universe', 'name'], ['name']] }) {}
      const NewCluster = defineCluster({
        name: 'entity',
        id: NewId,
        storeBy: ['universe', 'name'],
        fields: EntityCluster.fields,
      });
      const drop = () => database.run('DROP CONSTRAINT `entity_key/name` IF EXISTS');
      await drop();
      try {
        const store = createClusters({
          definitions: [NewCluster],
          locales: AppLocale,
          modules: [cypherModule(database)],
        });
        await store.setup();
        expect((await store.entity.head({ name: 'sam' })).content?.id).toEqual({
          id: 7,
          universe: 'lotr',
          name: 'sam',
        });
        expect((await store.entity.create({ universe: 'got', name: 'sam' }, {})).messages[0]?.id).toBe(
          'contentManagement_idUnavailable',
        );
        const driver = neo4j.driver(process.env['NEO4J_TEST_URL'] as string, neo4j.auth.basic('neo4j', testPassword));
        for (const property of ['_key/id', '_key/name']) {
          const { summary } = await driver.executeQuery(`EXPLAIN MATCH (n:Entity {\`${property}\`: $key}) RETURN n`, {
            key: '7',
          });
          expect(JSON.stringify(summary.plan)).toContain('NodeUniqueIndexSeek');
        }
        await driver.close();
      } finally {
        await drop();
      }
    });

    it('can be set up by several processes at once', async () => {
      const kinds = Array.from({ length: 5 }, (_, round) => `race${round}`);
      try {
        for (const name of kinds) {
          const Racing = defineCluster({
            name,
            id: OloId,
            storeBy: ['universe', 'name'],
            fields: { [name]: property(z.string(), { indexed: true }) },
          });
          await Promise.all(Array.from({ length: 6 }, () => cypherModule(database).setup([Racing])));
          const names = (await database.run('SHOW INDEXES YIELD name')).map((row) => row['name']);
          expect(names).toEqual(expect.arrayContaining([`${name}_key/id`, `${name}_${name}`, `draft_${name}`]));
        }
      } finally {
        for (const name of kinds) {
          await database.run(`DROP CONSTRAINT \`${name}_key/id\` IF EXISTS`);
          await database.run(`DROP INDEX \`${name}_${name}\` IF EXISTS`);
          await database.run(`DROP INDEX \`draft_${name}\` IF EXISTS`);
        }
      }
    }, 30_000);

    it('shows every value while it moves to the history', async () => {
      await clusters.entity.create(sam, { role: '0' });
      await clusters.entity.publish(sam);
      const roles: unknown[] = [];
      let isDone = false;
      const read = async () => {
        while (!isDone) {
          roles.push((await clusters.entity.read(sam, { select: { role: true } })).content?.fields.role);
        }
      };
      // For a while, and not a number of times, because a slow computer would take too long.
      const end = Date.now() + 6000;
      const publish = async () => {
        for (let count = 1; Date.now() < end; count += 1) {
          await clusters.entity.save(sam, { role: String(count) });
          await clusters.entity.publish(sam);
        }
      };
      await Promise.all([publish().finally(() => (isDone = true)), ...Array.from({ length: 4 }, read)]);
      expect(roles).not.toEqual([]);
      expect(roles.filter((role) => role === undefined)).toEqual([]);
    });

    it('loses nothing if many write at once', async () => {
      const names = Array.from({ length: 8 }, (_, index) => `lotr/friend${index}`);
      const created = await Promise.all([...names, ...names].map((id) => clusters.entity.create(id, { role: 'a' })));
      // Each id was created twice at once, and only one of the two can have it.
      expect(created.filter((result) => Result.isSuccess(result))).toHaveLength(names.length);
      await clusters.entity.create(sam, {});
      await clusters.entity.publish(sam);

      await Promise.all([
        ...names.map((id) =>
          clusters.entity.save(sam, { friends: { add: [{ cluster: 'entity', id, properties: { since: 1 } }] } }),
        ),
        ...['b', 'c', 'd'].map((role) => clusters.entity.save(sam, { role })),
        clusters.entity.publish(sam),
        clusters.entity.publish(sam),
      ]);
      await clusters.entity.publish(sam);
      const { content } = await clusters.entity.read(sam, { select: { friends: true, role: true }, version: 'recent' });
      expect(content?.fields.friends).toHaveLength(names.length);
      expect(['b', 'c', 'd']).toContain(content?.fields.role);
      expect(await clusters.repair()).toBe(0);
      // The periods of the old values follow each other without a gap or an overlap.
      const versions = (await clusters.entity.versions(sam)).content ?? [];
      expect(new Set(versions.map(({ published }) => published)).size).toBe(versions.length);
      expect(
        await database.run('MATCH (n:Cluster)-[r:FRIEND]->(t) WITH t, count(r) AS links WHERE links > 1 RETURN t'),
      ).toEqual([]);
    }, 30_000);

    it('takes links and heads of clusters that are purged at the same time', async () => {
      for (let round = 0; round < 5; round += 1) {
        await clusters.entity.create('lotr/gollum', {});
        await clusters.entity.create(sam, {});
        await Promise.allSettled([
          clusters.entity.save(sam, { friends: [{ cluster: 'entity', id: 'lotr/gollum', properties: { since: 1 } }] }),
          clusters.entity.purge('lotr/gollum'),
        ]);
        await clusters.repair();
        expect((await clusters.entity.head('lotr/gollum')).content).toBeUndefined();
        const { content } = await clusters.entity.read(sam, { select: { friends: true }, version: 'recent' });
        expect(content?.fields.friends).toEqual([]);
        await clusters.entity.purge(sam);
      }
      expect(await database.run('MATCH (n:Cluster|Draft|Recording) RETURN n')).toEqual([]);
    }, 30_000);
  });

  // The combination that a real app has.
  const documents = createTestDatabase('set', 'olo-cluster-entity');
  if (documents) {
    let directory: string | undefined;
    const removeFiles = () => directory && rm(directory, { recursive: true, force: true });
    describeEntity(
      'in Neo4j, MongoDB and on disk',
      async () => {
        await Promise.all([clearDatabase(database), documents.clear(), removeFiles()]);
        directory = await mkdtemp(join(tmpdir(), 'olo-cluster-entity-'));
        return [cypherModule(database), mongodbModule(documents.client), diskModule({ directory })];
      },
      () => Promise.all([documents.close(), removeFiles()]),
    );
  }

  // Each in a group of its own, so that the hooks of one don't run for the others.
  describe('the engine: read', () => import('../read.spec.js').then(() => undefined));
  describe('the engine: find', () => import('../find.spec.js').then(() => undefined));
  describe('the engine: write', () => import('../write.spec.js').then(() => undefined));
  describe('the engine: stages', () => import('../stages.spec.js').then(() => undefined));
  describe('the engine: versions', () => import('../versioned.spec.js').then(() => undefined));
});
