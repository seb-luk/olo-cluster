import { defineId } from 'olo-id';
import { defineRichText } from 'olo-rich-text';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { asset, content, defineCluster, getFields, getStorageKey, group, link, property } from './index.js';

class TestId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}

const text = content(z.object({ title: z.string(), embedded: z.array(z.string()) }), {
  localized: true,
  references: { embedded: ({ embedded }) => embedded },
});

const TestCluster = defineCluster({
  name: 'test',
  id: TestId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.enum(['person', 'place']), { indexed: true }),
    color: property(z.string(), { versioned: false }),
    metaData: group({ text, authors: link('AUTHOR', { to: ['test'], many: true }) }),
    embedded: link('ASSET', { to: ['test'], many: true }),
    image: asset({ types: ['image/png'] }),
  },
});

const define = (fields: Parameters<typeof defineCluster>[0]['fields'], name = 'test') =>
  defineCluster({ name, id: TestId, storeBy: ['universe', 'name'], fields });

describe('fields', () => {
  it('fills in the options', () => {
    const schema = z.string();
    expect(property(schema)).toEqual({ kind: 'property', schema, indexed: false, versioned: true });
    expect(content(schema)).toEqual({ kind: 'content', schema, localized: false, references: {} });
    expect(asset({ types: ['image/png'] })).toEqual({ kind: 'asset', types: ['image/png'], localized: false });
    expect(link('IN', { to: ['universe'] })).toEqual({
      kind: 'link',
      type: 'IN',
      to: ['universe'],
      many: false,
      reverse: false,
      versioned: true,
    });
  });

  it('keeps the options that are given', () => {
    const publish = z.string().min(1);
    const properties = z.object({ since: z.number() });
    expect(property(z.string(), { publish, versioned: false })).toMatchObject({ publish, versioned: false });
    expect(link('IN', { to: ['a'], dependent: 'source', properties })).toMatchObject({
      dependent: 'source',
      properties,
    });
  });

  it('allows a list without order, but not a single link or a reverse one', () => {
    expect(link('TAG', { to: ['a'], many: true, sorted: false })).toMatchObject({ sorted: false });
    expect(link('TAG', { to: ['a'], many: true })).not.toHaveProperty('sorted');
    expect(() => link('TAG', { to: ['a'], sorted: false })).toThrow('only one target');
    expect(() => link('TAG', { to: ['a'], many: true, reverse: true, sorted: false })).toThrow('reverse');
  });

  it('keeps exact types, also inside a definition', () => {
    const { fields } = TestCluster;
    expectTypeOf(fields.role.indexed).toEqualTypeOf<true>();
    expectTypeOf(fields.color.indexed).toEqualTypeOf<false>();
    expectTypeOf(fields.embedded.many).toEqualTypeOf<true>();
    expectTypeOf(fields.metaData.fields.authors.to).toEqualTypeOf<readonly 'test'[]>();
    const { one } = defineCluster({
      name: 'a',
      id: TestId,
      storeBy: ['universe', 'name'],
      fields: { one: link('IN', { to: ['a', 'b'] }) },
    }).fields;
    expectTypeOf(one.many).toEqualTypeOf<false>();
    expectTypeOf(one.to).toEqualTypeOf<readonly ('a' | 'b')[]>();
    expectTypeOf(one.properties).toEqualTypeOf<undefined>();
  });

  it('accepts only properties that can be stored', () => {
    property(z.array(z.number()));
    property(z.array(z.string()).readonly());
    // @ts-expect-error An object is a content.
    property(z.object({ a: z.string() }));
    // @ts-expect-error Dates are stored as ISO text.
    property(z.date());
    // @ts-expect-error A typo in an option.
    property(z.string(), { indexd: true });
    // @ts-expect-error The properties of a link are properties, too.
    link('IN', { to: ['a'], properties: z.object({ since: z.date() }) });
  });

  it('accepts only contents that are JSON', () => {
    content(z.json());
    content(z.object({ list: z.array(z.object({ a: z.string().optional() })).readonly() }));
    content(defineRichText({ id: TestId }).schema);
    // @ts-expect-error A Date isn't JSON.
    content(z.object({ at: z.date() }));
    // @ts-expect-error A Map isn't JSON.
    content(z.map(z.string(), z.string()));
    // @ts-expect-error The value could be anything.
    content(z.unknown());
  });
});

describe('getFields', () => {
  it('lists fields with their path, also in groups', () => {
    expect(getFields(TestCluster).map(({ path, field }) => [path, field.kind])).toEqual([
      ['role', 'property'],
      ['color', 'property'],
      ['metaData.text', 'content'],
      ['metaData.authors', 'link'],
      ['embedded', 'link'],
      ['image', 'asset'],
    ]);
  });
});

