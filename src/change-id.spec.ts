import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  asset,
  type ClusterModule,
  content,
  createClusters,
  defineCluster,
  type HomeModule,
  link,
  property,
} from './index.js';
import { memoryModule } from './memory/index.js';

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const Entity = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.string()),
    text: content(z.string(), { localized: true }),
    image: asset({ types: ['image/png'] }),
    friends: link('FRIEND', { to: ['entity'], many: true, properties: z.object({ since: z.string().optional() }) }),
  },
});

const create = (modules: readonly ClusterModule[]) =>
  createClusters({ definitions: [Entity], locales: AppLocale, modules });

const german = { locale: 'de-DE' } as const;
const sam = 'lotr/sam';
const moved = 'shire/sam';

let graph: HomeModule;
let texts: ClusterModule;
let files: ClusterModule;
let clusters: ReturnType<typeof create>;

beforeEach(async () => {
  graph = { ...memoryModule(), holds: ['property', 'link'] };
  texts = { ...memoryModule(), holds: ['content'] };
  // As on disk.
  files = { ...memoryModule(), holds: ['asset'], move: undefined } as unknown as ClusterModule;
  clusters = create([graph, texts, files]);
  await clusters.setup();
});

const messages = async (result: Promise<{ messages: readonly { id: string }[] }>) =>
  (await result).messages.map(({ id }) => id);
const textOf = async (id: string, version: 'current' | 'recent' | readonly [number, number] = 'current') =>
  (await clusters.entity.read(id, { select: { text: true }, version, ...german })).content?.fields.text;

/** Two published versions and a draft. */
const createSam = async () => {
  await clusters.entity.create(sam, { role: 'cook', text: 'one' }, german);
  await clusters.entity.publish(sam, { by: 'person:frodo' });
  await clusters.entity.save(sam, { text: 'two' }, german);
  await clusters.entity.publish(sam);
  await clusters.entity.save(sam, { text: 'three' }, german);
};

describe('changeId', () => {
  it('takes everything along', async () => {
    await createSam();
    await clusters.entity.create('lotr/frodo', {
      friends: [{ cluster: 'entity', id: sam, properties: { since: 'x' } }],
    });
    const { content: before } = await clusters.entity.versions(sam);
    const { content, messages: own } = await clusters.entity.changeId(sam, moved);
    expect(own).toMatchObject([{ id: 'contentManagement_saved', source: `entity/${moved}` }]);
    expect(content).toMatchObject({ id: { universe: 'shire', name: 'sam' }, stage: 'public', version: [0, 2] });
    expect((await clusters.entity.versions(moved)).content).toEqual(before);
    expect(
      await Promise.all([[0, 1] as const, 'current' as const, 'recent' as const].map((one) => textOf(moved, one))),
    ).toEqual(['one', 'two', 'three']);
    const frodo = await clusters.entity.read('lotr/frodo', { select: { friends: true }, version: 'recent' });
    expect(frodo.content?.fields.friends).toMatchObject([{ id: { universe: 'shire', name: 'sam' } }]);
    expect(await messages(clusters.entity.head(sam))).toEqual(['common_notFound']);
    // It can be changed as before, and the old id is free.
    await clusters.entity.publish(moved);
    expect(await textOf(moved)).toBe('three');
    expect(await messages(clusters.entity.create(sam, {}))).toEqual(['contentManagement_saved']);
  });

  it('refuses an id that is taken or unknown, and one without a place', async () => {
    await createSam();
    await clusters.entity.create(moved, { role: 'cook' });
    await clusters.entity.publish(moved);
    await clusters.entity.remove(moved, { publish: true });
    expect(await messages(clusters.entity.changeId(sam, moved))).toEqual(['contentManagement_idUnavailable']);
    expect(await messages(clusters.entity.changeId(sam, sam))).toEqual(['contentManagement_idUnavailable']);
    expect(await messages(clusters.entity.changeId('lotr/nobody', 'shire/nobody'))).toEqual(['common_notFound']);
    await expect(clusters.entity.changeId(sam, '5')).rejects.toMatchObject({ messages: [{ id: 'common_badRequest' }] });
    expect(await textOf(sam)).toBe('two');
  });

  it('refuses a cluster with files that can not move', async () => {
    await createSam();
    await clusters.entity.save(sam, { image: new Blob(['1'], { type: 'image/png' }) });
    expect(await messages(clusters.entity.changeId(sam, moved))).toEqual(['contentManagement_partNotSupported']);
    expect(await textOf(sam)).toBe('two');
  });

  it('can be finished if it was interrupted', async () => {
    await createSam();
    const { moveHead } = graph;
    graph.moveHead = async () => {
      throw new Error('The database is gone.');
    };
    await expect(clusters.entity.changeId(sam, moved)).rejects.toThrow('The database is gone.');
    graph.moveHead = moveHead as NonNullable<typeof moveHead>;
    expect(await messages(clusters.entity.changeId(sam, moved))).toEqual(['contentManagement_saved']);
    expect(await textOf(moved, [0, 1])).toBe('one');
    expect(await textOf(moved, 'recent')).toBe('three');
  });
});

describe('rewrite', () => {
  it('changes a content in all stages, without a new version', async () => {
    await createSam();
    await clusters.entity.create('lotr/frodo', { text: 'one' }, german);
    await clusters.entity.publish('lotr/frodo');
    await clusters.entity.remove('lotr/frodo', { publish: true });
    const count = await clusters.entity.rewrite('text', (value) => (value === 'two' ? value : `${value}!`));
    expect(count).toBe(3);
    expect(await textOf(sam, [0, 1])).toBe('one!');
    expect(await textOf(sam)).toBe('two');
    expect(await textOf(sam, 'recent')).toBe('three!');
    expect(await textOf('lotr/frodo', [0, 1])).toBe('one!');
    expect((await clusters.entity.head(sam)).content?.version).toEqual([0, 2]);
  });

  it('changes the properties of links', async () => {
    await clusters.entity.create(sam, {});
    await clusters.entity.create('lotr/frodo', {
      friends: [{ cluster: 'entity', id: sam, properties: { since: 'old' } }, 'lotr/frodo'],
    });
    const change = (value: unknown) => ((value as { since?: string }).since ? { since: 'new' } : value);
    expect(await clusters.entity.rewrite('friends', change)).toBe(1);
    const { content } = await clusters.entity.read('lotr/frodo', { select: { friends: true }, version: 'recent' });
    expect(content?.fields.friends).toMatchObject([{ properties: { since: 'new' } }, {}]);
  });

  it('goes through more clusters than it reads at once', async () => {
    await clusters.write((batch) => {
      for (let index = 0; index < 101; index += 1) batch.entity.create(`lotr/${index}`, { text: 'a' }, german);
    });
    expect(await clusters.entity.rewrite('text', () => 'b')).toBe(101);
  });

  it('refuses fields that hold no content', async () => {
    for (const field of ['role', 'image', 'unknown']) {
      await expect(clusters.entity.rewrite(field, (value) => value)).rejects.toMatchObject({
        messages: [{ id: 'contentManagement_partNotSupported' }],
      });
    }
  });
});
