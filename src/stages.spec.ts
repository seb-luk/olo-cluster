import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  asset,
  content,
  createClusters,
  defineCluster,
  group,
  type HomeModule,
  link,
  property,
  type Together,
} from './index.js';
import { memoryModule } from './memory/index.js';

class OloId extends defineId({ keys: [['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

/** Everything in "lotr" and in "garden" belongs to somebody else. */
const together: Together = (leader, dependent) => leader['universe'] === dependent['universe'];

const Entity = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.string(), { publish: z.string().min(3) }),
    color: property(z.string(), { versioned: false }),
    text: content(z.object({ title: z.string() }), { localized: true }),
    image: asset({ types: ['image/png'] }),
    friends: link('FRIEND', { to: ['entity'], many: true }),
    properties: link('PROPERTY', { to: ['entity'], many: true, dependent: 'target', together }),
    propertyOf: link('PROPERTY', { to: ['entity'], many: true, reverse: true }),
    relation: group({ ends: link('RELATES', { to: ['entity'], many: true, dependent: 'source', together }) }),
    relations: link('RELATES', { to: ['entity'], many: true, reverse: true }),
    twin: link('TWIN', { to: ['entity'], dependent: 'both' }),
  },
});

const create = (modules: readonly HomeModule[]) =>
  createClusters({ definitions: [Entity], locales: AppLocale, modules });

let graph: HomeModule;
let files: HomeModule;
let clusters: ReturnType<typeof create>;
const german = { locale: 'de-DE' } as const;
const lotr = (name: string) => `lotr/${name}`;
const place = (name: string) => ({ cluster: 'entity', key: ['lotr', name] });

const start = async () => {
  graph = { ...memoryModule(), holds: ['property', 'link'] };
  files = { ...memoryModule(), holds: ['content', 'asset'] };
  clusters = create([graph, files]);
  await clusters.setup();
};
beforeEach(async () => {
  vi.useFakeTimers({ now: 1000, toFake: ['Date'] });
  await start();
});
afterEach(() => {
  vi.useRealTimers();
});

const ids = async (result: Promise<{ messages: readonly { id: string }[] }>) =>
  (await result).messages.map(({ id }) => id);
const stage = async (name: string) => (await clusters.entity.head(lotr(name))).content?.stage;
const stages = async (...names: string[]) => Promise.all(names.map(stage));
const role = async (name: string, version: 'current' | 'recent' | readonly [number, number] = 'current') =>
  (await clusters.entity.read(lotr(name), { select: { role: true }, version })).content?.fields.role;
const versions = async (name: string) => (await clusters.entity.versions(lotr(name))).content;
/** The stage of every value, by its field. */
const values = async (name: string, state: 'latest' | 'all' = 'latest') => {
  const found = await Promise.all([graph, files].map((module) => module.read([{ from: place(name), state }])));
  return Object.fromEntries(found.flat().map(({ slot, stage: own }) => [slot.field, own]));
};
const png = () => new Blob(['1'], { type: 'image/png' });

/** Creates and publishes clusters, all in one batch. */
type Fields = Parameters<typeof clusters.entity.create>[1];
const publish = async (all: Readonly<Record<string, Fields>>) => {
  const { messages } = await clusters.write((batch) => {
    for (const [name, fields] of Object.entries(all)) {
      batch.entity.create(lotr(name), { role: name, ...fields });
      batch.entity.publish(lotr(name));
    }
  });
  expect(messages.every(({ status }) => status === 200)).toBe(true);
};

/** Runs an action again and again, and breaks the connection one step later each time. */
const interrupt = async (
  prepare: () => Promise<unknown>,
  act: () => Promise<unknown>,
  check: (step: number) => Promise<void>,
) => {
  for (let step = 0; ; step += 1) {
    await start();
    await prepare();
    let left = step;
    let hasFailed = false;
    const modules = [
      [graph, 'commit'],
      [files, 'commit'],
      [graph, 'commitHeads'],
    ] as const;
    for (const [module, method] of modules) {
      const real = module[method].bind(module) as (changes: never) => Promise<never>;
      module[method] = async (changes: never) => {
        if (left <= 0) {
          hasFailed = true;
          throw new Error('down');
        }
        left -= 1;
        return real(changes);
      };
    }
    await act().catch(() => undefined);
    left = Number.POSITIVE_INFINITY;
    if (!hasFailed) {
      expect(step).toBeGreaterThan(1);
      return;
    }
    await check(step);
  }
};

