import type { AnyBulkWriteOperation } from 'mongodb';
import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { Result } from 'olo-message';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createClusters } from '../create-clusters.js';
import { defineCluster } from '../define-cluster.js';
import type { Element } from '../element.js';
import { content, group, property } from '../fields.js';
import type { FindCondition, FindQuery, HeadChange, HomeModule } from '../module.js';
import { describeHome, describeModule, describeMove } from '../module.shared.js';
import type { TestDatabase } from './database.shared.js';
import { mongodbModule } from './index.js';

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.string(), { indexed: true }),
    tags: property(z.array(z.string()), { indexed: true }),
    meta: group({ text: content(z.json(), { localized: true }) }),
    body: content(z.json()),
  },
});

const sam = 'lotr/sam';
const german = { locale: 'de-DE' } as const;

/** All specs with one kind of server. A file that calls it also has to replace the memory module. */
export function describeMongodb(
  name: string,
  database: TestDatabase | undefined,
  { hasTransactions }: { hasTransactions: boolean },
): void {
  if (!database) {
    // Vitest also runs the function of a group that is skipped, so the specs can't be listed without a database.
    describe.skip(name, () => it('needs a database', () => undefined));
    return;
  }
  describe(name, () => {
    const { client, driver, name: databaseName, clear, close } = database;
    const collection = (of: 'clusters' | 'elements') =>
      driver.db(databaseName).collection<{ _id: string; [field: string]: unknown }>(of);

    beforeAll(() => client.verify(), 60_000);
    afterAll(close);

    const create = async (): Promise<HomeModule> => {
      await clear();
      return mongodbModule(client);
    };
    describeModule('mongodbModule', create);
    describeModule('mongodbModule with properties', create, { kind: 'property' });
    describeHome('mongodbModule', create);
    describeMove('mongodbModule', create);

    describe('the collections', () => {
      const createStore = () =>
        createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [mongodbModule(client)] });
      let clusters: ReturnType<typeof createStore>;
      let module: HomeModule;

      beforeEach(async () => {
        await clear();
        clusters = createStore();
        await clusters.setup();
        module = mongodbModule(client);
        await module.setup([EntityCluster]);
      });

      it('can be queried directly, and hold old values with their times', async () => {
        for (const role of ['cook', 'gardener']) {
          await clusters.entity
            .save(sam, { role })
            .then((result) => (Result.isSuccess(result) ? result : clusters.entity.create(sam, { role })));
          await clusters.entity.publish(sam);
        }
        await clusters.entity.save(sam, { role: 'mayor', meta: { text: 'Sam' } }, german);
        expect(await collection('clusters').findOne({ 'id.name': 'sam' })).toMatchObject({
          _id: 'entity/lotr/sam',
          cluster: 'entity',
          stage: 'public',
          keys: ['entity/universe%2Fname/lotr/sam'],
        });
        const elements = await collection('elements').find({ ref: 'entity/lotr/sam' }).toArray();
        expect(elements).toHaveLength(4);
        expect(elements).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: 'role',
              property: 'cook',
              stage: 'removed',
              published: expect.any(Number),
              removed: expect.any(Number),
            }),
            expect.objectContaining({ field: 'role', property: 'gardener', stage: 'public' }),
            expect.objectContaining({ field: 'role', property: 'mayor', stage: 'draft' }),
            expect.objectContaining({ field: 'meta.text', locale: 'de-DE', content: 'Sam', stage: 'draft' }),
          ]),
        );
        await clusters.entity.purge(sam);
        expect(await collection('elements').countDocuments()).toBe(0);
        expect(await collection('clusters').countDocuments()).toBe(0);
      });

      it('keeps any JSON value and ids of any text', async () => {
        const id = { id: 7, universe: 'a/b%2F$', name: '{"$ne":null}' };
        const text = { $set: { 'a.b': [1, 2.5, null] }, '': '', deep: [[{ $ne: 1 }]] };
        await clusters.entity.create(id, { role: '$role', tags: [], meta: { text }, body: 'x' }, german);
        await clusters.entity.publish(id);
        // `null` is a value of a content, too.
        const slot = { cluster: 'entity', key: [id.universe, id.name], field: 'body' };
        const [body] = await module.read([{ from: slot, fields: ['body'], state: 'latest' }]);
        await module.commit([{ type: 'update', element: body as Element, set: { value: null } }]);
        expect(await module.read([{ from: slot, fields: ['body'], state: 'latest' }])).toMatchObject([{ value: null }]);
        const options = { select: { role: true, tags: true, meta: true }, ...german } as const;
        for (const key of [id, { id: 7 }, '7']) {
          const { content: found } = await clusters.entity.read(key, options);
          expect(found).toMatchObject({ head: { id }, fields: { role: '$role', tags: [], meta: { text } } });
        }
      });

      const isHero: FindCondition = { type: 'property', field: 'role', values: ['hero'] };
      const search = async (query: Partial<FindQuery> = {}) =>
        (await module.heads({ find: { cluster: 'entity', where: [isHero], view: 'current', ...query } })).map(
          ({ key }) => key[1],
        );

      it('narrows down a search in the database', async () => {
        for (const [one, role] of Object.entries({ sam: 'cook', frodo: 'hero', merry: 'hero' })) {
          await clusters.entity.create(`lotr/${one}`, { role, tags: ['hobbit', one] });
          await clusters.entity.publish(`lotr/${one}`);
        }
        await clusters.entity.save(sam, { role: 'hero' });
        await clusters.entity.save('lotr/merry', { role: 'cook' });
        await clusters.entity.publish('lotr/merry');
        const isMerry: FindCondition = { type: 'property', field: 'tags', values: ['merry', 'pippin'] };
        const isSam: FindCondition = { type: 'place', refs: [{ cluster: 'entity', key: ['lotr', 'sam'] }] };
        // An old value doesn't count, unless a time is asked for.
        expect(await search()).toEqual(['frodo']);
        expect(await search({ view: { at: Date.now() } })).toEqual(['frodo', 'merry']);
        expect(await search({ view: 'recent' })).toEqual(['frodo', 'sam']);
        expect(await search({ view: 'recent', where: [isHero, isSam] })).toEqual(['sam']);
        expect(await search({ where: [isMerry] })).toEqual(['merry']);
        expect(await search({ where: [isMerry, isHero] })).toEqual([]);
        expect(await search({ where: [] })).toEqual(['frodo', 'merry', 'sam']);
      });

      it('finds the current value while a publish is not finished', async () => {
        await clusters.entity.create(sam, { role: 'hero' });
        await clusters.entity.publish(sam);
        await clusters.entity.save(sam, { role: 'king' });
        // The process stops after the values were published, and before the head switches.
        const stopped = mongodbModule(client);
        const { commitHeads } = stopped;
        let count = 0;
        const commit = vi.spyOn(stopped, 'commitHeads').mockImplementation((changes) => {
          count += 1;
          return count === 2 ? Promise.reject(new Error('stopped')) : commitHeads(changes);
        });
        const store = createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [stopped] });
        await store.setup();
        await store.entity.publish(sam).catch(() => undefined);
        expect(commit).toHaveBeenCalledTimes(2);
        expect(await collection('elements').countDocuments({ property: 'hero', stage: 'removed' })).toBe(1);
        expect(await search()).toEqual(['sam']);
        expect(await search({ view: { at: Date.now() + 1000 } })).toEqual(['sam']);
        expect((await clusters.entity.find({ role: 'hero' })).content).toHaveLength(1);
        expect(await clusters.repair()).toBe(1);
        expect(await search()).toEqual([]);
      });

      it('goes through many results in the order of the database, also past places without a head', async () => {
        const names = Array.from({ length: 2999 }, (_, index) => `n${String(index).padStart(4, '0')}`);
        // JavaScript would sort these two the other way round. The module asks for 1000 places at a time, so they are the
        // last of one part and the first of the next.
        names.push('\u{1F600}', '\uFF5E');
        const insert = (document: { _id: string }): AnyBulkWriteOperation<{ _id: string }> => ({
          insertOne: { document },
        });
        const refs = names.map((one) => `entity/lotr/${one}`);
        await collection('elements').bulkWrite(
          refs.map((ref) => {
            const slot = { ref, cluster: 'entity', field: 'role' };
            return insert({ _id: ref, ...slot, property: 'hero', stage: 'public', revision: 1 } as { _id: string });
          }) as never,
        );
        await collection('clusters').bulkWrite(
          refs
            .filter((_, index) => index >= 1500)
            .map((ref) => {
              const id = { universe: 'lotr', name: ref.slice(12) };
              const state = { stage: 'public', versions: [], unfinished: false, revision: 1 };
              return insert({ _id: ref, cluster: 'entity', id, keys: [ref], ...state } as { _id: string });
            }) as never,
        );
        const all = await search();
        expect(all).toHaveLength(1501);
        expect(all.slice(-2)).toEqual(['\uFF5E', '\u{1F600}']);
        expect(await search({ where: [] })).toEqual(all);
        const paged: unknown[] = [];
        for (let page = await search({ limit: 300 }); page.length > 0; ) {
          paged.push(...page);
          const after = { cluster: 'entity', key: ['lotr', page.at(-1) as string] };
          page = await search({ limit: 300, after });
        }
        expect(paged).toEqual(all);
      }, 30_000);

      it('uses an index for every query, and none that could miss a change', async () => {
        await clusters.entity.create(sam, { role: 'hero', meta: { text: 'a' } }, german);
        const seen: { collection: string; filter: object; sort?: object }[] = [];
        const spy = mongodbModule({
          ...client,
          find: (of, filter, options) => {
            seen.push({ collection: of, filter, ...(options?.sort && { sort: options.sort }) });
            return client.find(of, filter, options);
          },
        });
        await spy.setup([EntityCluster]);
        seen.length = 0;
        const from = { cluster: 'entity', key: ['lotr', 'sam'] };
        const names: string[][] = [];
        const explain = async (work: () => Promise<unknown>) => {
          seen.length = 0;
          await work();
          for (const { collection: of, filter, sort } of seen) {
            const cursor = collection(of as 'clusters').find(filter);
            const plan = JSON.stringify(
              (await (sort ? cursor.sort(sort as never) : cursor).explain())['queryPlanner'].winningPlan,
            );
            expect(plan).not.toContain('COLLSCAN');
            names.push([...new Set([...plan.matchAll(/"indexName":"([^"]+)"/g)].map(([, index]) => index as string))]);
          }
        };
        await explain(() => spy.read([{ from, state: 'latest' }]));
        await explain(() => spy.read([{ from, fields: ['role'], state: 'latest', locales: ['de-DE'] }]));
        await explain(() =>
          spy.read([
            { from, fields: ['role'], state: { at: 5 } },
            { from, state: { at: 6 } },
          ]),
        );
        expect(new Set(names.flat())).toEqual(new Set(['cluster']));
        names.length = 0;
        await explain(() => spy.heads({ find: { cluster: 'entity', where: [isHero], view: 'recent' } }));
        expect(names[0]).toEqual(['property']);
        names.length = 0;
        await explain(() => spy.heads({ cluster: 'entity', ids: [{ id: 7 }] }));
        await explain(() => spy.heads({ unfinished: true }));
        await explain(() => spy.heads({ find: { cluster: 'entity', where: [], view: 'recent' } }));
        expect(names).toEqual([['keys'], ['unfinished'], ['cluster']]);
      });

      it('takes a key that was added to the id later, unless two clusters share it', async () => {
        await clusters.entity.create({ id: 7, universe: 'lotr', name: 'sam' }, {});
        class NewId extends defineId({ keys: [['id'], ['universe', 'name'], ['name']] }) {}
        const { name: kind, fields } = EntityCluster;
        const NewCluster = defineCluster({ name: kind, id: NewId, storeBy: ['universe', 'name'], fields });
        const define = () =>
          createClusters({ definitions: [NewCluster], locales: AppLocale, modules: [mongodbModule(client)] });
        const store = define();
        await store.setup();
        expect((await store.entity.head({ name: 'sam' })).content?.id).toMatchObject({ id: 7 });
        expect((await store.entity.create('got/sam', {})).messages[0]?.id).toBe('contentManagement_idUnavailable');

        await clusters.setup();
        await clusters.entity.create('got/sam', {});
        await expect(define().setup()).rejects.toThrow('has the same values for a key');
      });

      it('changes all heads or none', async () => {
        const add = (one: string): HeadChange => ({
          type: 'add',
          head: {
            cluster: 'entity',
            key: ['lotr', one],
            id: { universe: 'lotr', name: one },
            stage: 'draft',
            versions: [],
          },
        });
        const find = (...all: string[]) =>
          module.heads({ refs: all.map((one) => ({ cluster: 'entity', key: ['lotr', one] })) });
        expect(await module.commitHeads([add('a'), add('b')])).toEqual([]);
        expect(await module.commitHeads([add('c'), add('b')])).toEqual([add('b')]);
        expect(await module.commitHeads([add('d'), add('d')])).toHaveLength(1);
        expect(await find('c', 'd')).toEqual([]);

        const [a, b] = await find('a', 'b');
        const publishing = { version: [0, 1], published: 5 } as const;
        const changes = [a, b].map((head) => ({ type: 'update', head, set: { publishing } }) as HeadChange);
        expect(await module.commitHeads([changes[0] as HeadChange])).toEqual([]);
        expect(await module.commitHeads(changes)).toEqual([changes[0]]);
        expect((await find('b'))[0]?.publishing).toBeUndefined();
      });

      it.runIf(hasTransactions)(
        'changes all heads or none, even if many try at once',
        async () => {
          const ids = ['a', 'b', 'c'];
          await Promise.all(ids.map((one) => clusters.entity.create(`lotr/${one}`, {})));
          const heads = await module.heads({ refs: ids.map((one) => ({ cluster: 'entity', key: ['lotr', one] })) });
          const results = await Promise.all(
            Array.from({ length: 6 }, (_, index) => {
              // In different orders, so that they get in each other's way.
              const own = index % 2 ? heads : [...heads].reverse();
              const publishing = { version: [0, 1], published: index } as const;
              return module.commitHeads(own.map((head) => ({ type: 'update', head, set: { publishing } })));
            }),
          );
          expect(results.filter((refused) => refused.length === 0)).toHaveLength(1);
          const after = await module.heads({ unfinished: true });
          expect(after).toHaveLength(3);
          expect(new Set(after.map(({ publishing }) => publishing?.published)).size).toBe(1);
        },
        30_000,
      );

      it('loses nothing if many write at once', async () => {
        const all = Array.from({ length: 8 }, (_, index) => `lotr/friend${index}`);
        const created = await Promise.all([...all, ...all].map((id) => clusters.entity.create(id, { role: 'a' })));
        expect(created.filter((result) => Result.isSuccess(result))).toHaveLength(all.length);
        await clusters.entity.create(sam, {});
        await clusters.entity.publish(sam);
        const locales = ['de-DE', 'en-US', 'en-GB'] as const;
        await Promise.all([
          ...locales.map((locale) => clusters.entity.save(sam, { meta: { text: locale } }, { locale })),
          ...['b', 'c', 'd'].map((role) => clusters.entity.save(sam, { role })),
          clusters.entity.publish(sam),
          clusters.entity.publish(sam),
        ]);
        await clusters.entity.publish(sam);
        for (const locale of locales) {
          const read = await clusters.entity.read(sam, { select: { role: true, meta: true }, locale });
          expect(read.content?.fields.meta?.text).toBe(locale);
          expect(['b', 'c', 'd']).toContain(read.content?.fields.role);
        }
        expect(await clusters.repair()).toBe(0);
        const slots = await collection('elements')
          .aggregate([
            { $match: { stage: { $ne: 'removed' } } },
            { $group: { _id: { ref: '$ref', field: '$field', locale: '$locale' }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
          ])
          .toArray();
        expect(slots).toEqual([]);
        // The periods of the old values follow each other without a gap or an overlap.
        const versions = (await clusters.entity.versions(sam)).content ?? [];
        const times = new Set(versions.map(({ published }) => published));
        expect(times.size).toBe(versions.length);
      }, 30_000);
    });

    // Each in a group of its own, so that the hooks of one don't run for the others.
    describe('the engine: read', () => import('../read.spec.js').then(() => undefined));
    describe('the engine: find', () => import('../find.spec.js').then(() => undefined));
    describe('the engine: write', () => import('../write.spec.js').then(() => undefined));
    describe('the engine: stages', () => import('../stages.spec.js').then(() => undefined));
    describe('the engine: versions', () => import('../versioned.spec.js').then(() => undefined));
  });
}
