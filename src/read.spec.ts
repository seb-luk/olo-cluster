import { defineId, type IdData } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { createLogger, memoryOutput } from 'olo-logger';
import { isMessageError, Result } from 'olo-message';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import type { ClusterRef, ElementState, NewElement } from './element.js';
import {
  type AssetSource,
  asset,
  type ClusterModule,
  content,
  createClusters,
  defineCluster,
  type FieldKind,
  group,
  type HomeModule,
  link,
  type NewHead,
  property,
  type VersionFor,
} from './index.js';
import { memoryModule } from './memory/index.js';

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class UniverseId extends defineId({ keys: [['slug']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.string(), { indexed: true }),
    metaData: group({
      text: content(z.object({ title: z.string() }), { localized: true }),
      authors: link('AUTHOR', { to: ['entity'], many: true }),
    }),
    contents: content(z.string(), { localized: true }),
    friends: link('FRIEND', { to: ['entity'], many: true, properties: z.object({ since: z.number() }) }),
    friendOf: link('FRIEND', {
      to: ['entity'],
      many: true,
      reverse: true,
      properties: z.object({ since: z.number() }),
    }),
    parent: link('PART', { to: ['entity', 'universe'] }),
    image: asset({ types: ['image/png'] }),
  },
});
const UniverseCluster = defineCluster({
  name: 'universe',
  id: UniverseId,
  storeBy: ['slug'],
  fields: { label: property(z.string()), parts: link('PART', { to: ['entity'], many: true, reverse: true }) },
});
const definitions = [EntityCluster, UniverseCluster] as const;

const entity = (name: string): ClusterRef => ({ cluster: 'entity', key: ['lotr', name] });
const lotr: ClusterRef = { cluster: 'universe', key: ['lotr'] };
const nameOf = (id: IdData<typeof OloId>): string => `${id.universe}/${id.name}`;
const v1 = { version: [0, 1], published: 100 } as const;
const v2 = { version: [0, 2], published: 200 } as const;

let home: HomeModule;
const create = (modules: readonly ClusterModule[] = [home], logger = createLogger({ app: 'test', outputs: [] })) =>
  createClusters({ definitions, locales: AppLocale, modules, logger });
let clusters: ReturnType<typeof create>;

type Values = Record<string, unknown>;
/** Adds elements: `{ role: 'hero', 'contents@de-DE': 'Text' }`. */
const add = async (ref: ClusterRef, values: Values, state: Partial<ElementState> = {}) => {
  const elements = Object.entries(values).map(([name, value]) => {
    const [field, locale] = name.split('@') as [string, string | undefined];
    const slot = { ...ref, field, ...(locale && { locale }) };
    return { stage: 'public', published: 100, value, ...state, slot } as NewElement;
  });
  expect(await home.commit(elements.map((element) => ({ type: 'add', element })))).toEqual([]);
};
const addLink = async (
  from: ClusterRef,
  field: string,
  target: ClusterRef,
  value = {},
  state: Partial<ElementState> = {},
) => {
  const element = { stage: 'public', published: 100, value, ...state, slot: { ...from, field, target } } as NewElement;
  expect(await home.commit([{ type: 'add', element }])).toEqual([]);
};
const addHead = async (ref: ClusterRef, more: Partial<NewHead> = {}) => {
  const id = ref.cluster === 'universe' ? { slug: ref.key[0] } : { universe: ref.key[0], name: ref.key[1] };
  const head: NewHead = { ...ref, id, stage: 'public', versions: [v1], ...more };
  expect(await home.commitHeads([{ type: 'add', head }])).toEqual([]);
};

const draft = { stage: 'draft', published: undefined, base: [0, 1], complete: true } as const;
const old = { stage: 'removed', published: 100, removed: 200 } as const;

beforeEach(async () => {
  home = memoryModule();
  clusters = create();
  await clusters.setup();
  await addHead(entity('sam'), { id: { id: 5, universe: 'lotr', name: 'sam' } });
});