describe('who published a version', () => {
  it('notes it for each cluster of a batch, and for those that go along', async () => {
    await clusters.write((batch) => {
      batch.entity.create(lotr('height'), {});
      batch.entity.create(lotr('sam'), { properties: [lotr('height')] });
      batch.entity.create(lotr('frodo'), {});
      batch.entity.publish(lotr('sam'), { by: 'person:sam' });
      batch.entity.publish(lotr('frodo'));
    });
    const published = '1970-01-01T00:00:01.000Z';
    expect(await versions('sam')).toEqual([{ version: [0, 1], published, by: 'person:sam' }]);
    expect(await versions('height')).toEqual([{ version: [0, 1], published, by: 'person:sam' }]);
    expect(await versions('frodo')).toEqual([{ version: [0, 1], published }]);
    expect((await clusters.entity.read(lotr('sam'))).content?.head).not.toHaveProperty('by');
  });

  it('notes nothing without changes, and refuses an empty text', async () => {
    await publish({ sam: {} });
    expect(await ids(clusters.entity.publish(lotr('sam'), { by: 'person:sam' }))).toEqual(['common_noChangesRequired']);
    expect(await versions('sam')).toHaveLength(1);
    for (const act of [
      () => clusters.entity.publish(lotr('sam'), { by: '' }),
      () => clusters.entity.remove(lotr('sam'), { publish: true, by: '' }),
    ]) {
      await expect(act()).rejects.toMatchObject({ messages: [{ path: ['by'] }] });
    }
  });

  it('keeps it if a publish or a removal is interrupted', async () => {
    const prepare = async () => {
      await clusters.entity.create(lotr('sam'), { role: 'sam', text: { title: 'Sam' } }, german);
      await clusters.entity.publish(lotr('sam'));
      await clusters.entity.save(lotr('sam'), { role: 'mayor' });
    };
    for (const act of [
      () => clusters.entity.publish(lotr('sam'), { by: 'person:sam' }),
      () => clusters.entity.remove(lotr('sam'), { publish: true, by: 'person:sam' }),
    ]) {
      await interrupt(prepare, act, async (step) => {
        expect(await role('sam')).toBe('sam');
        await clusters.repair();
        const all = await versions('sam');
        expect(all).toHaveLength(step === 0 ? 1 : 2);
        expect(all?.[1]?.by).toBe(step === 0 ? undefined : 'person:sam');
      });
    }
  });

  it('makes a removal the last version', async () => {
    await publish({ sam: {} });
    vi.setSystemTime(5000);
    await clusters.entity.remove(lotr('sam'), { publish: true, by: 'person:frodo' });
    const removed = '1970-01-01T00:00:05.000Z';
    expect(await versions('sam')).toEqual([
      { version: [0, 1], published: '1970-01-01T00:00:01.000Z' },
      { version: [0, 2], published: removed, by: 'person:frodo', removed: true },
    ]);
    expect((await clusters.entity.head(lotr('sam'))).content).toMatchObject({ stage: 'removed', removed });
    expect(await role('sam', [0, 1])).toBe('sam');
    expect(await role('sam', [0, 2])).toBeUndefined();
  });
});

