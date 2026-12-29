import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { isMessageError } from 'olo-message';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createClusters, defineCluster, group, link, property } from './index.js';
import { memoryModule } from './memory/index.js';

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class UniverseId extends defineId({ keys: [['slug']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.enum(['cook', 'hero', 'king']), { indexed: true }),
    tags: property(z.array(z.string()), { indexed: true }),
    size: property(z.union([z.number(), z.array(z.number())]), { indexed: true }),
    visible: property(z.boolean(), { indexed: true, versioned: false }),
    label: property(z.string()),
    meta: group({ grade: property(z.string(), { indexed: true }) }),
    friends: link('FRIEND', { to: ['entity'], many: true }),
    home: link('IN', { to: ['universe'] }),
  },
});
const UniverseCluster = defineCluster({
  name: 'universe',
  id: UniverseId,
  storeBy: ['slug'],
  fields: { label: property(z.string()), members: link('IN', { to: ['entity'], many: true, reverse: true }) },
});

const createStore = (home = memoryModule()) => ({
  home,
  clusters: createClusters({ definitions: [EntityCluster, UniverseCluster], locales: AppLocale, modules: [home] }),
});
let { home, clusters } = createStore();

type Filter = Parameters<typeof clusters.entity.find>[0];
type Options = Parameters<typeof clusters.entity.find>[1];
const find = async (filter: Filter, options?: Options) => {
  const { content } = await clusters.entity.find(filter, options);
  return (content ?? []).map(({ head }) => OloId.from(head.id)?.name);
};
const recent = { version: 'recent' } as const;

