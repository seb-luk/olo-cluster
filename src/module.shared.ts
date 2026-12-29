import { defineId } from 'olo-id';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCluster } from './define-cluster.js';
import type { ClusterRef, Element, NewElement, Slot } from './element.js';
import { content, link, property } from './fields.js';
import type { ClusterModule, Head, HomeModule, NewHead } from './module.js';

class TestId extends defineId({ keys: [['id'], ['slug'], ['universe', 'name']] }) {}

const storeBy = ['universe', 'name'] as const;
const contents = { text: content(z.string(), { localized: true }), more: content(z.string()) };
const properties = { text: property(z.string()), more: property(z.string()) };
const define = (values: typeof contents | typeof properties) => {
  const fields = {
    friend: link('FRIEND', { to: ['entity', 'other'], many: true }),
    color: property(z.string()),
    ...values,
  };
  return [
    defineCluster({ name: 'entity', id: TestId, storeBy, fields }),
    defineCluster({ name: 'other', id: TestId, storeBy, fields }),
  ];
};
const definitions = define(contents);

/** All clusters in the specs, for modules that store elements only in clusters that exist. */
export const testHeads: readonly NewHead[] = [
  ['entity', 'lotr', 'sam'],
  ['entity', 'lotr', 'frodo'],
  ['entity', 'a/b', 'c'],
  ['other', 'lotr', 'sam'],
  ['other', 'lotr', 'frodo'],
].map(([cluster, universe, name]) => ({
  cluster: cluster as string,
  key: [universe as string, name as string],
  id: { universe, name },
  stage: 'draft',
  versions: [],
}));

const sam = { cluster: 'entity', key: ['lotr', 'sam'] };