describe('a deprecated cluster', () => {
  const createSam = async () => {
    await publish({ frodo: {} });
    const fields = {
      role: 'gardener',
      color: 'green',
      text: { title: 'Sam' },
      image: png(),
      friends: [lotr('frodo')],
    };
    await clusters.entity.create(lotr('sam'), fields, german);
    await clusters.entity.publish(lotr('sam'));
  };
  const all = (own: string) => ({ role: own, color: 'public', text: own, image: own, friends: own });

  it('changes properties, links, contents and assets in the same way', async () => {
    await createSam();
    expect(await values('sam')).toEqual(all('public'));

    const { content: changes, messages } = await clusters.entity.remove(lotr('sam'));
    expect(messages).toMatchObject([{ id: 'contentManagement_saved' }]);
    expect(changes).toMatchObject([{ type: 'deprecated' }]);
    expect(changes?.[0]?.fields.map(({ field }) => field).sort()).toEqual(['friends', 'image', 'role', 'text']);
    expect(await values('sam')).toEqual(all('deprecated'));
    expect(await ids(clusters.entity.remove(lotr('sam')))).toEqual(['common_noChangesRequired']);

    expect((await clusters.entity.discard(lotr('sam'))).content).toMatchObject([{ type: 'discarded' }]);
    expect(await values('sam')).toEqual(all('public'));
    expect(await stage('sam')).toBe('public');

    await clusters.entity.remove(lotr('sam'));
    const { content: published } = await clusters.entity.publish(lotr('sam'));
    expect(published).toMatchObject([{ type: 'removed', version: [0, 2] }]);
    expect(await values('sam')).toEqual({});
    expect(await values('sam', 'all')).toEqual({ ...all('removed'), color: 'removed' });
    expect(await stage('sam')).toBe('removed');
  });

  it('is still there for visitors, but not for editors', async () => {
    await createSam();
    await clusters.entity.remove(lotr('sam'));
    expect(await role('sam')).toBe('gardener');
    expect(await role('sam', [0, 1])).toBe('gardener');
    expect(await role('sam', 'recent')).toBeUndefined();
    expect((await clusters.entity.read(lotr('sam'))).content?.head.stage).toBe('deprecated');
    expect(await stage('sam')).toBe('deprecated');
    const find = async (version: 'current' | 'recent') =>
      (await clusters.entity.find({ friends: lotr('frodo') }, { version })).content?.map(({ head }) => head.id.name);
    expect(await find('current')).toEqual(['sam']);
    expect(await find('recent')).toEqual([]);
  });

  it('loses its drafts, and discarding also brings back single values', async () => {
    await publish({ sam: { color: 'green' }, frodo: {} });
    await clusters.entity.save(lotr('sam'), { role: 'mayor', friends: [lotr('frodo')] });
    await clusters.entity.remove(lotr('sam'));
    expect(await values('sam')).toEqual({ role: 'deprecated', color: 'public' });
    await clusters.entity.discard(lotr('sam'));
    expect(await role('sam', 'recent')).toBe('sam');

    await clusters.entity.save(lotr('sam'), { role: null });
    await clusters.entity.remove(lotr('sam'));
    await clusters.entity.discard(lotr('sam'));
    expect(await role('sam', 'recent')).toBe('sam');
  });

  it('can be removed although a draft was not complete', async () => {
    await publish({ sam: {} });
    await clusters.entity.save(lotr('sam'), { role: 'x' });
    expect(await ids(clusters.entity.publish(lotr('sam')))).toEqual(['cluster_incomplete']);
    expect(await ids(clusters.entity.remove(lotr('sam'), { publish: true }))).toEqual(['contentManagement_deleted']);
    expect(await stage('sam')).toBe('removed');
  });

  it('is deleted at once if it was never published', async () => {
    await clusters.entity.create(lotr('sam'), { role: 'gardener' });
    const result = await clusters.entity.remove(lotr('sam'));
    expect(result).toMatchObject({ messages: [{ id: 'contentManagement_deleted' }], content: [{ type: 'purged' }] });
    expect(await stage('sam')).toBeUndefined();
  });

  it('refuses a save until the removal is discarded', async () => {
    await publish({ sam: {}, frodo: {} });
    await clusters.entity.remove(lotr('sam'));
    const result = await clusters.write((batch) => {
      batch.entity.save(lotr('frodo'), { role: 'hero' });
      batch.entity.save(lotr('sam'), { role: 'mayor' });
    });
    expect(result).toMatchObject({ messages: [{ id: 'cluster_deprecated', status: 409 }], content: [] });
    expect(await role('frodo', 'recent')).toBe('frodo');
    await clusters.write((batch) => {
      batch.entity.discard(lotr('sam'));
      batch.entity.save(lotr('sam'), { role: 'mayor' });
    });
    expect(await role('sam', 'recent')).toBe('mayor');
  });

  it('can be removed and published in one batch, and purged', async () => {
    await publish({ sam: {}, frodo: {} });
    await clusters.write((batch) => {
      batch.entity.remove(lotr('sam'));
      batch.entity.publish(lotr('sam'));
      batch.entity.remove(lotr('frodo'));
    });
    expect(await stages('sam', 'frodo')).toEqual(['removed', 'deprecated']);
    await clusters.entity.purge(lotr('frodo'));
    expect(await stage('frodo')).toBeUndefined();
  });

  it('shows visitors no difference wherever it stops, and can be repeated', async () => {
    const remove = () => clusters.entity.remove(lotr('sam'));
    await interrupt(createSam, remove, async () => {
      expect(await role('sam')).toBe('gardener');
      await remove();
      expect(await values('sam')).toEqual(all('deprecated'));
    });
    // A publish removes everything, whatever the stage of a single value.
    await interrupt(createSam, remove, async (step) => {
      await clusters.entity.publish(lotr('sam'));
      expect(await stage('sam')).toBe(step === 0 ? 'public' : 'removed');
      expect(await values('sam')).toEqual(step === 0 ? all('public') : {});
    });
    const discard = () => clusters.entity.discard(lotr('sam'));
    await interrupt(
      () => createSam().then(remove),
      discard,
      async () => {
        expect(await role('sam')).toBe('gardener');
        await discard();
        expect(await values('sam')).toEqual(all('public'));
        expect(await stage('sam')).toBe('public');
      },
    );
  });
});

