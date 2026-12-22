import { defineId } from 'olo-id';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type ClusterFieldMap, type ClusterIdClass, defineCluster } from '../define-cluster.js';
import { link, property } from '../fields.js';
import { fromKey, toKey } from '../storage-key.js';
import { cypherModule } from './index.js';

class TestId extends defineId({ keys: [['slug'], ['number']] }) {}
class HiddenId extends defineId({ keys: [['slug'], ['_key']] }) {}

describe('names in a graph', () => {
  const setup = (name: string, fields: ClusterFieldMap, id: ClusterIdClass = TestId) => {
    const run = vi.fn(async () => []);
    const module = cypherModule({ run, transaction: async (work) => work(run) });
    return { run, done: module.setup([defineCluster({ name, id, storeBy: ['slug'] as never, fields })]) };
  };
  const label = property(z.string());

  it.each([
    ['a label of the module', 'draft', { label }, /the label "Draft"/],
    ['the type of its relationships', 'entity', { old: link('RECORD', { to: ['entity'] }) }, /the type "RECORD"/],
    ['the same name for the id and a field', 'entity', { slug: label }, /both named "slug"/],
    ['the same name for another key and a field', 'entity', { number: label }, /both named "number"/],
    ['an id with a name of the module', 'entity', { label }, /the field "_key"/, HiddenId],
  ])('refuses %s before it changes the database', async (_, name, fields, message, id?: ClusterIdClass) => {
    const { run, done } = setup(name, fields, id);
    await expect(done).rejects.toThrow(message);
    expect(run).not.toHaveBeenCalled();
  });

  it('gives every place a key of its own', () => {
    const refs = [
      ['a/b', 'c'],
      ['a', 'b/c'],
      ['a%2Fb', 'c'],
      ['a', 'b', 'c'],
    ].map((key) => ({ cluster: 'entity', key }));
    expect(new Set(refs.map(toKey)).size).toBe(refs.length);
    expect(refs.map((ref) => fromKey(toKey(ref)))).toEqual(refs);
  });
});