/** What every module has to do. `kind` is a kind of field that it can hold. */
export function describeModule(
  name: string,
  create: () => Promise<ClusterModule>,
  { kind = 'content' }: { readonly kind?: 'content' | 'property' } = {},
): void {
  const definitions = define(kind === 'content' ? contents : properties);
  const slot: Slot = { ...sam, field: 'text', ...(kind === 'content' && { locale: 'de-DE' }) };
  /** Another slot of the same cluster. */
  const other: Slot = kind === 'content' ? { ...slot, locale: 'en-US' } : { ...slot, field: 'more' };
  const draft: NewElement = { slot, stage: 'draft', base: null, complete: true, value: 'text' };

  describe(name, () => {
    let module: ClusterModule;
    const latest = () => module.read([{ from: sam, state: 'latest' }]);
    const add = async (element: Partial<NewElement> = {}): Promise<Element> => {
      const before = new Set((await module.read([{ from: element.slot ?? slot, state: 'all' }])).map(({ id }) => id));
      expect(await module.commit([{ type: 'add', element: { ...draft, ...element } as NewElement }])).toEqual([]);
      const added = await module.read([{ from: element.slot ?? slot, state: 'all' }]);
      return added.find(({ id }) => !before.has(id)) as Element;
    };

    beforeEach(async () => {
      module = await create();
      await module.setup(definitions);
    });

    it('returns an element as it was added', async () => {
      await add();
      expect(await latest()).toEqual([{ ...draft, id: expect.any(String), revision: expect.any(Number) }]);
    });

    it('can be set up twice without losing data', async () => {
      await add();
      await module.setup(definitions);
      expect(await latest()).toHaveLength(1);
    });

    it('reads only the clusters and fields asked for', async () => {
      await add();
      await add({ slot: { ...slot, field: 'more', locale: undefined } });
      await add({ slot: { ...slot, key: ['lotr', 'frodo'] } });
      await add({ slot: { ...slot, cluster: 'other' } });
      expect(await latest()).toHaveLength(2);
      expect(await module.read([{ from: sam, fields: ['text'], state: 'latest' }])).toHaveLength(1);
      expect(await module.read([{ from: sam, fields: [], state: 'latest' }])).toEqual([]);
      expect(await module.read([])).toEqual([]);
    });

    it('reads several clusters at their own times, and each element once', async () => {
      const frodo = { cluster: 'entity', key: ['lotr', 'frodo'] };
      const ended = { stage: 'removed', base: undefined, complete: undefined, published: 100, removed: 200 } as const;
      await add(ended);
      await add({ ...ended, slot: { ...slot, ...frodo } });
      const queries = [
        { from: sam, state: { at: 150 } },
        { from: frodo, state: { at: 250 } },
      ] as const;
      expect((await module.read(queries)).map((element) => element.slot.key)).toEqual([sam.key]);
      expect(await module.read([queries[0], { from: sam, state: 'all' }])).toHaveLength(1);
    });

    it.runIf(kind === 'content')('leaves out values in locales that are not needed', async () => {
      await add();
      await add({ slot: { ...slot, locale: 'en-US' } });
      await add({ slot: { ...slot, field: 'more', locale: undefined } });
      const elements = await module.read([{ from: sam, state: 'latest', locales: ['de-DE'] }]);
      const values = Object.fromEntries(elements.map((one) => [one.slot.locale ?? one.slot.field, one.value]));
      expect(values).toEqual({ 'de-DE': 'text', 'en-US': undefined, more: 'text' });
    });

    it('tells keys apart that look alike when joined', async () => {
      await add({ slot: { ...slot, key: ['a/b', 'c'] } });
      const read = (key: string[]) => module.read([{ from: { cluster: 'entity', key }, state: 'latest' }]);
      expect(await read(['a/b', 'c'])).toHaveLength(1);
      expect(await read(['a', 'b/c'])).toEqual([]);
      expect(await read(['A/B', 'C'])).toEqual([]);
    });

    it('reads by time', async () => {
      await add({ stage: 'removed', base: undefined, complete: undefined, published: 100, removed: 200, value: 'old' });
      await add({ stage: 'public', base: undefined, complete: undefined, published: 200, value: 'new' });
      await add();
      const at = async (time: number) =>
        (await module.read([{ from: sam, state: { at: time } }])).map(({ value }) => value);
      expect(await at(99)).toEqual([]);
      expect(await at(100)).toEqual(['old']);
      expect(await at(199)).toEqual(['old']);
      expect(await at(200)).toEqual(['new']);
      expect(await latest()).toHaveLength(2);
      expect(await module.read([{ from: sam, state: 'all' }])).toHaveLength(3);
    });

    it('changes only what is set, and removes what is undefined', async () => {
      const element = await add();
      const set = { stage: 'public', published: 100, base: undefined, complete: undefined } as const;
      expect(await module.commit([{ type: 'update', element, set }])).toEqual([]);
      const [changed] = await latest();
      expect(changed).toEqual({
        slot,
        stage: 'public',
        published: 100,
        value: 'text',
        id: changed?.id,
        revision: changed?.revision,
      });
    });

    it('refuses a change to an element that has changed since', async () => {
      const element = await add();
      await module.commit([{ type: 'update', element, set: { value: 'first' } }]);
      const late = { type: 'update', element, set: { value: 'second' } } as const;
      const removal = { type: 'delete', element } as const;
      expect(await module.commit([late, removal])).toEqual([late, removal]);
      expect((await latest()).map(({ value }) => value)).toEqual(['first']);
    });

    it('deletes an element once', async () => {
      const element = await add();
      expect(await module.commit([{ type: 'delete', element }])).toEqual([]);
      expect(await latest()).toEqual([]);
      expect(await module.commit([{ type: 'delete', element }])).toHaveLength(1);
    });

    it('never has two drafts in a slot, even if they are saved together', async () => {
      const results = await Promise.all(
        ['a', 'b', 'c'].map((value) => module.commit([{ type: 'add', element: { ...draft, value } }])),
      );
      expect(results.flat()).toHaveLength(2);
      expect(await latest()).toHaveLength(1);
      expect(await module.commit([{ type: 'add', element: { ...draft, slot: other } }])).toEqual([]);
    });

    it('never has two public values in a slot, even if they are set together', async () => {
      const element: NewElement = { slot, stage: 'public', value: 'red' };
      const results = await Promise.all([1, 2].map(() => module.commit([{ type: 'add', element }])));
      expect(results.flat()).toHaveLength(1);
      expect(await latest()).toHaveLength(1);
    });

    it('applies the other changes if one is refused', async () => {
      await add();
      const second = { type: 'add', element: draft } as const;
      const accepted = { type: 'add', element: { ...draft, slot: other } } as const;
      expect(await module.commit([second, accepted])).toEqual([second]);
      expect(await latest()).toHaveLength(2);
    });
  });
}