describe('dependent clusters', () => {
  /** Sam with a height that has a source of its own, a friendship with Frodo that has a property, and a twin. */
  const createAll = () =>
    publish({
      source: {},
      height: { properties: [lotr('source')] },
      frodo: {},
      years: {},
      twin: {},
      sam: { properties: [lotr('height')], twin: lotr('twin') },
      friendship: { relation: { ends: [lotr('sam'), lotr('frodo')] }, properties: [lotr('years')] },
    });
  const own = ['sam', 'height', 'source', 'friendship', 'years', 'twin'];
  const same = (value: string | undefined) => own.map(() => value);

  it('go along with every change, through all levels', async () => {
    await createAll();
    await clusters.entity.remove(lotr('sam'));
    expect(await stages(...own)).toEqual(same('deprecated'));
    expect(await stage('frodo')).toBe('public');

    await clusters.entity.discard(lotr('sam'));
    expect(await stages(...own)).toEqual(same('public'));

    await clusters.entity.remove(lotr('sam'));
    await clusters.entity.publish(lotr('sam'), { by: 'person:sam' });
    expect(await stages(...own)).toEqual(same('removed'));
    expect((await versions('years'))?.at(-1)).toMatchObject({ version: [0, 2], by: 'person:sam', removed: true });
    expect(await stage('frodo')).toBe('public');

    await clusters.entity.purge(lotr('sam'));
    expect(await stages(...own)).toEqual(same(undefined));
    expect(await stage('frodo')).toBe('public');
  });

  it('are removed at once with `publish`, and purged also if they are public', async () => {
    await createAll();
    await clusters.entity.remove(lotr('sam'), { publish: true });
    expect(await stages(...own)).toEqual(same('removed'));
    await start();
    await createAll();
    await clusters.entity.purge(lotr('sam'));
    expect(await stages(...own)).toEqual(same(undefined));
  });

  it('publish and lose their drafts together', async () => {
    await createAll();
    for (const name of own) {
      await clusters.entity.save(lotr(name), { role: 'first' });
    }
    await clusters.entity.publish(lotr('sam'));
    expect(await Promise.all(own.map((name) => role(name)))).toEqual(same('first'));
    for (const name of own) {
      await clusters.entity.save(lotr(name), { role: 'second' });
    }
    await clusters.entity.discard(lotr('sam'));
    expect(await Promise.all(own.map((name) => role(name, 'recent')))).toEqual(same('first'));
  });

  it('follow the end that `dependent` names, and `both` works in both directions', async () => {
    await createAll();
    // The source goes with its target, but not the other way round.
    await clusters.entity.remove(lotr('friendship'), { publish: true });
    expect(await stages('friendship', 'years', 'sam', 'frodo')).toEqual(['removed', 'removed', 'public', 'public']);
    // The target goes with its source, but not the other way round.
    await clusters.entity.remove(lotr('height'));
    expect(await stages('height', 'source', 'sam')).toEqual(['deprecated', 'deprecated', 'public']);
    await clusters.entity.remove(lotr('twin'));
    expect(await stages('twin', 'sam', 'height')).toEqual(['deprecated', 'deprecated', 'deprecated']);
  });

  it('are deprecated when they are taken out of a field, and return when they are added again', async () => {
    await createAll();
    const { content: changes } = await clusters.entity.save(lotr('sam'), { properties: [] });
    expect(changes?.map(({ type }) => type)).toEqual(['saved', 'deprecated', 'deprecated']);
    expect(await stages('sam', 'height', 'source')).toEqual(['public', 'deprecated', 'deprecated']);
    await clusters.entity.save(lotr('sam'), { properties: { add: [lotr('height')] } });
    expect(await stages('height', 'source')).toEqual(['public', 'public']);

    await clusters.entity.save(lotr('sam'), { properties: { remove: [lotr('height')] } });
    await clusters.entity.discard(lotr('sam'));
    expect(await stages('height', 'source')).toEqual(['public', 'public']);

    await clusters.entity.save(lotr('sam'), { properties: null });
    await clusters.entity.publish(lotr('sam'));
    expect(await stages('sam', 'height', 'source')).toEqual(['public', 'removed', 'removed']);
  });

  it('are deprecated by the next save if the first one was interrupted', async () => {
    const save = () => clusters.entity.save(lotr('sam'), { properties: [] });
    await interrupt(createAll, save, async () => {
      await save();
      expect(await stages('sam', 'height', 'source')).toEqual(['public', 'deprecated', 'deprecated']);
    });
  });

  it('go along however many others link to them', async () => {
    const others = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`hobbit-${index}`, { friends: [lotr('height')] }]),
    );
    await publish({ height: {}, sam: { properties: [lotr('height')] }, ...others });
    await clusters.entity.save(lotr('sam'), { properties: [] });
    await clusters.entity.publish(lotr('sam'));
    expect(await stages('height', 'hobbit-7')).toEqual(['removed', 'public']);
  });

  it('can move to another cluster in one batch', async () => {
    await publish({ height: {}, sam: { properties: [lotr('height')] }, frodo: {} });
    await clusters.write((batch) => {
      batch.entity.save(lotr('sam'), { properties: [] });
      batch.entity.save(lotr('frodo'), { properties: [lotr('height')] });
    });
    expect(await stage('height')).toBe('public');
    // Without its new place, it goes along with the old one again.
    await clusters.entity.discard(lotr('frodo'));
    expect(await stage('height')).toBe('deprecated');
    await clusters.entity.save(lotr('frodo'), { properties: [lotr('height')] });
    await clusters.entity.publish(lotr('sam'));
    await clusters.entity.publish(lotr('frodo'));
    // What belonged to a cluster earlier isn't purged with it.
    await clusters.entity.purge(lotr('sam'));
    expect(await stage('height')).toBe('public');
  });

  it('stay with their new cluster when the old one is purged before', async () => {
    await publish({ height: {}, sam: { properties: [lotr('height')] }, frodo: {} });
    await clusters.write((batch) => {
      batch.entity.save(lotr('sam'), { properties: [] });
      batch.entity.save(lotr('frodo'), { properties: [lotr('height')] });
      batch.entity.publish(lotr('frodo'));
    });
    await clusters.entity.remove(lotr('frodo'));
    await clusters.entity.purge(lotr('sam'));
    expect(await stage('height')).toBe('deprecated');
    await clusters.entity.discard(lotr('frodo'));
    expect(await stage('height')).toBe('public');
  });

  it('are deleted if they were never published', async () => {
    await publish({ sam: {} });
    const add = (name: string) =>
      clusters.write((batch) => {
        batch.entity.create(lotr(name), {});
        batch.entity.save(lotr('sam'), { properties: [lotr(name)] });
      });
    await add('height');
    const { content: changes } = await clusters.entity.save(lotr('sam'), { properties: [] });
    expect(changes).toMatchObject([{ type: 'saved' }, { type: 'purged', id: { name: 'height' } }]);
    await add('weight');
    await clusters.entity.discard(lotr('sam'));
    await add('age');
    await clusters.entity.remove(lotr('sam'));
    expect(await stages('sam', 'height', 'weight', 'age')).toEqual(['deprecated', undefined, undefined, undefined]);
  });

  it('can be removed through the other side of the link', async () => {
    await createAll();
    const remove = [lotr('friendship')];
    await clusters.entity.save(lotr('sam'), { relations: { remove } });
    expect(await stages('friendship', 'years', 'sam', 'frodo')).toEqual([
      'deprecated',
      'deprecated',
      'public',
      'public',
    ]);
    // It has nothing to do with this one, so nothing happens.
    await clusters.entity.save(lotr('twin'), { relations: { remove: [lotr('height')] } });
    expect(await stage('height')).toBe('public');
    await clusters.entity.publish(lotr('sam'));
    expect(await stages('friendship', 'years')).toEqual(['removed', 'removed']);

    for (const fields of [
      { relations: remove },
      { relations: { add: remove } },
      { relations: { add: remove, remove } },
      { relations: null },
      { propertyOf: { remove } },
    ]) {
      await expect(clusters.entity.save(lotr('frodo'), fields as never)).rejects.toMatchObject({
        messages: [{ id: 'contentManagement_partNotSupported' }],
      });
    }
  });

  it('keep going if a link of their own is removed', async () => {
    await createAll();
    await clusters.entity.save(lotr('friendship'), { relation: { ends: [lotr('frodo')] } });
    expect(await stages('friendship', 'sam')).toEqual(['public', 'public']);
    await clusters.entity.publish(lotr('friendship'));
    await clusters.entity.remove(lotr('sam'), { publish: true });
    expect(await stage('friendship')).toBe('public');
  });

  it('wait for the cluster that is deprecated', async () => {
    await createAll();
    await clusters.entity.remove(lotr('sam'));
    await clusters.entity.save(lotr('frodo'), { role: 'hero' });
    await clusters.entity.publish(lotr('frodo'));
    expect(await stages('friendship', 'frodo')).toEqual(['deprecated', 'public']);
    await clusters.entity.discard(lotr('frodo'));
    expect(await stage('friendship')).toBe('deprecated');
    await clusters.entity.publish(lotr('sam'));
    expect(await stages('friendship', 'frodo')).toEqual(['removed', 'public']);
  });

  it('are named only where the link starts', () => {
    expect(() => link('RELATES', { to: ['entity'], reverse: true, dependent: 'source' })).toThrow('other side');
    expect(() => link('RELATES', { to: ['entity'], versioned: false, dependent: 'source' })).toThrow('no versions');
  });
});

