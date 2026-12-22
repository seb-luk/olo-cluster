import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createClusters, defineCluster, link, property } from './index.js';
import { memoryModule } from './memory/index.js';

class OloId extends defineId({ keys: [['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    grade: property(z.string()),
    actuality: property(z.string()),
    format: property(z.string()),
    color: property(z.string(), { versioned: false }),
    friends: link('FRIEND', { to: ['entity'], many: true }),
    groups: link('GROUP', { to: ['entity'], many: true, versioned: false }),
  },
});

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

it('keeps every published value of a property, and only the last one without versions', async () => {
  const home = memoryModule();
  const clusters = createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [home] });
  await clusters.setup();
  const sam = 'lotr/sam';
  const select = { grade: true, actuality: true, format: true, color: true } as const;
  type Version = 'current' | 'recent' | readonly [number, number] | { at: string };
  const show = async (version: Version) => (await clusters.entity.read(sam, { select, version })).content?.fields;

  await clusters.entity.create(sam, { grade: 'draft', actuality: 'object', format: 'person', color: 'red' });
  await clusters.entity.publish(sam);
  vi.setSystemTime(Date.parse('2026-02-01T00:00:00Z'));
  await clusters.entity.save(sam, { grade: 'good', format: null, color: 'green' });

  // Before the publish, visitors see only the change of the color.
  const first = { grade: 'draft', actuality: 'object', format: 'person' };
  const second = { grade: 'good', actuality: 'object' };
  expect(await show('current')).toEqual({ ...first, color: 'green' });
  expect(await show('recent')).toEqual({ ...second, color: 'green' });

  await clusters.entity.publish(sam);
  expect(await show('current')).toEqual({ ...second, color: 'green' });
  expect(await show([0, 1])).toEqual({ ...first, color: 'green' });
  expect(await show({ at: '2026-01-15T00:00:00Z' })).toEqual({ ...first, color: 'green' });

  const elements = await home.read([{ from: { cluster: 'entity', key: ['lotr', 'sam'] }, state: 'all' }]);
  const old = elements.filter(({ stage }) => stage === 'removed');
  const period = { published: Date.parse('2026-01-01T00:00:00Z'), removed: Date.parse('2026-02-01T00:00:00Z') };
  expect(old.map(({ slot, value, published, removed }) => [slot.field, value, { published, removed }]).sort()).toEqual([
    ['format', 'person', period],
    ['grade', 'draft', period],
  ]);
});

it('changes links without versions at once, and keeps no old ones', async () => {
  const home = memoryModule();
  const clusters = createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [home] });
  await clusters.setup();
  const sam = 'lotr/sam';
  await clusters.write((batch) => {
    for (const id of ['lotr/frodo', 'lotr/merry', sam]) {
      batch.entity.publish(batch.entity.create(id, { grade: 'good' }));
    }
  });
  const show = async (version: 'current' | 'recent' | readonly [number, number]) => {
    const { content } = await clusters.entity.read(sam, { select: { friends: true, groups: true }, version });
    const names = (targets: readonly { readonly id: unknown }[] = []) => targets.map(({ id }) => OloId.from(id)?.name);
    return [names(content?.fields.friends), names(content?.fields.groups)];
  };

  await clusters.entity.save(sam, { friends: ['lotr/frodo'], groups: ['lotr/frodo', 'lotr/merry'] });
  expect(await show('current')).toEqual([[], ['frodo', 'merry']]);
  await clusters.entity.save(sam, { groups: { remove: ['lotr/frodo'] } });
  expect(await show('current')).toEqual([[], ['merry']]);
  vi.setSystemTime(Date.parse('2026-02-01T00:00:00Z'));
  expect((await clusters.entity.publish(sam)).content).toBeDefined();
  expect(await show('current')).toEqual([['frodo'], ['merry']]);

  await clusters.entity.save(sam, { groups: ['lotr/merry', 'lotr/frodo'] });
  expect(await show([0, 1])).toEqual([[], ['merry', 'frodo']]);
  await clusters.entity.save(sam, { groups: null });
  expect(await show([0, 1])).toEqual([[], []]);
  const stored = await home.read([
    { from: { cluster: 'entity', key: ['lotr', 'sam'] }, fields: ['groups'], state: 'all' },
  ]);
  expect(stored).toEqual([]);
});

it('refuses a reverse link without versions', () => {
  const back = link('GROUP', { to: ['entity'], many: true, reverse: true, versioned: false });
  expect(() => defineCluster({ name: 'entity', id: OloId, storeBy: ['universe', 'name'], fields: { back } })).toThrow(
    /reverse link "back"/,
  );
});