beforeEach(async () => {
  vi.useFakeTimers({ now: 1000, toFake: ['Date'] });
  ({ home, clusters } = createStore());
  await clusters.setup();
  await clusters.write((batch) => {
    const lotr = batch.universe.create('lotr', { label: 'The Lord of the Rings' });
    const sam = batch.entity.create('lotr/sam', {
      role: 'cook',
      tags: ['hobbit', 'gardener'],
      size: 120,
      visible: true,
      home: lotr,
    });
    const frodo = batch.entity.create('lotr/frodo', {
      role: 'hero',
      tags: ['hobbit'],
      size: [120, 125],
      meta: { grade: 'good' },
      friends: [sam],
      home: lotr,
    });
    const aragorn = batch.entity.create('lotr/aragorn', { role: 'king', visible: true, friends: [frodo] });
    for (const id of [sam, frodo, aragorn]) {
      batch.entity.publish(id);
    }
    batch.universe.publish(lotr);
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('find', () => {
  it('finds clusters by properties, in the order of their ids', async () => {
    expect(await find({})).toEqual(['aragorn', 'frodo', 'sam']);
    expect(await find({ role: 'hero' })).toEqual(['frodo']);
    expect(await find({ role: { in: ['king', 'cook'] } })).toEqual(['aragorn', 'sam']);
    expect(await find({ role: { in: [] } })).toEqual([]);
    expect(await find({ visible: true, role: 'cook' })).toEqual(['sam']);
    expect(await find({ meta: { grade: 'good' } })).toEqual(['frodo']);
    expect(await find({ role: undefined, visible: true })).toEqual(['aragorn', 'sam']);
  });

  it('looks into lists', async () => {
    expect(await find({ tags: 'hobbit' })).toEqual(['frodo', 'sam']);
    expect(await find({ tags: { in: ['gardener', 'wizard'] } })).toEqual(['sam']);
    expect(await find({ size: 120 })).toEqual(['frodo', 'sam']);
    expect(await find({ size: 125, tags: 'hobbit' })).toEqual(['frodo']);
  });

  it('finds clusters by links, from both sides', async () => {
    expect(await find({ friends: 'lotr/sam' })).toEqual(['frodo']);
    expect(await find({ friends: { in: ['lotr/sam', { universe: 'lotr', name: 'frodo' }] } })).toEqual([
      'aragorn',
      'frodo',
    ]);
    expect(await find({ home: 'lotr', role: 'hero' })).toEqual(['frodo']);
    expect(await find({ friends: 'lotr/nobody' })).toEqual([]);
    const universes = async (id: string) => (await clusters.universe.find({ members: id })).content?.length;
    expect(await universes('lotr/sam')).toBe(1);
    expect(await universes('lotr/aragorn')).toBe(0);
  });

  it('returns the selected fields', async () => {
    const { content } = await clusters.entity.find({ role: 'hero' }, { select: { friends: { role: true } } });
    expect(content).toHaveLength(1);
    expect(content?.[0]?.head).toMatchObject({ cluster: 'entity', version: [0, 1] });
    expect(content?.[0]?.fields.friends?.[0]?.fields.role).toBe('cook');
  });

  it('searches in the state that was asked for', async () => {
    vi.setSystemTime(2000);
    await clusters.entity.save('lotr/sam', { role: 'hero', friends: ['lotr/aragorn'], home: null });
    await clusters.entity.create('lotr/merry', { role: 'hero' });
    expect(await find({ role: 'hero' })).toEqual(['frodo']);
    expect(await find({ role: 'hero' }, recent)).toEqual(['frodo', 'merry', 'sam']);
    expect(await find({ role: 'cook' }, recent)).toEqual([]);
    expect(await find({ friends: 'lotr/aragorn' })).toEqual([]);
    expect(await find({ friends: 'lotr/aragorn' }, recent)).toEqual(['sam']);
    expect(await find({ home: 'lotr' }, recent)).toEqual(['frodo']);

    await clusters.entity.publish('lotr/sam');
    expect(await find({ role: 'hero' })).toEqual(['frodo', 'sam']);
    expect(await find({ role: 'cook' })).toEqual([]);
    const before = { version: { at: new Date(1500).toISOString() } } as const;
    expect(await find({ role: 'cook' }, before)).toEqual(['sam']);
    expect(await find({ home: 'lotr' }, before)).toEqual(['frodo', 'sam']);
    expect(await find({}, { version: { at: new Date(500).toISOString() } })).toEqual([]);

    await clusters.entity.remove('lotr/sam', { publish: true });
    expect(await find({ role: 'hero' })).toEqual(['frodo']);
    expect(await find({ role: 'cook' }, before)).toEqual(['sam']);
  });

  it('shows the old version until a publish is finished', async () => {
    await clusters.entity.save('lotr/sam', { role: 'king', friends: ['lotr/frodo'] });
    const { commitHeads } = home;
    // It announces the version and applies it, but doesn't switch.
    vi.spyOn(home, 'commitHeads').mockImplementation(async (changes) => {
      if (changes.some((change) => change.type === 'update' && change.set.versions)) {
        throw new Error('down');
      }
      return commitHeads.call(home, changes);
    });
    vi.setSystemTime(2000);
    await expect(clusters.entity.publish('lotr/sam')).rejects.toThrow('down');
    vi.mocked(home.commitHeads).mockRestore();

    const now = { version: { at: new Date(3000).toISOString() } } as const;
    for (const options of [undefined, now]) {
      expect(await find({ role: 'cook' }, options)).toEqual(['sam']);
      expect(await find({ role: 'king' }, options)).toEqual(['aragorn']);
      expect(await find({ friends: 'lotr/frodo' }, options)).toEqual(['aragorn']);
    }
    expect(await clusters.repair()).toBe(1);
    expect(await find({ role: 'cook' })).toEqual([]);
    expect(await find({ friends: 'lotr/frodo' })).toEqual(['aragorn', 'sam']);
  });

  it('goes through the results in pages', async () => {
    // Clusters that aren't published are in between, but no page is shorter because of them.
    for (const name of ['b1', 'b2', 'g1', 'g2']) {
      await clusters.entity.create(`lotr/${name}`, { role: 'king' });
    }
    expect(await find({}, { limit: 2 })).toEqual(['aragorn', 'frodo']);
    expect(await find({}, { limit: 2, after: 'lotr/frodo' })).toEqual(['sam']);
    expect(await find({}, { limit: 2, after: 'lotr/sam' })).toEqual([]);
    expect(await find({}, { limit: 3 })).toEqual(['aragorn', 'frodo', 'sam']);
    expect(await find({ role: 'king' }, { ...recent, limit: 3, after: 'lotr/b1' })).toEqual(['b2', 'g1', 'g2']);
  });

  it.each([
    ['a field that is unknown', { name: 'sam' }, {}, ['filter', 'name']],
    ['a field without an index', { label: 'x' }, {}, ['filter', 'label']],
    ['a field in a group', { meta: { size: 1 } }, {}, ['filter', 'meta', 'size']],
    ['a value of the wrong kind', { role: { like: 'c' } }, {}, ['filter', 'role']],
    ['an id', { friends: { in: [{ universe: 'lotr' }] } }, {}, ['filter', 'friends']],
    ['a filter', 'role', {}, ['filter']],
    ['a version of one cluster', {}, { version: [0, 1] }, ['version']],
    ['a limit', {}, { limit: 0 }, ['limit']],
    ['a place to start', {}, { after: { id: 99 } }, ['after']],
  ])('refuses %s', async (_, filter, options, path) => {
    const error = await clusters.entity.find(filter as Filter, options as Options).catch((reason: unknown) => reason);
    expect(isMessageError(error) && error.messages[0]?.path).toEqual(path);
  });
});

describe('heads', () => {
  const list = async (options?: Parameters<typeof clusters.entity.heads>[0]) =>
    ((await clusters.entity.heads(options)).content ?? []).map(({ id, stage }) => `${OloId.from(id)?.name} ${stage}`);

  it('lists all clusters of a kind, also drafts and removed ones, as `head` returns them', async () => {
    const before = await list();
    await clusters.entity.create('lotr/bilbo', { role: 'hero' });
    await clusters.entity.create('lotr/gone', { role: 'hero' });
    await clusters.entity.publish('lotr/gone');
    await clusters.entity.remove('lotr/gone', { publish: true });
    expect(await find({}, recent)).not.toContain('gone');
    expect(await list()).toEqual([...before, 'bilbo draft', 'gone removed'].sort());
    const { content = [] } = await clusters.entity.heads();
    expect(content.find(({ stage }) => stage === 'removed')).toEqual((await clusters.entity.head('lotr/gone')).content);
  });

  it('lists them in parts', async () => {
    const all = await list();
    const parts: string[] = [];
    let after: string | undefined;
    for (;;) {
      const part = await list({ limit: 2, ...(after !== undefined && { after }) });
      parts.push(...part);
      if (part.length < 2) break;
      after = `lotr/${part.at(-1)?.split(' ')[0]}`;
    }
    expect(parts).toEqual(all);
  });

  it('leaves out one that is being purged, and still fills the part', async () => {
    const all = await list();
    const [head] = await home.heads({ cluster: 'entity', ids: [{ universe: 'lotr', name: all[0]?.split(' ')[0] }] });
    if (!head) throw new Error('The head is missing.');
    await home.commitHeads([{ type: 'update', head, set: { purging: true } }]);
    expect(await list({ limit: 2 })).toEqual(all.slice(1, 3));
  });

  it('refuses a wrong limit or place', async () => {
    for (const options of [{ limit: 0 }, { limit: 1.5 }, { after: '' }]) {
      await expect(clusters.entity.heads(options)).rejects.toSatisfy(isMessageError);
    }
  });
});