describe('dependent clusters of somebody else', () => {
  const height = 'garden/height';
  const friendship = 'garden/friendship';
  const role = async (id: string, version: 'current' | 'recent') =>
    (await clusters.entity.read(id, { select: { role: true }, version })).content?.fields.role;
  const stageOf = async (id: string) => (await clusters.entity.head(id)).content?.stage;
  const theirs = async () => Promise.all([height, friendship].map(stageOf));

  /** Sam with a property and a relation of somebody else, who has a draft for each. */
  const createAll = async () => {
    await clusters.write((batch) => {
      batch.entity.create(height, { role: 'height' });
      batch.entity.create(lotr('sam'), { role: 'gardener', properties: [height] });
      batch.entity.create(friendship, { role: 'friendship', relation: { ends: [lotr('sam')] } });
      for (const id of [height, lotr('sam'), friendship]) batch.entity.publish(id);
    });
    await clusters.entity.save(height, { role: 'draft' });
    await clusters.entity.save(friendship, { role: 'draft' });
  };
  const expectDrafts = async () => {
    for (const [id, current] of [
      [height, 'height'],
      [friendship, 'friendship'],
    ] as const) {
      expect(await role(id, 'current')).toBe(current);
      expect(await role(id, 'recent')).toBe('draft');
    }
  };

  it('keep their drafts when the other one is published or discarded', async () => {
    await createAll();
    await clusters.entity.save(lotr('sam'), { role: 'mayor' });
    const { content: changes } = await clusters.entity.publish(lotr('sam'));
    expect(changes).toMatchObject([{ id: { name: 'sam' }, type: 'published' }]);
    await expectDrafts();

    await clusters.entity.save(lotr('sam'), { role: 'hero' });
    await clusters.entity.discard(lotr('sam'));
    expect(await role(lotr('sam'), 'recent')).toBe('mayor');
    await expectDrafts();
  });

  it('do not stop a publish with a draft that is not complete', async () => {
    await createAll();
    await clusters.entity.save(height, { role: 'x' });
    await clusters.entity.save(lotr('sam'), { role: 'mayor' });
    expect(await ids(clusters.entity.publish(lotr('sam')))).toEqual(['contentManagement_saved']);
    expect(await role(height, 'recent')).toBe('x');
  });

  it('go along when it is removed, when that is discarded, and when it is purged', async () => {
    await createAll();
    await clusters.entity.remove(lotr('sam'));
    expect(await theirs()).toEqual(['deprecated', 'deprecated']);
    await clusters.entity.discard(lotr('sam'));
    expect(await theirs()).toEqual(['public', 'public']);
    await clusters.entity.remove(lotr('sam'));
    await clusters.entity.publish(lotr('sam'));
    expect(await theirs()).toEqual(['removed', 'removed']);
    await clusters.entity.purge(lotr('sam'));
    expect(await theirs()).toEqual([undefined, undefined]);
  });

  it('come back with the other one wherever the discard stops', async () => {
    await interrupt(
      async () => {
        await createAll();
        await clusters.entity.remove(lotr('sam'));
      },
      () => clusters.entity.discard(lotr('sam')),
      async () => {
        await clusters.entity.discard(lotr('sam'));
        expect(await stage('sam')).toBe('public');
        expect(await theirs()).toEqual(['public', 'public']);
      },
    );
  });

  it('stay when their link is taken out, and when it was only a draft', async () => {
    await createAll();
    await clusters.entity.save(lotr('sam'), { properties: [] });
    await clusters.entity.publish(lotr('sam'));
    await expectDrafts();
    expect(await stageOf(height)).toBe('public');

    await clusters.entity.create('garden/age', { role: 'draft' });
    await clusters.entity.save(lotr('sam'), { properties: ['garden/age'] });
    await clusters.entity.discard(lotr('sam'));
    expect(await role('garden/age', 'recent')).toBe('draft');
  });

  it('are not brought back by a link', async () => {
    await createAll();
    await clusters.entity.save(lotr('sam'), { properties: [] });
    await clusters.entity.remove(height);
    await clusters.entity.save(lotr('sam'), { properties: [height] });
    expect(await stageOf(height)).toBe('deprecated');
  });

  it('are named only for a dependent link', () => {
    expect(() => link('FRIEND', { to: ['entity'], together })).toThrow('neither end is dependent');
  });
});
