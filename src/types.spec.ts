import { defineId, type IdData } from 'olo-id';
import { describe, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import {
  type AssetData,
  asset,
  type ClusterDefinition,
  type ClusterFields,
  type ClusterFilter,
  type ClusterInput,
  type ClusterName,
  type ClusterSelection,
  content,
  defineCluster,
  group,
  link,
  property,
} from './index.js';

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class UniverseId extends defineId({ keys: [['slug']] }) {}

// The definition of an entity, small but with every kind of field. The real one is made by olo-entity.
const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.enum(['person', 'place']), { indexed: true }),
    tags: property(z.array(z.string()), { indexed: true }),
    color: property(z.string(), { versioned: false }),
    metaData: group({
      text: content(z.object({ title: z.string(), size: z.number().default(0) }), { localized: true }),
      authors: link('AUTHOR', { to: ['entity'], many: true }),
    }),
    relations: link('RELATES', {
      to: ['entity'],
      many: true,
      properties: z.object({ order: z.number() }),
    }),
    universe: link('IN', { to: ['universe'] }),
    source: link('SOURCE', { to: ['entity', 'universe'] }),
    image: asset({ types: ['image/png'] }),
  },
});

const UniverseCluster = defineCluster({
  name: 'universe',
  id: UniverseId,
  storeBy: ['slug'],
  fields: {
    label: property(z.string(), { indexed: true }),
    members: link('IN', { to: ['entity'], many: true, reverse: true }),
  },
});

type App = typeof EntityCluster | typeof UniverseCluster;
type EntityId = IdData<typeof OloId>;

/** Infers the selection the way `read` will. */
const read = <Name extends ClusterName<App>, const Selection extends ClusterSelection<App, Name>>(
  _name: Name,
  _selection: Selection,
): ClusterFields<App, Name, Selection> => ({}) as ClusterFields<App, Name, Selection>;

const input = (value: ClusterInput<App, 'entity'>) => value;
const filter = (value: ClusterFilter<App, 'entity'>) => value;

describe('ClusterFields', () => {
  it('has only the selected fields, and all are optional', () => {
    const fields = read('entity', { role: true, image: true });
    expectTypeOf(fields).toEqualTypeOf<{ readonly role?: 'person' | 'place'; readonly image?: AssetData }>();
    // @ts-expect-error It isn't selected.
    fields.color;
  });

  it('reads a whole group or a part of it', () => {
    const whole = read('entity', { metaData: true });
    expectTypeOf(whole.metaData?.text).toEqualTypeOf<{ title: string; size: number } | undefined>();
    expectTypeOf(whole.metaData?.authors?.[0]?.id).toEqualTypeOf<EntityId | undefined>();

    const part = read('entity', { metaData: { text: true } });
    expectTypeOf(part.metaData?.text?.title).toEqualTypeOf<string | undefined>();
    // @ts-expect-error It isn't selected.
    part.metaData?.authors;
  });

  it('reads only ids behind a link, or the selected fields', () => {
    const { universe } = read('entity', { universe: true });
    expectTypeOf(universe?.cluster).toEqualTypeOf<'universe' | undefined>();
    // @ts-expect-error No fields are selected.
    universe?.fields;

    const named = read('entity', { universe: { label: true } });
    expectTypeOf(named.universe?.fields.label).toEqualTypeOf<string | undefined>();
  });

  it('follows definitions that refer to each other', () => {
    const fields = read('entity', {
      relations: { universe: { members: { relations: { role: true } } } },
    });
    const role = fields.relations?.[0]?.fields.universe?.fields.members?.[0]?.fields.relations?.[0]?.fields.role;
    expectTypeOf(role).toEqualTypeOf<'person' | 'place' | undefined>();
  });

  it('has the properties of a link', () => {
    const { relations, universe } = read('entity', { relations: true, universe: true });
    expectTypeOf(relations?.[0]?.properties).toEqualTypeOf<{ order: number } | undefined>();
    // @ts-expect-error This link has none.
    universe?.properties;
  });

  it('tells several kinds of targets apart', () => {
    const { source } = read('entity', { source: true });
    if (source?.cluster === 'universe') {
      expectTypeOf(source.id).toEqualTypeOf<IdData<typeof UniverseId>>();
    }
  });

  it('returns the fields that each kind of target has', () => {
    const { source } = read('entity', { source: { role: true, label: true } });
    if (source?.cluster === 'universe') {
      expectTypeOf(source.fields).toEqualTypeOf<{ readonly label?: string }>();
    }
    if (source?.cluster === 'entity') {
      expectTypeOf(source.fields).toEqualTypeOf<{ readonly role?: 'person' | 'place' }>();
    }
    // @ts-expect-error Neither has it.
    read('entity', { source: { nope: true } });
  });
});

