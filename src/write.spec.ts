import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { isMessageError, Result } from 'olo-message';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  asset,
  type ClusterModule,
  content,
  createClusters,
  defineCluster,
  type FieldKind,
  group,
  type HomeModule,
  link,
  property,
} from './index.js';
import { memoryModule } from './memory/index.js';

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const findIds = (text: { ids?: string[] | undefined }) => text.ids ?? [];
const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.string().min(1)),
    color: property(z.string(), { versioned: false }),
    meta: group({
      text: content(z.object({ title: z.string() }), {
        localized: true,
        publish: z.object({ title: z.string().min(3) }),
      }),
    }),
    body: content(z.object({ ids: z.array(z.string()).optional() }), {
      localized: true,
      references: { embedded: findIds },
    }),
    embedded: link('ASSET', { to: ['entity'], many: true }),
    friends: link('FRIEND', { to: ['entity'], many: true, properties: z.object({ since: z.number() }) }),
    parent: link('PART', { to: ['entity'] }),
    tags: link('TAG', { to: ['entity'], many: true, sorted: false }),
    relations: link('RELATES', { to: ['relation'], many: true, reverse: true }),
    image: asset({ types: ['image/png'] }),
  },
});
const RelationCluster = defineCluster({
  name: 'relation',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: { label: property(z.string()), ends: link('RELATES', { to: ['entity'], many: true, dependent: 'source' }) },
});

const create = (modules: readonly ClusterModule[]) =>
  createClusters({ definitions: [EntityCluster, RelationCluster], locales: AppLocale, modules });
const holding = (...holds: FieldKind[]): HomeModule => ({ ...memoryModule(), holds });

let graph: HomeModule;
let files: HomeModule;
let clusters: ReturnType<typeof create>;
const sam = 'lotr/sam';
const german = { locale: 'de-DE' } as const;

beforeEach(async () => {
  vi.useFakeTimers({ now: 1000 });
  graph = holding('property', 'link');
  files = holding('content', 'asset');
  clusters = create([graph, files]);
  await clusters.setup();
});
afterEach(() => {
  vi.useRealTimers();
});

const everything = {
  role: true,
  color: true,
  meta: { text: true },
  body: true,
  friends: true,
  embedded: true,
} as const;
const show = async (version: 'current' | 'recent' | readonly [number, number] = 'current', id = sam) =>
  (await clusters.entity.read(id, { select: everything, version, locale: 'de-DE' })).content?.fields;
const ids = async (result: Promise<{ messages: readonly { id: string }[] }>) =>
  (await result).messages.map(({ id }) => id);

describe('create', () => {
  it('creates a draft that visitors do not see', async () => {
    const result = await clusters.entity.create(sam, { role: 'gardener', meta: { text: { title: 'Sam' } } }, german);
    expect(Result.isSuccess(result)).toBe(true);
    expect(result.content).toEqual([
      {
        cluster: 'entity',
        id: { universe: 'lotr', name: 'sam' },
        type: 'created',
        fields: [{ field: 'meta.text', locale: 'de-DE' }, { field: 'role' }],
      },
    ]);
    expect(await show()).toBeUndefined();
    expect(await show('recent')).toMatchObject({ role: 'gardener', meta: { text: { title: 'Sam' } } });
  });

  it('refuses an id that is taken, by any of its keys', async () => {
    await clusters.entity.create({ id: 5, universe: 'lotr', name: 'sam' }, {});
    for (const id of [sam, { id: 5, universe: 'lotr', name: 'other' }]) {
      const result = await clusters.entity.create(id, { role: 'x' });
      expect(result.messages).toMatchObject([{ id: 'contentManagement_idUnavailable' }]);
      expect(Result.isSuccess(result)).toBe(false);
    }
    expect((await show('recent'))?.role).toBeUndefined();
  });

  it('needs the key under which the data is stored', async () => {
    await expect(clusters.entity.create({ id: 5 }, {})).rejects.toMatchObject({ messages: [{ path: ['id'] }] });
  });
});

