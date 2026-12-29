import { defineId } from 'olo-id';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { type AssetData, asset, defineCluster, type HeadChange, property } from '../index.js';
import { describeHome, describeLinks, describeModule, describeMove, describeMoveHead } from '../module.shared.js';
import { memoryModule } from './index.js';

class TestId extends defineId({ keys: [['slug']] }) {}

describeModule('memoryModule', async () => memoryModule());
describeLinks('memoryModule', async () => memoryModule());
describeHome('memoryModule', async () => memoryModule());
describeMove('memoryModule', async () => memoryModule());
describeMoveHead('memoryModule', async () => memoryModule());

it('changes all heads or none', async () => {
  const module = memoryModule();
  const cluster = defineCluster({ name: 'a', id: TestId, storeBy: ['slug'], fields: { label: property(z.string()) } });
  await module.setup([cluster]);
  const add = (slug: string): HeadChange => ({
    type: 'add',
    head: { cluster: 'a', key: [slug], id: { slug }, stage: 'draft', versions: [] },
  });
  expect(await module.commitHeads([add('one')])).toEqual([]);
  expect(await module.commitHeads([add('two'), add('one')])).toEqual([add('one')]);
  expect(await module.heads({ refs: [{ cluster: 'a', key: ['two'] }] })).toEqual([]);
});

it('keeps files', async () => {
  const module = memoryModule();
  const fields = { image: asset({ types: ['image/png'] }) };
  await module.setup([defineCluster({ name: 'a', id: TestId, storeBy: ['slug'], fields })]);
  const from = { cluster: 'a', key: ['one'] };
  const value = { type: 'image/png', open: () => new Blob(['abc']).stream() };
  await module.commit([{ type: 'add', element: { slot: { ...from, field: 'image' }, stage: 'draft', value } }]);
  const [element] = await module.read([{ from, state: 'latest' }]);
  const image = element?.value as AssetData;
  expect(image).toMatchObject({ type: 'image/png', size: 3 });
  // It can be opened more than once.
  expect(await new Response(await image.open()).text()).toBe('abc');
  expect(await new Response(await image.open()).text()).toBe('abc');
});