describe('ClusterSelection', () => {
  it('rejects unknown fields, also behind links and in groups', () => {
    // @ts-expect-error
    read('entity', { nope: true });
    // @ts-expect-error
    read('entity', { metaData: { nope: true } });
    // @ts-expect-error
    read('entity', { universe: { nope: true } });
    // @ts-expect-error A property has no parts.
    read('entity', { role: { nope: true } });
    // @ts-expect-error
    read('nope', {});
  });
});

describe('ClusterInput', () => {
  it('takes the input of the schemas, and null to remove a value', () => {
    input({ role: 'person', color: null, metaData: { text: { title: 'Sam' } } });
    // @ts-expect-error
    input({ role: 'thing' });
    // @ts-expect-error
    input({ metaData: { text: {} } });
    // @ts-expect-error
    input({ nope: 1 });
  });

  it('takes any form of an id for a link with one kind of target', () => {
    input({ universe: 'lotr' });
    input({ universe: { slug: 'lotr' } });
    input({ universe: new UniverseId('lotr') });
    input({ universe: { cluster: 'universe', id: 'lotr' } });
    // @ts-expect-error It isn't a target of this link.
    input({ universe: { cluster: 'entity', id: 'lotr/sam' } });
    // @ts-expect-error The link has one target.
    input({ universe: ['lotr'] });
  });

  it('needs the name for a link with several kinds of targets', () => {
    input({ source: { cluster: 'entity', id: { universe: 'lotr', name: 'sam' } } });
    // @ts-expect-error
    input({ source: 'lotr/sam' });
  });

  it('replaces a list of links, or changes single ones', () => {
    input({ metaData: { authors: ['lotr/sam', { id: 5 }] } });
    input({ metaData: { authors: { add: ['lotr/sam'], remove: ['lotr/frodo'] } } });
    input({ relations: [{ cluster: 'entity', id: 'lotr/sam', properties: { order: 1 } }] });
    // @ts-expect-error
    input({ relations: [{ cluster: 'entity', id: 'lotr/sam', properties: { order: 'first' } }] });
    // @ts-expect-error
    input({ metaData: { authors: { put: [] } } });
  });

  it('can not save a link from the end it leads to', () => {
    const universe = (value: ClusterInput<App, 'universe'>) => value;
    universe({ label: 'The Lord of the Rings' });
    // @ts-expect-error The link starts at the entity.
    universe({ members: { add: ['lotr/sam'] } });
  });

  it('takes a blob or a stream with its type as an asset', () => {
    input({ image: new Blob([], { type: 'image/png' }) });
    input({ image: { type: 'image/png', stream: new Blob([]).stream() } });
    // @ts-expect-error The media type is missing.
    input({ image: { stream: new Blob([]).stream() } });
  });
});

describe('ClusterFilter', () => {
  it('takes indexed properties and links', () => {
    filter({ role: 'person', universe: 'lotr' });
    filter({ role: { in: ['person', 'place'] }, metaData: { authors: { in: ['lotr/sam'] } } });
    filter({ tags: 'hobbit' });
    // @ts-expect-error It isn't indexed.
    filter({ color: 'red' });
    // @ts-expect-error A content can't be searched.
    filter({ metaData: { text: 'Sam' } });
    // @ts-expect-error
    filter({ role: 'thing' });
  });
});

describe('ClusterDefinition', () => {
  it('fits every definition', () => {
    expectTypeOf<App>().toExtend<ClusterDefinition>();
  });
});