describe('save', () => {
  beforeEach(async () => {
    await clusters.entity.create(sam, { role: 'gardener' });
    await clusters.entity.create('lotr/frodo', {});
    await clusters.entity.create('lotr/merry', {});
    await clusters.entity.publish(sam);
  });

  it('keeps fields that are left out, and removes those that are null', async () => {
    await clusters.entity.save(sam, { meta: { text: { title: 'Sam' } } }, german);
    expect(await show('recent')).toMatchObject({ role: 'gardener', meta: { text: { title: 'Sam' } } });
    await clusters.entity.save(sam, { role: null });
    expect((await show('recent'))?.role).toBeUndefined();
    expect((await show())?.role).toBe('gardener');
  });

  it('changes a value without versions at once', async () => {
    await clusters.entity.save(sam, { color: 'green' });
    expect((await show())?.color).toBe('green');
    expect((await clusters.entity.changes(sam)).content).toEqual([]);
  });

  it('replaces a list of links, or changes single ones', async () => {
    const friends = async () =>
      (await show('recent'))?.friends?.map(({ id, properties }) => [id.name, properties.since]);
    const to = (name: string, since: number) =>
      ({ cluster: 'entity', id: `lotr/${name}`, properties: { since } }) as const;
    await clusters.entity.save(sam, { friends: [to('merry', 1), to('frodo', 2)] });
    expect(await friends()).toEqual([
      ['merry', 1],
      ['frodo', 2],
    ]);
    await clusters.entity.save(sam, { friends: { add: [to('merry', 3)], remove: ['lotr/frodo'] } });
    expect(await friends()).toEqual([['merry', 3]]);
    await clusters.entity.save(sam, { friends: [] });
    expect(await friends()).toEqual([]);
  });

  it('keeps no order for a list that is not sorted', async () => {
    const tags = async () =>
      (await clusters.entity.read(sam, { select: { tags: true }, version: 'recent' })).content?.fields.tags?.map(
        ({ id }) => id.name,
      );
    const to = (name: string) => ({ cluster: 'entity', id: `lotr/${name}` }) as const;
    await clusters.entity.save(sam, { tags: [to('merry'), to('frodo')] });
    expect(await tags()).toEqual(['frodo', 'merry']);
    await clusters.entity.publish(sam);
    await clusters.entity.save(sam, { tags: [to('frodo'), to('merry')] });
    expect((await clusters.entity.changes(sam)).content).toEqual([]);
  });

  it('replaces a single link', async () => {
    const parent = async () =>
      (await clusters.entity.read(sam, { select: { parent: true }, version: 'recent' })).content?.fields.parent?.id
        .name;
    await clusters.entity.save(sam, { parent: 'lotr/frodo' });
    await clusters.entity.save(sam, { parent: 'lotr/merry' });
    expect(await parent()).toBe('merry');
    await clusters.entity.save(sam, { parent: null });
    expect(await parent()).toBeUndefined();
  });

  it('keeps links up to date with the ids in contents, in all languages', async () => {
    const embedded = async () => (await show('recent'))?.embedded?.map(({ id }) => id.name);
    await clusters.entity.save(sam, { body: { ids: ['lotr/frodo', 'lotr/merry'] } }, german);
    await clusters.entity.save(sam, { body: { ids: ['lotr/merry'] } }, { locale: 'en-GB' });
    expect(await embedded()).toEqual(['frodo', 'merry']);
    await clusters.entity.save(sam, { body: null }, german);
    expect(await embedded()).toEqual(['merry']);
  });

  it('stores a file from a blob or a stream', async () => {
    const image = async () =>
      (await clusters.entity.read(sam, { select: { image: true }, version: 'recent' })).content?.fields.image;
    await clusters.entity.save(sam, { image: new Blob(['abc'], { type: 'image/png' }) });
    expect(await image()).toMatchObject({ type: 'image/png', size: 3 });
    await clusters.entity.save(sam, { image: { type: 'image/png', stream: new Blob(['abcd']).stream() } });
    expect(await image()).toMatchObject({ size: 4 });
  });

  it.each([
    ['an unknown field', { nope: 1 }, ['fields', 'nope']],
    ['an unknown field in a group', { meta: { nope: 1 } }, ['fields', 'meta', 'nope']],
    ['a value that does not fit', { role: 5 }, ['fields', 'role']],
    ['a wrong value inside a content', { meta: { text: { title: 5 } } }, ['fields', 'meta', 'text', 'title']],
    ['a reverse link', { relations: ['lotr/r'] }, ['fields', 'relations']],
    ['a link that follows a content', { embedded: ['lotr/frodo'] }, ['fields', 'embedded']],
    ['an id that can not be read', { parent: '' }, ['fields', 'parent']],
    ['a target that does not exist', { parent: 'lotr/nobody' }, ['fields', 'parent']],
    ['a reference that does not exist', { body: { ids: ['lotr/nobody'] } }, ['fields', 'body']],
    ['link properties that are missing', { friends: ['lotr/frodo'] }, ['fields', 'friends', 0, 'properties', 'since']],
    ['a wrong type of file', { image: new Blob(['a'], { type: 'text/plain' }) }, ['fields', 'image']],
  ])('rejects %s, and saves nothing', async (_name, fields, path) => {
    const commit = [vi.spyOn(graph, 'commit'), vi.spyOn(files, 'commit')];
    const input = { color: 'red', ...fields };
    const error = await clusters.entity.save(sam, input as never, german).catch((thrown: unknown) => thrown);
    expect(isMessageError(error) && error.messages[0]?.path).toEqual(path);
    for (const spy of commit) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('needs a locale for localized fields', async () => {
    await expect(clusters.entity.save(sam, { meta: { text: { title: 'Sam' } } })).rejects.toMatchObject({
      messages: [{ id: 'contentManagement_missingLanguage' }],
    });
    await expect(clusters.entity.save(sam, {}, { locale: 'fr-FR' as never })).rejects.toMatchObject({
      messages: [{ path: ['locale'] }],
    });
  });

  it('reports a cluster that does not exist or is removed', async () => {
    expect(await ids(clusters.entity.save('lotr/nobody', {}))).toEqual(['common_notFound']);
    await clusters.entity.remove(sam, { publish: true });
    expect(await ids(clusters.entity.save(sam, { role: 'x' }))).toEqual(['common_notFound']);
  });

  it('says what was saved if a store fails halfway', async () => {
    vi.spyOn(graph, 'commit').mockRejectedValueOnce(new Error('down'));
    const result = await clusters.entity.save(sam, { role: 'x', meta: { text: { title: 'Sam' } } }, german);
    expect(result.messages).toMatchObject([{ id: 'contentManagement_partialContentSaved', status: 206 }]);
    expect(result.content?.[0]?.fields).toEqual([{ field: 'meta.text', locale: 'de-DE' }]);
  });

  it('throws if a store fails before anything is saved', async () => {
    vi.spyOn(graph, 'commit').mockRejectedValueOnce(new Error('down'));
    await expect(clusters.entity.save(sam, { role: 'x' })).rejects.toThrow('down');
  });
});

describe('stamps', () => {
  const read = async () => {
    const { content: found } = await clusters.entity.read(sam, { select: everything, version: 'recent', ...german });
    return found?.stamp;
  };
  beforeEach(async () => {
    await clusters.entity.create('lotr/frodo', {});
    await clusters.entity.create(sam, { role: 'gardener', meta: { text: { title: 'Sam' } } }, german);
  });

  it('refuses to overwrite the change of somebody else', async () => {
    const stamp = await read();
    expect(Result.isSuccess(await clusters.entity.save(sam, { role: 'first' }, { stamp }))).toBe(true);
    const second = await clusters.entity.save(sam, { role: 'second', body: {} }, { ...german, stamp });
    expect(second.messages).toMatchObject([{ id: 'cluster_conflict', status: 409 }]);
    expect(second.content).toEqual([]);
    // Nothing of it is saved, not even in the other store.
    expect(await show('recent')).toMatchObject({ role: 'first' });
    expect((await show('recent'))?.body).toBeUndefined();
  });

  it('lets two people change different fields and languages', async () => {
    const stamp = await read();
    const text = { meta: { text: { title: 'Samwise' } } };
    await clusters.entity.save(sam, { role: 'first' }, { stamp });
    await clusters.entity.save(sam, text, { locale: 'en-GB', stamp });
    expect(await ids(clusters.entity.save(sam, text, { ...german, stamp }))).toEqual(['contentManagement_saved']);
  });

  it('notices new values and links', async () => {
    const stamp = await read();
    const friends = [{ cluster: 'entity', id: 'lotr/frodo', properties: { since: 1 } }] as const;
    await clusters.entity.save(sam, { body: {}, friends }, german);
    expect(await ids(clusters.entity.save(sam, { body: {} }, { ...german, stamp }))).toEqual(['cluster_conflict']);
    expect(await ids(clusters.entity.save(sam, { friends: [] }, { stamp }))).toEqual(['cluster_conflict']);
  });

  it('notices a change between reading and saving', async () => {
    const stamp = await read();
    const commit = graph.commit;
    vi.spyOn(graph, 'commit').mockImplementationOnce(async (changes) => {
      await clusters.entity.save(sam, { role: 'faster' });
      return commit(changes);
    });
    expect(await ids(clusters.entity.save(sam, { role: 'slower' }, { stamp }))).toEqual(['cluster_conflict']);
    expect((await show('recent'))?.role).toBe('faster');
  });

  it('checks all saves of a batch before the first one', async () => {
    const stamp = await read();
    const { content: frodo } = await clusters.entity.read('lotr/frodo', { select: everything, version: 'recent' });
    await clusters.entity.save('lotr/frodo', { role: 'faster' });
    const save = (stampOfSam: typeof stamp) =>
      clusters.write((batch) => {
        batch.entity.create('lotr/merry', {});
        batch.entity.save(sam, { role: 'slower' }, { stamp: stampOfSam });
        batch.entity.save('lotr/frodo', { role: 'slower' }, { stamp: frodo?.stamp });
      });

    const one = await save(stamp);
    expect(one.messages).toMatchObject([{ id: 'cluster_conflict', source: 'entity/lotr/frodo' }]);
    expect(one.content).toEqual([]);
    expect((await show('recent'))?.role).toBe('gardener');
    expect((await clusters.entity.head('lotr/merry')).content).toBeUndefined();

    await clusters.entity.save(sam, { role: 'faster' });
    expect((await save(stamp)).messages.map(({ source }) => source).sort()).toEqual([
      'entity/lotr/frodo',
      'entity/lotr/sam',
    ]);
  });

  it('saves nothing if a cluster with a stamp is gone', async () => {
    const stamp = await read();
    await clusters.entity.remove(sam, { publish: true });
    const result = await clusters.write((batch) => {
      batch.entity.save('lotr/frodo', { role: 'new' });
      batch.entity.save(sam, { role: 'new' }, { stamp });
    });
    expect(result.messages).toMatchObject([{ id: 'common_notFound', source: 'entity/lotr/sam' }]);
    expect(result.content).toEqual([]);
  });

  it('comes with linked clusters too', async () => {
    const friends = [{ cluster: 'entity', id: 'lotr/frodo', properties: { since: 1 } }] as const;
    await clusters.entity.save(sam, { friends });
    const select = { friends: { role: true } } as const;
    const { content } = await clusters.entity.read(sam, { select, version: 'recent' });
    const stamp = content?.fields.friends?.[0]?.stamp;
    expect(stamp).toBeDefined();
    await clusters.entity.save('lotr/frodo', { role: 'first' });
    expect(await ids(clusters.entity.save('lotr/frodo', { role: 'second' }, { stamp }))).toEqual(['cluster_conflict']);
  });

  it('comes only with the newest state', async () => {
    await clusters.entity.publish(sam);
    expect((await clusters.entity.read(sam, { select: { role: true } })).content).not.toHaveProperty('stamp');
  });
});

describe('publish', () => {
  beforeEach(() => clusters.entity.create(sam, { role: 'one', meta: { text: { title: 'One' } } }, german));

  it('publishes all changes as a new version, and keeps the old one', async () => {
    const first = await clusters.entity.publish(sam);
    expect(first.content).toMatchObject([
      { type: 'published', version: [0, 1], fields: [{ field: 'meta.text', locale: 'de-DE' }, { field: 'role' }] },
    ]);
    await clusters.entity.save(sam, { role: 'two' });
    expect((await show())?.role).toBe('one');
    await clusters.entity.publish(sam);
    expect((await show())?.role).toBe('two');
    expect((await show([0, 1]))?.role).toBe('one');
    // The clock stands still, but versions still follow each other.
    expect((await clusters.entity.versions(sam)).content).toEqual([
      { version: [0, 1], published: '1970-01-01T00:00:01.000Z' },
      { version: [0, 2], published: '1970-01-01T00:00:01.001Z' },
    ]);
  });

  it('does nothing without changes, except for a major version', async () => {
    await clusters.entity.publish(sam);
    const again = await clusters.entity.publish(sam);
    expect(again).toMatchObject({ messages: [{ id: 'common_noChangesRequired' }], content: [] });
    expect((await clusters.entity.publish(sam, { major: true })).content).toMatchObject([{ version: [1, 0] }]);
  });

  it('refuses drafts that are not complete', async () => {
    await clusters.entity.save(sam, { meta: { text: { title: 'A' } } }, german);
    const result = await clusters.entity.publish(sam);
    expect(result.messages).toMatchObject([{ id: 'cluster_incomplete', status: 422, path: ['meta', 'text', 'de-DE'] }]);
    expect(await show()).toBeUndefined();
  });

  it('discards changes', async () => {
    await clusters.entity.publish(sam);
    await clusters.entity.save(sam, { role: null, meta: { text: { title: 'Two' } } }, german);
    const { content: changes } = await clusters.entity.discard(sam);
    expect(changes?.[0]?.fields).toHaveLength(2);
    expect(await show('recent')).toEqual(await show());
    expect(await ids(clusters.entity.discard(sam))).toEqual(['common_noChangesRequired']);
  });

  it('lists all changes, even if some had to be repeated', async () => {
    await clusters.entity.save(sam, { role: 'cook', parent: null, friends: [] });
    await clusters.entity.save(sam, { parent: sam });
    const { commit } = graph;
    // The first time, somebody else is faster for one of the changes.
    vi.spyOn(graph, 'commit').mockImplementationOnce(async (changes) => [
      ...(await commit.call(graph, changes.slice(1))),
      ...changes.slice(0, 1),
    ]);
    const { content: changes } = await clusters.entity.discard(sam);
    expect(changes?.[0]?.fields.map(({ field }) => field).sort()).toEqual(['meta.text', 'parent', 'role']);
  });

  /** Runs an action again and again, and breaks the connection one step later each time. */
  const interrupt = async (
    act: () => Promise<unknown>,
    prepare: () => Promise<unknown>,
    check: (step: number) => Promise<void>,
  ) => {
    for (let step = 0; ; step += 1) {
      graph = holding('property', 'link');
      files = holding('content', 'asset');
      clusters = create([graph, files]);
      await clusters.setup();
      await prepare();

      let left = step;
      let hasFailed = false;
      const modules: [Record<string, unknown>, string][] = [
        [graph as never, 'commit'],
        [files as never, 'commit'],
        [graph as never, 'commitHeads'],
      ];
      for (const [module, method] of modules) {
        const real = module[method] as (changes: unknown) => Promise<unknown>;
        module[method] = async (changes: unknown) => {
          if (left <= 0) {
            hasFailed = true;
            throw new Error('down');
          }
          left -= 1;
          return real.call(module, changes);
        };
      }
      await act().catch(() => undefined);
      left = Number.POSITIVE_INFINITY;
      if (!hasFailed) {
        // Otherwise something else has failed, and nothing was interrupted.
        expect(step).toBeGreaterThan(1);
        return step;
      }
      await check(step);
    }
  };

  const prepare = async () => {
    await clusters.entity.create(sam, { role: 'one', meta: { text: { title: 'One' } } }, german);
    await clusters.entity.publish(sam);
    await clusters.entity.save(sam, { role: 'two', meta: { text: { title: 'Two' } } }, german);
  };
  const one = { role: 'one', meta: { text: { title: 'One' } } };
  const two = { role: 'two', meta: { text: { title: 'Two' } } };

  it('shows one complete version wherever a publish stops, and repair finishes it', async () => {
    const steps = await interrupt(
      () => clusters.entity.publish(sam),
      prepare,
      async (step) => {
        expect(await show(), `step ${step}`).toMatchObject(one);
        expect(await show('recent')).toMatchObject(two);
        expect(await clusters.repair()).toBe(step === 0 ? 0 : 1);
        expect(await show()).toMatchObject(step === 0 ? one : two);
        expect(await show([0, 1])).toMatchObject(one);
        expect(await clusters.repair()).toBe(0);
      },
    );
    // Announce, two stores, switch.
    expect(steps).toBe(4);
  });

  it('finishes an interrupted publish with the next save, which stays a draft', async () => {
    await interrupt(
      () => clusters.entity.publish(sam),
      prepare,
      async (step) => {
        await clusters.entity.save(sam, { role: 'three' });
        expect((await show())?.role).toBe(step === 0 ? 'one' : 'two');
        expect((await show('recent'))?.role).toBe('three');
      },
    );
  });

  it('keeps drafts that were saved while a publish was running for the next one', async () => {
    const png = (text: string) => new Blob([text], { type: 'image/png' });
    const fields = { role: 'one', meta: { text: { title: 'One' } }, image: png('1') };
    expect(Result.isSuccess(await clusters.entity.save(sam, fields, german))).toBe(true);
    // The publish stops when all stores are done, but not the head.
    const { commitHeads } = graph;
    let count = 0;
    graph.commitHeads = async (changes) => {
      count += 1;
      if (count === 2) {
        throw new Error('down');
      }
      return commitHeads.call(graph, changes);
    };
    await expect(clusters.entity.publish(sam)).rejects.toThrow('down');
    // Somebody who has read the head before that saves only now.
    const ref = { cluster: 'entity', key: ['lotr', 'sam'] };
    const late = { stage: 'draft', base: null, complete: true } as const;
    const open = () => png('22').stream() as ReadableStream<Uint8Array>;
    const role = { ...late, slot: { ...ref, field: 'role' }, value: 'two' };
    const text = { ...late, slot: { ...ref, field: 'meta.text', ...german }, value: { title: 'Two' } };
    const image = { ...late, slot: { ...ref, field: 'image' }, value: { type: 'image/png', open } };
    expect(await graph.commit([{ type: 'add', element: role }])).toEqual([]);
    expect(await files.commit([text, image].map((element) => ({ type: 'add', element })))).toEqual([]);

    expect(await clusters.repair()).toBe(1);
    const read = async (version: 'current' | 'recent') => {
      const options = { select: { role: true, meta: { text: true }, image: true }, version, ...german } as const;
      return (await clusters.entity.read(sam, options)).content?.fields;
    };
    const first = { role: 'one', meta: { text: { title: 'One' } }, image: { size: 1 } };
    const second = { role: 'two', meta: { text: { title: 'Two' } }, image: { size: 2 } };
    expect(await read('current')).toMatchObject(first);
    expect(await read('recent')).toMatchObject(second);
    await clusters.entity.publish(sam);
    expect(await read('current')).toMatchObject(second);
  });

  it('removes and purges completely, wherever it stops', async () => {
    await interrupt(
      () => clusters.entity.remove(sam, { publish: true }),
      prepare,
      async (step) => {
        expect(await show()).toMatchObject(one);
        await clusters.repair();
        expect(await show()).toEqual(step === 0 ? expect.objectContaining(one) : undefined);
        expect(await show([0, 1])).toMatchObject(one);
      },
    );
    await interrupt(
      () => clusters.entity.purge(sam),
      prepare,
      async (step) => {
        await clusters.repair();
        if (step > 0) {
          expect((await clusters.entity.head(sam)).content).toBeUndefined();
          expect(await graph.read([{ from: { cluster: 'entity', key: ['lotr', 'sam'] }, state: 'all' }])).toEqual([]);
          expect(await files.read([{ from: { cluster: 'entity', key: ['lotr', 'sam'] }, state: 'all' }])).toEqual([]);
        }
      },
    );
  });
});

describe('remove and purge', () => {
  beforeEach(async () => {
    await clusters.entity.create(sam, { role: 'gardener' });
    await clusters.entity.create('lotr/frodo', {});
    await clusters.entity.publish(sam);
  });

  it('keeps the history of a removed cluster, and its id stays taken', async () => {
    vi.setSystemTime(5000);
    const result = await clusters.entity.remove(sam, { publish: true });
    expect(result).toMatchObject({ messages: [{ id: 'contentManagement_deleted' }], content: [{ type: 'removed' }] });
    expect(await show()).toBeUndefined();
    expect((await show([0, 1]))?.role).toBe('gardener');
    const elements = await graph.read([{ from: { cluster: 'entity', key: ['lotr', 'sam'] }, state: 'all' }]);
    expect(elements).toMatchObject([{ stage: 'removed', published: 1000, removed: 5000 }]);
    expect(await ids(clusters.entity.create(sam, {}))).toEqual(['contentManagement_idUnavailable']);
  });

  it('deletes a cluster that was never published', async () => {
    expect((await clusters.entity.remove('lotr/frodo')).content).toMatchObject([{ type: 'purged' }]);
    expect(await ids(clusters.entity.create('lotr/frodo', {}))).toEqual(['contentManagement_saved']);
  });

  it('purges the history and the links that lead there, and frees the id', async () => {
    await clusters.entity.create('lotr/merry', { parent: sam });
    await clusters.entity.remove(sam, { publish: true });
    expect((await clusters.entity.purge(sam)).content).toMatchObject([{ type: 'purged' }]);
    expect(await show([0, 1])).toBeUndefined();
    expect(await ids(clusters.entity.create(sam, {}))).toEqual(['contentManagement_saved']);
    const merry = await clusters.entity.read('lotr/merry', { select: { parent: true }, version: 'recent' });
    expect(merry.content?.fields.parent).toBeUndefined();
  });

  it('publishes and removes dependent clusters with the one they depend on', async () => {
    await clusters.relation.create('lotr/friendship', { label: 'friends', ends: [sam, 'lotr/frodo'] });
    const relations = async () =>
      (await clusters.entity.read(sam, { select: { relations: { label: true } } })).content?.fields.relations;
    expect(await relations()).toEqual([]);
    const published = await clusters.entity.publish(sam);
    expect(published.content).toMatchObject([{ cluster: 'relation', type: 'published', version: [0, 1] }]);
    expect(await relations()).toMatchObject([{ fields: { label: 'friends' } }]);
    const removed = await clusters.entity.remove(sam, { publish: true });
    expect(removed.content?.map(({ cluster, type }) => [cluster, type])).toEqual([
      ['entity', 'removed'],
      ['relation', 'removed'],
    ]);
    // The other end isn't dependent.
    expect((await clusters.entity.head('lotr/frodo')).content?.stage).toBe('draft');
  });
});

describe('write', () => {
  it('writes several clusters together, which can refer to each other', async () => {
    const result = await clusters.write((batch) => {
      const frodo = batch.entity.create('lotr/frodo', { role: 'ring-bearer', parent: sam });
      batch.entity.publish(frodo);
      batch.entity.create(sam, { parent: frodo });
      batch.entity.publish(sam);
    });
    expect(Result.isSuccess(result)).toBe(true);
    expect(result.content?.map(({ type }) => type)).toEqual(['created', 'created', 'published', 'published']);
    const read = await clusters.entity.read(sam, { select: { parent: { role: true } } });
    expect(read.content?.fields.parent?.fields).toMatchObject({ role: 'ring-bearer' });
  });

  it('publishes nothing if a save fails, and lists what exists by then', async () => {
    await clusters.entity.create(sam, { role: 'one' });
    const result = await clusters.write((batch) => {
      batch.entity.publish(sam);
      batch.entity.save('lotr/nobody', { role: 'x' });
      batch.entity.create('lotr/frodo', { role: 'y' });
    });
    expect(result.messages).toMatchObject([{ id: 'common_notFound' }]);
    expect(result.content).toMatchObject([{ type: 'created', id: { name: 'frodo' }, fields: [] }]);
    expect(await show()).toBeUndefined();
  });

  it('publishes nothing if one of the clusters is not complete', async () => {
    const result = await clusters.write((batch) => {
      batch.entity.create('lotr/frodo', { role: 'x' });
      batch.entity.create(sam, { meta: { text: { title: 'A' } } }, german);
      batch.entity.publish('lotr/frodo');
      batch.entity.publish(sam);
    });
    expect(Result.isSuccess(result)).toBe(false);
    expect(await show('current', 'lotr/frodo')).toBeUndefined();
  });

  it('checks all input before it writes', async () => {
    const promise = clusters.write((batch) => {
      batch.entity.create(sam, {});
      batch.entity.save(sam, { role: '' });
    });
    await expect(promise).rejects.toSatisfy(isMessageError);
    expect((await clusters.entity.head(sam)).content).toBeUndefined();
  });

  it('does nothing with an empty batch', async () => {
    expect(await clusters.write(() => undefined)).toEqual({ messages: [], content: [] });
  });
});

describe('concurrent writes', () => {
  it('publishes each change once', async () => {
    await clusters.entity.create(sam, { role: 'one' });
    const results = await Promise.all([1, 2, 3].map(() => clusters.entity.publish(sam)));
    expect(results.every((result) => Result.isSuccess(result))).toBe(true);
    expect((await clusters.entity.versions(sam)).content).toHaveLength(1);
  });

  it('keeps the changes of all who save different fields', async () => {
    await clusters.entity.create(sam, {});
    await Promise.all([
      clusters.entity.save(sam, { role: 'one' }),
      clusters.entity.save(sam, { color: 'red' }),
      clusters.entity.publish(sam),
    ]);
    await clusters.entity.publish(sam);
    expect(await show()).toMatchObject({ role: 'one', color: 'red' });
  });
});

describe('setup', () => {
  it('refuses to start if the home has changed', async () => {
    const mongo = holding('property', 'content', 'asset');
    const Text = defineCluster({
      name: 'text',
      id: OloId,
      storeBy: ['universe', 'name'],
      fields: { a: property(z.string()) },
    });
    const options = { definitions: [Text], locales: AppLocale };
    const before = createClusters({ ...options, modules: [mongo] });
    await before.setup();
    await before.text.create('a/b', { a: 'x' });
    await expect(createClusters({ ...options, modules: [mongo, holding('property', 'link')] }).setup()).rejects.toThrow(
      'moved to the home',
    );
  });
});