/** What a module has to do in addition to be the home. */
export function describeHome(name: string, create: () => Promise<HomeModule>): void {
  describe(`${name} as the home`, () => {
    let module: HomeModule;
    const id = { id: 5, universe: 'lotr', name: 'sam' };
    const head: NewHead = { ...sam, id, stage: 'draft', versions: [] };
    const find = (...ids: unknown[]) => module.heads({ cluster: 'entity', ids });

    beforeEach(async () => {
      module = await create();
      await module.setup(definitions);
      expect(await module.commitHeads([{ type: 'add', head }])).toEqual([]);
    });

    it('finds a head by any key of its id', async () => {
      const [stored] = await find({ id: 5 });
      expect(stored).toEqual({ ...head, revision: expect.any(Number) });
      expect(await find({ universe: 'lotr', name: 'sam' })).toEqual([stored]);
      expect(await find({ id: 5 }, { universe: 'lotr', name: 'sam' })).toEqual([stored]);
      expect(await find({ id: 6 })).toEqual([]);
      expect(await module.heads({ cluster: 'other', ids: [id] })).toEqual([]);
    });

    it('finds a head by the place where it is stored', async () => {
      expect(await module.heads({ refs: [sam, { ...sam, key: ['lotr', 'frodo'] }] })).toEqual(await find(id));
      expect(await module.heads({ refs: [{ ...sam, cluster: 'other' }] })).toEqual([]);
    });

    it('refuses an id that is taken', async () => {
      const sameKey = { type: 'add', head: { ...head, id: { ...id, id: 6 } } } as const;
      const sameId = { type: 'add', head: { ...head, key: ['lotr', 'frodo'], id: { ...id, name: 'frodo' } } } as const;
      expect(await module.commitHeads([sameKey, sameId])).toEqual([sameKey, sameId]);
      expect(await module.commitHeads([{ type: 'add', head: { ...head, cluster: 'other' } }])).toEqual([]);
    });

    it('refuses an id if any of its keys is taken', async () => {
      const frodo = { ...head, key: ['lotr', 'frodo'], id: { id: 6, slug: '7', universe: 'lotr', name: 'frodo' } };
      expect(await module.commitHeads([{ type: 'add', head: frodo }])).toEqual([]);
      // Another `id` and place, but the same `slug`. A number and its text are the same.
      const merry = { ...head, key: ['lotr', 'merry'], id: { id: 8, slug: 7, universe: 'lotr', name: 'merry' } };
      expect(await module.commitHeads([{ type: 'add', head: merry }])).toHaveLength(1);
      expect(await find({ slug: 7 })).toMatchObject([{ id: frodo.id }]);
      // Only the whole key counts, not a part of it.
      const other = { ...head, key: ['got', 'sam'], id: { universe: 'got', name: 'sam' } };
      expect(await module.commitHeads([{ type: 'add', head: other }])).toEqual([]);
    });

    it('gives an id only once, even if it is taken together', async () => {
      const heads = ['merry', 'pippin', 'rosie'].map((name, index) => ({
        ...head,
        key: ['lotr', name],
        id: { id: 10 + index, slug: 'same', universe: 'lotr', name },
      }));
      const results = await Promise.all(heads.map((one) => module.commitHeads([{ type: 'add', head: one }])));
      expect(results.flat()).toHaveLength(2);
      expect(await find({ slug: 'same' })).toHaveLength(1);
    });

    it('lets only one of two changes through', async () => {
      const [stored] = await find(id);
      if (!stored) {
        throw new Error('The head is missing.');
      }
      const publishing = { version: [0, 1], published: 100 } as const;
      const change = { type: 'update', head: stored, set: { publishing } } as const;
      const results = await Promise.all([module.commitHeads([change]), module.commitHeads([change])]);
      expect(results.flat()).toHaveLength(1);
      expect((await find(id))[0]).toMatchObject({ publishing, stage: 'draft' });
    });

    it('lists unfinished heads', async () => {
      const unfinished = () => module.heads({ unfinished: true });
      const update = async (set: object) => {
        const [stored] = await find(id);
        expect(await module.commitHeads(stored ? [{ type: 'update', head: stored, set }] : [])).toEqual([]);
      };
      expect(await unfinished()).toEqual([]);
      const version = { version: [0, 1], published: 100 };
      await update({ publishing: version });
      expect(await unfinished()).toHaveLength(1);
      await update({ publishing: undefined, stage: 'public', versions: [version] });
      expect(await unfinished()).toEqual([]);
      expect((await find(id))[0]).toEqual({
        ...head,
        stage: 'public',
        versions: [version],
        revision: expect.any(Number),
      });
      await update({ stage: 'deprecated', publishing: { version: [0, 2], published: 200, by: 'person:sam' } });
      expect(await unfinished()).toHaveLength(1);
      await update({ publishing: undefined, stage: 'removed' });
      expect(await unfinished()).toEqual([]);
      await update({ purging: true });
      expect(await unfinished()).toHaveLength(1);
    });

    it('keeps who published a version, also while it is being published', async () => {
      const update = async (set: object) => {
        const [stored] = await find(id);
        expect(await module.commitHeads(stored ? [{ type: 'update', head: stored, set }] : [])).toEqual([]);
        return (await find(id))[0];
      };
      const first = { version: [0, 1], published: 100 };
      const second = { version: [0, 2], published: 200, by: 'person:sam' };
      const third = { version: [0, 3], published: 300 };
      expect((await update({ versions: [first], publishing: second }))?.publishing).toEqual(second);
      expect((await update({ versions: [first, second], publishing: third }))?.publishing).toEqual(third);
      expect((await update({ versions: [first, second, third], publishing: undefined }))?.versions).toEqual([
        first,
        second,
        third,
      ]);
    });

    it('tells whether there are any heads', async () => {
      expect(await module.heads({ any: true })).toHaveLength(1);
      await module.commitHeads([{ type: 'add', head: { ...head, cluster: 'other' } }]);
      expect(await module.heads({ any: true })).toHaveLength(1);
      const empty = await create();
      await empty.setup(definitions);
      expect(await empty.heads({ any: true })).toEqual([]);
    });

    it('lists all heads if there are no conditions, also those of removed clusters', async () => {
      const [stored] = await find(id);
      expect(
        await module.commitHeads(stored ? [{ type: 'update', head: stored, set: { stage: 'removed' } }] : []),
      ).toEqual([]);
      const list = { find: { cluster: 'entity', where: [], view: 'recent', limit: 5 } } as const;
      expect(await module.heads(list)).toMatchObject([{ id, stage: 'removed' }]);
    });

    it('frees the id of a deleted head', async () => {
      const [stored] = await find(id);
      expect(await module.commitHeads(stored ? [{ type: 'delete', head: stored }] : [])).toEqual([]);
      expect(await find(id)).toEqual([]);
      expect(await module.commitHeads([{ type: 'add', head }])).toEqual([]);
    });
  });
}