describe('read', () => {
  it('reads the selected fields and nothing else', async () => {
    await add(entity('sam'), { role: 'gardener', 'metaData.text@en-GB': { title: 'Sam' }, 'contents@en-GB': 'Text' });
    const result = await clusters.entity.read('lotr/sam', { select: { role: true, metaData: { text: true } } });
    expect(Result.isSuccess(result)).toBe(true);
    expect(result.content).toEqual({
      head: {
        cluster: 'entity',
        id: { id: 5, universe: 'lotr', name: 'sam' },
        stage: 'public',
        version: [0, 1],
        published: '1970-01-01T00:00:00.100Z',
      },
      locale: 'en-GB',
      fields: { role: 'gardener', metaData: { text: { title: 'Sam' } } },
      missing: [],
    });
    expectTypeOf(result.content?.fields.metaData?.text?.title).toEqualTypeOf<string | undefined>();
  });

  it('finds a cluster by every key and form of its id', async () => {
    for (const id of [{ id: 5 }, 'lotr/sam', { universe: 'lotr', name: 'sam' }, new OloId('lotr/sam')]) {
      expect((await clusters.entity.read(id)).content?.head.id).toEqual({ id: 5, universe: 'lotr', name: 'sam' });
    }
  });

  it('reads only the head without a selection', async () => {
    const read = vi.spyOn(home, 'read');
    expect((await clusters.entity.read('lotr/sam')).content).toMatchObject({ fields: {}, missing: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it('reports a cluster that does not exist, or not yet', async () => {
    await addHead(entity('new'), { stage: 'draft', versions: [] });
    for (const name of ['nobody', 'new']) {
      const result = await clusters.entity.read(`lotr/${name}`);
      expect(result.content).toBeUndefined();
      expect(Result.status(result)).toBe(404);
      expect(result.messages[0]?.source).toBe(`entity/lotr/${name}`);
    }
    expect((await clusters.entity.read('lotr/new', { version: 'recent' })).content?.head.stage).toBe('draft');
  });

  it('reads several clusters in the order of the ids', async () => {
    await addHead(entity('frodo'));
    const heads = vi.spyOn(home, 'heads');
    const result = await clusters.entity.readMany(['lotr/frodo', 'lotr/nobody', { id: 5 }]);
    expect(result.content?.map((one) => one?.head.id)).toMatchObject([{ name: 'frodo' }, undefined, { name: 'sam' }]);
    expect(result.messages.map(({ status }) => status)).toEqual([200, 404, 200]);
    expect(heads).toHaveBeenCalledTimes(1);
    expect((await clusters.entity.readMany([])).content).toEqual([]);
  });

  it.each([
    ['an unknown field', { select: { nope: true } }, ['select', 'nope']],
    ['an unknown field in a group', { select: { metaData: { nope: true } } }, ['select', 'metaData', 'nope']],
    ['an unknown field behind a link', { select: { friends: { nope: true } } }, ['select', 'friends', 'nope']],
    ['parts of a property', { select: { role: { a: true } } }, ['select', 'role']],
    ['false', { select: { role: false } }, ['select', 'role']],
    ['a name every object has', { select: { constructor: true } }, ['select', 'constructor']],
    ['no steps', { select: { friends: { $steps: 0 } } }, ['select', 'friends', '$steps']],
    ['links without steps', { select: { friends: { $follow: ['friends'] } } }, ['select', 'friends', '$follow']],
    ['no links', { select: { friends: { $steps: 2, $follow: [] } } }, ['select', 'friends', '$follow']],
    ['a field to follow', { select: { friends: { $steps: 2, $follow: ['role'] } } }, ['select', 'friends', '$follow']],
    [
      'a link out of reach',
      { select: { friends: { $steps: 2, $follow: ['friends', 'parts'] } } },
      ['select', 'friends', '$follow'],
    ],
    ['steps at the top', { select: { $steps: 2 } }, ['select', '$steps']],
    ['a selection that is a list', { select: ['role'] }, ['select']],
    ['an unknown version', { version: 'latest' }, ['version']],
    ['an unknown locale', { locale: 'fr-FR' }, ['locale']],
  ])('rejects %s', async (_name, options, path) => {
    const error = await clusters.entity.read('lotr/sam', options as never).catch((thrown: unknown) => thrown);
    expect(isMessageError(error) && error.messages).toMatchObject([{ path }]);
  });

  it('rejects an id that can not be read', async () => {
    await expect(clusters.entity.read('')).rejects.toMatchObject({ messages: [{ status: 400, path: ['id'] }] });
    await expect(clusters.entity.readMany(['lotr/sam', ''])).rejects.toMatchObject({
      messages: [{ path: ['ids', 1] }],
    });
  });

  it('logs the operation', async () => {
    const output = memoryOutput();
    await create([home], createLogger({ app: 'test', outputs: [output] })).entity.read('lotr/sam');
    expect(output.records).toMatchObject([{ operation: 'cluster.read', outcome: 'success' }]);
  });
});

describe('languages', () => {
  beforeEach(() =>
    add(entity('sam'), {
      role: 'gardener',
      'metaData.text@de-DE': { title: 'Sam' },
      'metaData.text@en-GB': { title: 'Sam' },
      'contents@en-GB': 'Text',
    }),
  );
  const select = { role: true, metaData: { text: true }, contents: true } as const;

  it('takes one locale for all fields and lists what is missing', async () => {
    const { content: german } = await clusters.entity.read('lotr/sam', { select, locale: 'de-DE' });
    expect(german).toMatchObject({ locale: 'de-DE', missing: [{ field: 'contents', locales: ['en-GB'] }] });
    expect(german?.fields).toEqual({ role: 'gardener', metaData: { text: { title: 'Sam' } } });
  });

  it('follows the order of the request, not the number of fields', async () => {
    const read = async (locale: readonly ('de-DE' | 'en-GB' | 'de-CH')[]) =>
      (await clusters.entity.read('lotr/sam', { select, locale })).content?.locale;
    expect(await read(['de-DE', 'en-GB'])).toBe('de-DE');
    expect(await read(['en-GB', 'de-DE'])).toBe('en-GB');
    expect(await read(['de-CH'])).toBeUndefined();
  });

  it('adds the fallbacks to a single tag', async () => {
    const { content: swiss } = await clusters.entity.read('lotr/sam', { select, locale: 'de-CH' });
    expect(swiss?.locale).toBe('de-DE');
  });

  it('shows fields without a language even if none fits', async () => {
    const { content: none } = await clusters.entity.read('lotr/sam', { select, locale: ['de-CH'] });
    expect(none?.fields).toEqual({ role: 'gardener' });
    expect(none?.missing).toEqual([
      { field: 'metaData.text', locales: ['de-DE', 'en-GB'] },
      { field: 'contents', locales: ['en-GB'] },
    ]);
  });

  it('lets linked clusters have their own', async () => {
    await addHead(entity('frodo'));
    await add(entity('frodo'), { 'contents@en-GB': 'Only English' });
    await addLink(entity('sam'), 'friends', entity('frodo'));
    const result = await clusters.entity.read('lotr/sam', {
      select: { metaData: { text: true }, friends: { contents: true } },
      locale: 'de-DE',
    });
    expect(result.content).toMatchObject({ locale: 'de-DE', fields: { friends: [{ locale: 'en-GB' }] } });
  });
});

describe('versions', () => {
  beforeEach(async () => {
    await addHead(entity('frodo'), { versions: [v1, v2] });
    await add(entity('frodo'), { role: 'old' }, old);
    await add(entity('frodo'), { role: 'new' }, { published: 200 });
    await add(entity('frodo'), { role: 'draft' }, { ...draft, base: [0, 2] });
  });
  const role = async (
    version?: Parameters<typeof clusters.entity.read>[1] extends infer O | undefined
      ? O extends { version?: infer V }
        ? V
        : never
      : never,
  ) => (await clusters.entity.read('lotr/frodo', { select: { role: true }, version })).content?.fields.role;

  it('shows visitors the current version and editors the draft', async () => {
    expect(await role()).toBe('new');
    expect(await role('current')).toBe('new');
    expect(await role('recent')).toBe('draft');
  });

  it('reads a version by its number', async () => {
    expect(await role([0, 1])).toBe('old');
    expect(await role([0, 2])).toBe('new');
    expect(await role([0, 3])).toBeUndefined();
  });

  it('reads the version that was current at a time', async () => {
    const at = (time: number) => ({ at: new Date(time).toISOString() });
    expect(await role(at(99))).toBeUndefined();
    expect(await role(at(150))).toBe('old');
    expect(await role(at(5000))).toBe('new');
    const { content: then } = await clusters.entity.read('lotr/frodo', { version: at(150) });
    expect(then?.head.version).toEqual([0, 1]);
  });

  it('shows the old version until a publish is finished', async () => {
    const [head] = await home.heads({ refs: [entity('frodo')] });
    const publishing = { version: [0, 3], published: 300 } as const;
    await home.commitHeads(head ? [{ type: 'update', head, set: { publishing } }] : []);
    const elements = await home.read([{ from: entity('frodo'), state: 'latest' }]);
    const [element] = elements.filter(({ stage }) => stage === 'draft');
    const [current] = elements.filter(({ stage }) => stage === 'public');
    if (!element || !current) {
      throw new Error('The elements are missing.');
    }
    const steps = [
      { type: 'update', element: current, set: { stage: 'removed', published: 200, removed: 300 } },
      { type: 'update', element, set: { stage: 'public', published: 300, base: undefined } },
    ] as const;
    for (const step of steps) {
      expect(await home.commit([step])).toEqual([]);
      expect(await role()).toBe('new');
      expect(await role({ at: new Date(5000).toISOString() })).toBe('new');
      expect(await role('recent')).toBe('draft');
    }
  });

  it('shows linked clusters as they were at that time', async () => {
    await addLink(entity('sam'), 'friends', entity('frodo'));
    const friend = async (version: 'current' | readonly [number, number]) =>
      (await clusters.entity.read('lotr/sam', { select: { friends: { role: true } }, version })).content?.fields
        .friends?.[0]?.fields.role;
    expect(await friend([0, 1])).toBe('old');
    // Sam's current version is older than Frodo's, but visitors see the current version of both.
    expect(await friend('current')).toBe('new');
  });

  it('shows a removed cluster only in its earlier versions', async () => {
    const removal = { version: [0, 2], published: 200 } as const;
    await addHead(entity('boromir'), { stage: 'removed', versions: [v1, removal] });
    await addLink(entity('sam'), 'friends', entity('boromir'));
    const read = async (version: 'current' | 'recent' | readonly [number, number] | { at: string }) =>
      (await clusters.entity.read('lotr/boromir', { version })).content?.head;
    expect(await read('current')).toBeUndefined();
    expect(await read('recent')).toBeUndefined();
    expect(await read({ at: new Date(200).toISOString() })).toBeUndefined();
    expect(await read([0, 1])).toMatchObject({ removed: '1970-01-01T00:00:00.200Z' });
    const { content: sam } = await clusters.entity.read('lotr/sam', { select: { friends: true } });
    expect(sam?.fields.friends).toEqual([]);
  });

  it('hides a cluster that is being purged', async () => {
    await addHead(entity('gollum'), { purging: true });
    expect((await clusters.entity.read('lotr/gollum', { version: [0, 1] })).content).toBeUndefined();
    expect((await clusters.entity.head('lotr/gollum')).content).toBeUndefined();
  });
});

describe('links', () => {
  beforeEach(async () => {
    await Promise.all(['frodo', 'merry', 'pippin'].map((name) => addHead(entity(name))));
    await addHead(lotr);
    await add(lotr, { label: 'The Lord of the Rings' });
    await add(entity('frodo'), { role: 'ring-bearer' });
  });

  it('reads ids, or fields, in the order of the links', async () => {
    await addLink(entity('sam'), 'friends', entity('frodo'), { order: 2, properties: { since: 3001 } });
    await addLink(entity('sam'), 'friends', entity('pippin'), { order: 1 });
    const ids = await clusters.entity.read('lotr/sam', { select: { friends: true } });
    expect(ids.content?.fields.friends).toEqual([
      { cluster: 'entity', id: { universe: 'lotr', name: 'pippin' } },
      { cluster: 'entity', id: { universe: 'lotr', name: 'frodo' }, properties: { since: 3001 } },
    ]);
    const roles = await clusters.entity.read('lotr/sam', { select: { friends: { role: true } } });
    expect(roles.content?.fields.friends?.map(({ fields }) => fields.role)).toEqual([undefined, 'ring-bearer']);
  });

  it('reads a single target of any kind, with the fields it has', async () => {
    await addLink(entity('sam'), 'parent', lotr);
    await addLink(entity('frodo'), 'parent', entity('sam'));
    const select = { parent: { label: true, role: true } } as const;
    const parent = async (name: string) =>
      (await clusters.entity.read(`lotr/${name}`, { select })).content?.fields.parent;
    expect(await parent('sam')).toMatchObject({ cluster: 'universe', fields: { label: 'The Lord of the Rings' } });
    expect(await parent('frodo')).toMatchObject({ cluster: 'entity', fields: {} });
    expect(await parent('merry')).toBeUndefined();
  });

  it('reads links from the other side, each at the version of the cluster it belongs to', async () => {
    await addLink(entity('sam'), 'friends', entity('frodo'), { properties: { since: 1 } });
    await addLink(entity('merry'), 'friends', entity('frodo'), {}, draft);
    await addHead(entity('late'), { versions: [v1, v2] });
    await addLink(entity('late'), 'friends', entity('frodo'), {}, { published: 200 });
    await addHead(entity('former'), { versions: [v1, v2] });
    await addLink(entity('former'), 'friends', entity('frodo'), {}, old);
    const names = async (version: 'current' | 'recent' | readonly [number, number]) =>
      (await clusters.entity.read('lotr/frodo', { select: { friendOf: true }, version })).content?.fields.friendOf?.map(
        ({ id }) => nameOf(id),
      );
    expect(await names('current')).toEqual(['lotr/late', 'lotr/sam']);
    expect(await names('recent')).toEqual(['lotr/late', 'lotr/merry', 'lotr/sam']);
    expect(await names([0, 1])).toEqual(['lotr/former', 'lotr/sam']);

    await addLink(entity('sam'), 'parent', lotr);
    const { content: universe } = await clusters.universe.read('lotr', { select: { parts: { friends: true } } });
    expect(universe?.fields.parts?.[0]?.fields.friends?.[0]?.properties.since).toBe(1);
  });

  it('follows a link over several steps, and stops in a circle', async () => {
    const chain = ['sam', 'frodo', 'merry', 'pippin'];
    for (const [index, name] of chain.entries()) {
      await addLink(entity(name), 'friends', entity(chain[(index + 1) % chain.length] as string));
    }
    const follow = async ($steps: number) => {
      const { content: sam } = await clusters.entity.read('lotr/sam', { select: { friends: { $steps, role: true } } });
      const names: string[] = [];
      let step = sam?.fields.friends;
      while (step?.[0]) {
        names.push(nameOf(step[0].id));
        step = step[0].next;
      }
      return names;
    };
    expect(await follow(1)).toEqual(['lotr/frodo']);
    expect(await follow(2)).toEqual(['lotr/frodo', 'lotr/merry']);
    // The way leads back to Sam, and ends there.
    expect(await follow(100)).toEqual(['lotr/frodo', 'lotr/merry', 'lotr/pippin', 'lotr/sam']);
  });

  it('follows links in groups, and ends at a kind that has no such link', async () => {
    await addLink(entity('sam'), 'metaData.authors', entity('frodo'));
    await addLink(entity('frodo'), 'metaData.authors', entity('merry'));
    const { content: authors } = await clusters.entity.read('lotr/sam', {
      select: { metaData: { authors: { $steps: 2 } } },
    });
    expect(authors?.fields.metaData?.authors?.[0]?.next?.[0]?.id).toEqual({ universe: 'lotr', name: 'merry' });

    await addLink(entity('sam'), 'parent', lotr);
    const { content: parent } = await clusters.entity.read('lotr/sam', { select: { parent: { $steps: 3 } } });
    expect(parent?.fields.parent).toEqual({
      cluster: 'universe',
      id: { slug: 'lotr' },
      fields: {},
      missing: [],
    });
  });

  it('follows several links in one path, and names the one that led to each target', async () => {
    await addLink(entity('sam'), 'friends', entity('frodo'), { properties: { since: 1 } });
    await addLink(entity('sam'), 'metaData.authors', entity('merry'));
    await addLink(entity('frodo'), 'metaData.authors', entity('merry'));
    await addLink(entity('frodo'), 'friends', entity('pippin'), { properties: { since: 2 } });
    await addLink(entity('merry'), 'parent', lotr);
    const { content: sam } = await clusters.entity.read('lotr/sam', {
      select: { friends: { $steps: 3, $follow: ['friends', 'metaData.authors', 'parent'], role: true } },
    });
    // The first step takes only the link that was selected.
    expect(sam?.fields.friends).toHaveLength(1);
    const next = sam?.fields.friends?.[0]?.next ?? [];
    expect(next.map(({ via, id }) => [via, id])).toEqual([
      ['friends', { universe: 'lotr', name: 'pippin' }],
      ['metaData.authors', { universe: 'lotr', name: 'merry' }],
    ]);
    expect(next[0]?.via === 'friends' && next[0].properties.since).toBe(2);
    expect(next[1]?.next).toMatchObject([{ via: 'parent', cluster: 'universe', id: { slug: 'lotr' } }]);
    // Without `$follow`, nothing has changed.
    const { content: plain } = await clusters.entity.read('lotr/sam', { select: { friends: { $steps: 2 } } });
    expect(plain?.fields.friends?.[0]?.next?.[0]).not.toHaveProperty('via');
  });

  it('asks each store once per level, however many clusters there are', async () => {
    for (const name of ['frodo', 'merry', 'pippin']) {
      await addLink(entity('sam'), 'friends', entity(name));
      await addLink(entity(name), 'parent', lotr);
    }
    const read = vi.spyOn(home, 'read');
    const heads = vi.spyOn(home, 'heads');
    await clusters.entity.read('lotr/sam', { select: { friends: { role: true, parent: { label: true } } } });
    // Two levels of links, and one query for all values.
    expect(read).toHaveBeenCalledTimes(3);
    expect(heads).toHaveBeenCalledTimes(3);
  });
});

describe('another version for some clusters', () => {
  /** The drafts of everything but Sam belong to somebody else. */
  const versionFor: VersionFor = ({ cluster, id }) =>
    cluster === 'entity' && id['name'] === 'sam' ? undefined : 'current';

  beforeEach(async () => {
    await add(entity('sam'), { role: 'gardener' }, { published: 100 });
    await add(entity('sam'), { role: 'mayor' }, draft);
    await addHead(entity('frodo'), { versions: [v1, v2] });
    await add(entity('frodo'), { role: 'old' }, old);
    await add(entity('frodo'), { role: 'new' }, { published: 200 });
    await add(entity('frodo'), { role: 'draft' }, draft);
    await addHead(entity('merry'), { stage: 'draft', versions: [] });
    await add(entity('merry'), { role: 'draft' }, draft);
    await addLink(entity('sam'), 'friends', entity('frodo'), {}, draft);
    await addLink(entity('sam'), 'friends', entity('merry'), {}, draft);
  });
  const select = { role: true, friends: { role: true } } as const;

  it('shows the drafts of one cluster, and the current version of those that it leads to', async () => {
    const { content: sam } = await clusters.entity.read('lotr/sam', { select, version: 'recent', versionFor });
    expect(sam?.fields.role).toBe('mayor');
    expect(sam?.stamp).toBeDefined();
    const [frodo, merry] = sam?.fields.friends ?? [];
    expect(frodo).toMatchObject({ id: { name: 'frodo' }, fields: { role: 'new' } });
    expect(frodo).not.toHaveProperty('stamp');
    // It has no current version. The link stays, but says nothing about it.
    expect(merry).toMatchObject({ id: { name: 'merry' }, fields: {}, missing: [] });
    expect(merry?.fields).toEqual({});
    expect(merry).not.toHaveProperty('stamp');
  });

  it('counts for the cluster that is asked for, too', async () => {
    const all: VersionFor = () => 'current';
    for (const version of ['recent', [0, 1]] as const) {
      const { content } = await clusters.entity.read('lotr/frodo', { select, version, versionFor: all });
      expect(content?.fields.role).toBe('new');
      expect(content).not.toHaveProperty('stamp');
    }
    expect((await clusters.entity.read('lotr/merry', { version: 'recent', versionFor: all })).content).toBeUndefined();
  });

  it('leaves out what has no current version, except in a draft', async () => {
    const { content: sam } = await clusters.entity.read('lotr/sam', { select, versionFor });
    expect(sam?.fields).toEqual({ role: 'gardener', friends: [] });
  });
});

describe('head, versions and changes', () => {
  it('gives the head and the versions in every stage', async () => {
    await addHead(entity('new'), { stage: 'draft', versions: [] });
    expect((await clusters.entity.head('lotr/new')).content).toEqual({
      cluster: 'entity',
      id: { universe: 'lotr', name: 'new' },
      stage: 'draft',
    });
    expect((await clusters.entity.versions('lotr/new')).content).toEqual([]);
    expect((await clusters.entity.versions('lotr/sam')).content).toEqual([
      { version: [0, 1], published: '1970-01-01T00:00:00.100Z' },
    ]);
    expect(Result.status(await clusters.entity.head('lotr/nobody'))).toBe(404);
  });

  it('lists unpublished changes', async () => {
    await add(entity('sam'), { role: 'public', 'contents@en-GB': 'public' });
    await add(entity('sam'), { 'contents@de-DE': 'neu' }, { ...draft, complete: false });
    await add(entity('sam'), { 'contents@en-GB': 'new' }, draft);
    await Promise.all(['a', 'b'].map((name) => addHead(entity(name))));
    await addLink(entity('sam'), 'friends', entity('a'), {}, { stage: 'deprecated', base: [0, 1] });
    await addLink(entity('sam'), 'friends', entity('b'), {}, draft);
    expect((await clusters.entity.changes('lotr/sam')).content).toEqual([
      { field: 'contents', locale: 'de-DE', stage: 'draft', complete: false },
      { field: 'contents', locale: 'en-GB', stage: 'draft', complete: true },
      { field: 'friends', stage: 'draft', complete: true },
    ]);
  });
});

describe('what is available', () => {
  const read = async (options: object = {}) =>
    (await clusters.entity.read('lotr/sam', { available: true, ...options })).content?.available;

  it('lists all fields with a value, whether they are selected or not', async () => {
    await add(entity('sam'), {
      role: 'gardener',
      'metaData.text@en-GB': { title: 'Sam' },
      'metaData.text@de-DE': { title: 'Sam' },
      'contents@en-GB': 'Text',
    });
    const expected = [
      { field: 'role' },
      { field: 'metaData.text', locales: ['de-DE', 'en-GB'] },
      { field: 'contents', locales: ['en-GB'] },
    ];
    expect(await read()).toEqual(expected);
    expect(await read({ select: { role: true, contents: true }, locale: 'de-DE' })).toEqual(expected);
    expect((await clusters.entity.find({}, { available: true })).content?.[0]?.available).toEqual(expected);
    expect((await clusters.entity.read('lotr/sam')).content).not.toHaveProperty('available');
  });

  it('does not load the values in any language', async () => {
    await add(entity('sam'), { 'contents@en-GB': 'Text' });
    const spy = vi.spyOn(home, 'read');
    await read();
    const elements = await Promise.all(spy.mock.results.map(({ value }) => value));
    expect(elements.flat().map(({ value }) => value)).toEqual([undefined]);
  });

  it('counts a link only if its target is visible, and leaves out reverse links', async () => {
    await addHead(entity('frodo'), { stage: 'draft', versions: [] });
    await addLink(entity('sam'), 'friends', entity('frodo'), { properties: { since: 1 } });
    await addHead(entity('rosie'));
    await addLink(entity('rosie'), 'friends', entity('sam'), { properties: { since: 1 } });
    expect(await read()).toEqual([]);
    expect(await read({ version: 'recent' })).toEqual([{ field: 'friends' }]);
  });

  it('follows the version', async () => {
    await add(entity('sam'), { role: 'cook' }, draft);
    expect(await read()).toEqual([]);
    expect(await read({ version: 'recent' })).toEqual([{ field: 'role' }]);
  });

  it('is also there for linked clusters with a selection', async () => {
    await addHead(entity('frodo'));
    await add(entity('frodo'), { 'contents@en-GB': 'Text' });
    await addLink(entity('sam'), 'friends', entity('frodo'), { properties: { since: 1 } });
    const { content: sam } = await clusters.entity.read('lotr/sam', { select: { friends: {} }, available: true });
    expect(sam?.fields.friends?.[0]?.available).toEqual([{ field: 'contents', locales: ['en-GB'] }]);
    const { content: ids } = await clusters.entity.read('lotr/sam', { select: { friends: true }, available: true });
    expect(ids?.fields.friends?.[0]).not.toHaveProperty('available');
  });
});

describe('createClusters', () => {
  const holding = (...holds: FieldKind[]): HomeModule => ({ ...memoryModule(), holds });
  const TextCluster = defineCluster({
    name: 'text',
    id: UniverseId,
    storeBy: ['slug'],
    fields: { label: property(z.string()), body: content(z.string()), image: asset({ types: ['image/png'] }) },
  });

  it('works without a graph, and asks each store only for its fields', async () => {
    const disk = holding('property', 'asset');
    const mongo = holding('property', 'content');
    const texts = createClusters({ definitions: [TextCluster], locales: AppLocale, modules: [disk, mongo] });
    await texts.setup();
    const ref = { cluster: 'text', key: ['a'] };
    // The store for contents is the home, although the disk comes first.
    await mongo.commitHeads([{ type: 'add', head: { ...ref, id: { slug: 'a' }, stage: 'public', versions: [v1] } }]);
    const image: AssetSource = { type: 'image/png', open: () => new Blob(['abc']).stream() };
    const state = { stage: 'public', published: 100 } as const;
    const fill = (module: ClusterModule, field: string, value: unknown) =>
      module.commit([{ type: 'add', element: { ...state, slot: { ...ref, field }, value } }]);
    await Promise.all([fill(mongo, 'label', 'A'), fill(mongo, 'body', 'Text'), fill(disk, 'image', image)]);

    const onDisk = vi.spyOn(disk, 'read');
    expect((await texts.text.read('a', { select: { label: true, body: true } })).content?.fields).toEqual({
      label: 'A',
      body: 'Text',
    });
    expect(onDisk).not.toHaveBeenCalled();
    expect((await texts.text.read('a', { select: { image: true } })).content?.fields.image).toMatchObject({
      type: 'image/png',
      size: 3,
    });
    expect((await texts.text.changes('a')).content).toEqual([]);
  });

  it('rejects definitions that do not fit together', () => {
    const define = (all: Parameters<typeof createClusters>[0]['definitions'], modules: ClusterModule[] = [home]) =>
      createClusters({ definitions: all, locales: AppLocale, modules });
    const one = (name: string, fields: Parameters<typeof defineCluster>[0]['fields']) =>
      defineCluster({ name, id: UniverseId, storeBy: ['slug'], fields });
    const label = property(z.string());

    expect(() => define([UniverseCluster])).toThrow('leads to "entity", which isn\'t defined');
    expect(() => define([TextCluster, TextCluster])).toThrow('the same name');
    expect(() => define([one('setup', { label })])).toThrow('can\'t be named "setup"');
    expect(() => define([TextCluster], [holding('property', 'content')])).toThrow(
      'No module can hold the asset "image"',
    );
    expect(() => define([one('a', { b: link('B', { to: ['a'] }) })], [holding('property')])).toThrow('the link "b"');
    expect(() => define([TextCluster], [])).toThrow('can be the home');
    const reverse = link('B', { to: ['a'], reverse: true });
    expect(() => define([one('a', { reverse })])).toThrow('needs exactly one link of this type in "a"');
    const forward = link('B', { to: ['a'] });
    expect(() => define([one('a', { reverse, forward })])).not.toThrow();
    expect(() => define([one('a', { reverse, forward, other: forward })])).toThrow('not 2');
  });
});