describe('getStorageKey', () => {
  it('gives the values of the chosen key, for every form of an id', () => {
    const full = { id: 5, universe: 'lotr', name: 'sam' };
    for (const id of [full, new TestId(full), 'lotr/sam', { universe: 'lotr', name: 'sam' }]) {
      expect(getStorageKey(TestCluster, id)).toEqual(['lotr', 'sam']);
    }
  });

  it('gives texts, so that 1 and "1" are stored in the same place', () => {
    expect(getStorageKey(TestCluster, { universe: 1, name: 'sam' })).toEqual(['1', 'sam']);
  });

  it("gives nothing if the id doesn't have the key", () => {
    expect(getStorageKey(TestCluster, { id: 5 })).toBeUndefined();
    expect(getStorageKey(TestCluster, { id: 5, universe: 'lotr', name: '' })).toBeUndefined();
    expect(getStorageKey(TestCluster, undefined)).toBeUndefined();
  });
});

describe('defineCluster', () => {
  it('stores only under a key of the id', () => {
    const fields = { a: property(z.string()) };
    expect(defineCluster({ name: 'a', id: TestId, storeBy: ['id'], fields }).storeBy).toEqual(['id']);
    // @ts-expect-error Not a field of the id.
    expect(() => defineCluster({ name: 'a', id: TestId, storeBy: ['slug'], fields })).toThrow('"storeBy" isn\'t a key');
    // @ts-expect-error Only a part of a key.
    expect(() => defineCluster({ name: 'a', id: TestId, storeBy: ['name'], fields })).toThrow('"storeBy" isn\'t a key');
    // @ts-expect-error No field.
    expect(() => defineCluster({ name: 'a', id: TestId, storeBy: [], fields })).toThrow('"storeBy" isn\'t a key');
    // @ts-expect-error It has to be chosen.
    expect(() => defineCluster({ name: 'a', id: TestId, fields })).toThrow(TypeError);
  });

  it("can't be changed", () => {
    expect(Object.isFrozen(TestCluster)).toBe(true);
    expect(Object.isFrozen(TestCluster.storeBy)).toBe(true);
    expect(Object.isFrozen(TestCluster.fields)).toBe(true);
    expect(Object.isFrozen(TestCluster.fields.metaData.fields)).toBe(true);
    expect(Object.isFrozen(TestCluster.fields.embedded.to)).toBe(true);
    expect(Object.isFrozen(TestCluster.fields.image.types)).toBe(true);
  });

  it("doesn't change with the object it was made from", () => {
    const fields: Partial<Record<'a' | 'b', ReturnType<typeof property>>> = { a: property(z.string()) };
    const definition = define(fields as Record<string, ReturnType<typeof property>>);
    fields.b = property(z.string());
    expect(Object.keys(definition.fields)).toEqual(['a']);
  });

  it.each(['', 'Test', '1st', 'my-test', 'my.test', 'a/b', 'größe', '__proto__'])('rejects the name "%s"', (name) => {
    const field = property(z.string());
    expect(() => define({ a: field }, name)).toThrow(TypeError);
    expect(() => define(Object.fromEntries([[name, field]]))).toThrow(TypeError);
    expect(() => define({ a: group(Object.fromEntries([[name, field]])) })).toThrow(TypeError);
  });

  it('needs fields', () => {
    expect(() => define({})).toThrow('it has no fields');
    expect(() => define({ a: group({}) })).toThrow('the group "a" has no fields');
  });

  it('rejects names of methods that every object has', () => {
    const label = property(z.string());
    expect(() => define({ valueOf: label })).toThrow('"valueOf" is the name of a method');
    expect(() => define({ a: group({ constructor: label }) })).toThrow('"constructor" is the name of a method');
  });

  it('rejects links that no query can use', () => {
    expect(() => define({ a: link('IN]-() DELETE', { to: ['test'] }) })).toThrow('the type "IN]-() DELETE"');
    expect(() => define({ a: link('IN', { to: [] }) })).toThrow('has no targets');
  });

  it('rejects an asset without media types', () => {
    expect(() => define({ a: asset({ types: [] }) })).toThrow('allows no media type');
  });

  it('rejects references to a field that is no link', () => {
    expect(() => define({ text })).toThrow('has references for "embedded", which isn\'t a link that starts here');
    const reverse = link('ASSET', { to: ['test'], many: true, reverse: true });
    expect(() => define({ text, embedded: reverse })).toThrow('that starts here');
    expect(() => define({ text, embedded: property(z.string()) })).toThrow("isn't a link");
    const inGroup = content(z.string(), { references: { 'more.ids': () => [] } });
    expect(() => define({ inGroup, more: group({ ids: link('ID', { to: ['test'] }) }) })).not.toThrow();
  });
});