/** What a module has to do if it holds links. */
export function describeLinks(name: string, create: () => Promise<ClusterModule>): void {
  describe(`${name} with links`, () => {
    it('finds links from both sides', async () => {
      const module = await create();
      await module.setup(definitions);
      const frodo = { cluster: 'entity', key: ['lotr', 'frodo'] };
      const toFrodo: NewElement = {
        slot: { ...sam, field: 'friend', target: frodo },
        stage: 'draft',
        value: { order: 1 },
      };
      const toOther: NewElement = { ...toFrodo, slot: { ...toFrodo.slot, target: { ...frodo, cluster: 'other' } } };
      expect(await module.commit([toFrodo, toOther].map((element) => ({ type: 'add', element })))).toEqual([]);

      expect(await module.read([{ from: sam, fields: ['friend'], state: 'latest' }])).toHaveLength(2);
      const incoming = { to: frodo, cluster: 'entity', field: 'friend', state: 'latest' } as const;
      expect(await module.read([incoming])).toMatchObject([toFrodo]);
      expect(await module.read([{ ...incoming, field: 'enemy' }])).toEqual([]);
      expect(await module.read([{ ...incoming, cluster: 'other' }])).toEqual([]);
      expect(await module.read([{ ...incoming, to: sam }])).toEqual([]);
    });
  });
}

/** What a module has to do if it can store elements at another place. A graph does it together with the head. */
export function describeMove(name: string, create: () => Promise<ClusterModule>): void {
  describe(`${name} with another place`, () => {
    it('moves all elements of one cluster, and can do it again', async () => {
      const module = await create();
      await module.setup(definitions);
      const pippin = { cluster: 'entity', key: ['shire', 'a/b'] };
      const slot = { ...sam, field: 'text', locale: 'de-DE' };
      const all: NewElement[] = [
        { slot, stage: 'draft', base: null, value: 'draft' },
        { slot, stage: 'public', published: 200, value: 'new' },
        { slot, stage: 'removed', published: 100, removed: 200, value: 'old' },
        { slot: { ...slot, key: ['lotr', 'frodo'] }, stage: 'draft', value: 'other' },
      ];
      expect(await module.commit(all.map((element) => ({ type: 'add', element })))).toEqual([]);
      const read = async (from: ClusterRef) => {
        const found = await module.read([{ from, state: 'all' }]);
        return found.sort((a, b) => String(a.value).localeCompare(String(b.value)));
      };
      const before = await read(sam);
      await module.move?.(sam, pippin);
      await module.move?.(sam, pippin);
      expect(await read(sam)).toEqual([]);
      const moved = before.map((one) => ({ ...one, slot: { ...slot, ...pippin }, revision: expect.any(Number) }));
      const after = await read(pippin);
      expect(after).toEqual(moved);
      expect(after.map(({ revision }) => revision)).not.toEqual(before.map(({ revision }) => revision));
      expect(await read({ ...sam, key: ['lotr', 'frodo'] })).toHaveLength(1);
    });
  });
}

/** What a home has to do so that a cluster can get another id. */
export function describeMoveHead(name: string, create: () => Promise<HomeModule>): void {
  describe(`${name} as the home of a cluster with another id`, () => {
    const frodo = { cluster: 'entity', key: ['lotr', 'frodo'] };
    const to = { key: ['shire', 'sam'], id: { id: 5, universe: 'shire', name: 'sam' } };
    const place = { ...sam, key: to.key };
    const version = { version: [0, 1], published: 100, by: 'person:sam' } as const;
    let module: HomeModule;

    const find = async (ref: ClusterRef) => (await module.heads({ refs: [ref] }))[0];
    const move = async (target: Pick<NewHead, 'key' | 'id'>) => {
      await module.move?.(sam, { ...sam, key: target.key });
      return module.moveHead?.((await find(sam)) as Head, target);
    };

    beforeEach(async () => {
      module = await create();
      await module.setup(definitions);
      const heads: NewHead[] = [
        { ...sam, id: { id: 5, universe: 'lotr', name: 'sam' }, stage: 'public', versions: [version] },
        { ...frodo, id: { id: 6, universe: 'lotr', name: 'frodo' }, stage: 'draft', versions: [] },
      ];
      expect(await module.commitHeads(heads.map((head) => ({ type: 'add', head })))).toEqual([]);
      const elements: NewElement[] = [
        { slot: { ...sam, field: 'friend', target: frodo }, stage: 'draft', value: {} },
        { slot: { ...frodo, field: 'friend', target: sam }, stage: 'draft', value: {} },
        { slot: { ...sam, field: 'color' }, stage: 'draft', value: 'red' },
      ];
      expect(await module.commit(elements.map((element) => ({ type: 'add', element })))).toEqual([]);
    });

    it('keeps the state and everything of the cluster', async () => {
      const before = (await find(sam)) as Head;
      expect(await move(to)).toBe(true);
      expect(await find(sam)).toBeUndefined();
      const after = (await find(place)) as Head;
      expect(after).toEqual({ ...before, ...to, revision: expect.any(Number) });
      expect(after.revision).not.toBe(before.revision);
      const byId = (id: object) => module.heads({ cluster: 'entity', ids: [id] });
      expect(await byId({ universe: 'shire', name: 'sam' })).toEqual([after]);
      expect(await byId({ id: 5 })).toEqual([after]);
      expect(await byId({ universe: 'lotr', name: 'sam' })).toEqual([]);
      const own = await module.read([{ from: place, state: 'all' }]);
      expect(own.map(({ slot }) => slot.field).sort()).toEqual(['color', 'friend']);
      expect(await module.read([{ from: sam, state: 'all' }])).toEqual([]);
      // The cluster can be changed as before.
      expect(await module.commitHeads([{ type: 'update', head: after, set: { stage: 'deprecated' } }])).toEqual([]);
    });

    it('keeps the links that lead to it, but as changed', async () => {
      const incoming = (to: ClusterRef) => module.read([{ to, cluster: 'entity', field: 'friend', state: 'all' }]);
      const [before] = await incoming(sam);
      expect(await move(to)).toBe(true);
      const [after] = await incoming(place);
      expect(after?.slot).toEqual({ ...frodo, field: 'friend', target: place });
      expect(after?.revision).not.toBe(before?.revision);
      expect(await incoming(sam)).toEqual([]);
    });

    it('refuses an id that is taken, and a head that has changed', async () => {
      const head = (await find(sam)) as Head;
      expect(await module.moveHead?.(head, { ...to, key: frodo.key })).toBe(false);
      expect(await module.moveHead?.(head, { ...to, id: { ...to.id, id: 6 } })).toBe(false);
      expect(await module.moveHead?.({ ...head, revision: head.revision + 1 }, to)).toBe(false);
      expect(await find(sam)).toEqual(head);
    });
  });
}
