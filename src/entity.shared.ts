import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { Result } from 'olo-message';
import { defineRichText, type RichTextOf } from 'olo-rich-text';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type AssetData,
  asset,
  type ClusterModule,
  type ClusterSelection,
  content,
  createClusters,
  defineCluster,
  group,
  link,
  property,
} from './index.js';

/*
 * A trial: can the model hold the entities of Oloteo? `olo-entity` makes the real definition.
 *
 * The parts, fields and links follow the old app `olo-content`. Schemas are shorter where only their kind matters.
 */

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}
class EntityText extends defineRichText({ id: OloId, rels: ['aspect', 'asset'], ratios: ['1:1'] }) {}

const NameSchema = z.object({
  label: z.string(),
  abbreviation: z.array(z.string()).optional(),
  /** The entities of the words that the name consists of. */
  words: z.array(z.string()).optional(),
});
const MetaDataSchema = z.object({
  name: NameSchema.optional(),
  definition: EntityText.schema.optional(),
});
const NounsSchema = z.object({ left: NameSchema, right: NameSchema });
const SourceSchema = z.object({
  work: z.string(),
  primary: z.boolean().default(false),
  references: z.array(z.object({ anchor: z.string(), section: z.string().optional() })).optional(),
});

/** Numbers of any size and precision are texts, as before. */
const amount = () => property(z.array(z.string()));
const ConversionSchema = z.object({
  method: z.enum(['FACTOR', 'FORMULA']).optional(),
  procedure: z.array(z.string()).optional(),
});

const definesLink = (type: string) => link(type, { to: ['entity'] });
const part = (type: string) => link(type, { to: ['entity'], many: true, reverse: true });

export const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    // Identification. The version, stage and id are in the head.
    role: property(z.enum(['OBJECT', 'PROPERTY', 'RELATION', 'SCALE', 'SET', 'UNIVERSE', 'WORD']), { indexed: true }),
    actuality: property(z.enum(['CONCEPT', 'EXEMPLAR', 'GRADE', 'ASPECT', 'DEFINITION']), { indexed: true }),
    format: property(z.enum(['TERM', 'TEXT', 'IMAGE', 'GRAPHIC']), { indexed: true }),
    grade: property(z.enum(['PRIVATE', 'INTERNAL', 'PUBLIC']), { indexed: true }),
    original: link('ORIGINAL', { to: ['entity'] }),
    // It can't be named `universe`, because the id has a field with this name.
    home: link('UNIVERSE', { to: ['entity'], versioned: false }),
    options: group({
      visible: property(z.boolean(), { versioned: false }),
      searchable: property(z.boolean(), { versioned: false }),
      important: property(z.boolean(), { versioned: false }),
      color: property(z.enum(['GREEN', 'BLUE']), { versioned: false }),
    }),

    metaData: group({
      text: content(MetaDataSchema, {
        localized: true,
        publish: MetaDataSchema.required({ name: true }),
        references: { 'metaData.words': ({ name }) => name?.words ?? [] },
      }),
      words: link('WORD', { to: ['entity'], many: true }),
      categories: link('CONCEPT', {
        to: ['entity'],
        many: true,
        properties: z.object({ main: z.boolean().default(false) }),
      }),
      authors: link('AUTHOR', { to: ['entity'], many: true }),
      depictions: link('DEPICTION', { to: ['entity'], many: true }),
      qualifier: link('QUALIFIER', { to: ['entity'] }),
    }),
    /** The entities of a word. */
    meanings: part('WORD'),

    // The artifact depends on the role: a property, a relation, a scale, a word, or a resource.
    quantity: group({
      quality: property(z.enum(['UNKNOWN', 'QUALITY', 'QUANTITY', 'DISTANCE'])),
      amount: amount(),
      range: amount(),
    }),
    scale: group({
      level: property(z.enum(['NONE', 'NOMINAL', 'ORDINAL', 'INTERVAL', 'PROPORTIONAL', 'ABSOLUTE'])),
      step: amount(),
      minimum: amount(),
      maximum: amount(),
      dimensions: link('DIMENSION', { to: ['entity'], many: true }),
      reference: link('REFERENCE', { to: ['entity'], properties: ConversionSchema }),
    }),
    relation: group({
      text: content(z.object({ nouns: NounsSchema, bidirectional: z.boolean().default(false) }), { localized: true }),
      // An entity can be at several ends, and there is only one link to it.
      ends: link('RELATES', {
        to: ['entity'],
        many: true,
        dependent: 'source',
        properties: z.object({ directions: z.array(z.enum(['LEFT', 'RIGHT', 'TOP', 'BOTTOM'])) }),
      }),
    }),
    word: group({ class: property(z.enum(['NOUN', 'VERB'])), language: property(z.string()) }),
    resource: group({
      text: content(z.object({ alt: z.string() }), { localized: true }),
      file: asset({ types: ['image/png'] }),
    }),
    measuredBy: link('SCALE', { to: ['entity'] }),
    values: link('VALUE', {
      to: ['entity'],
      many: true,
      properties: ConversionSchema.extend({ index: z.number().optional(), share: z.array(z.string()).optional() }),
    }),

    properties: link('PROPERTY', { to: ['entity'], many: true, dependent: 'target' }),
    relations: link('RELATES', { to: ['entity'], many: true, reverse: true }),

    // The method decides which of the four links leads to the superstructure.
    structure: group({
      method: property(z.enum(['NONE', 'CONFIGURATION', 'LIST', 'MAP'])),
      public: property(z.boolean()),
      is: link('IS', { to: ['entity'] }),
      isPart: link('IS_PART', { to: ['entity'] }),
      isSegment: link('IS_SEGMENT', { to: ['entity'] }),
      isLocated: link('IS_LOCATED', { to: ['entity'] }),
      kinds: part('IS'),
      parts: part('IS_PART'),
      segments: part('IS_SEGMENT'),
      locations: part('IS_LOCATED'),
      connections: link('CONNECTION', { to: ['entity'], many: true }),
      axes: link('AXIS', { to: ['entity'], many: true }),
      map: link('MAP', { to: ['entity'] }),
      system: link('SYSTEM', { to: ['entity'] }),
    }),

    exemplars: part('CONCEPT'),
    valueIn: part('VALUE'),
    propertyOf: part('PROPERTY'),

    contents: content(EntityText.schema, {
      localized: true,
      references: {
        embedded: (text) => EntityText.requests(text).flatMap(({ uri, rel }) => (rel === 'asset' ? [uri] : [])),
      },
    }),
    embedded: link('ASSET', { to: ['entity'], many: true }),
    sources: content(z.array(SourceSchema), {
      localized: true,
      references: { works: (sources) => sources.map(({ work }) => work) },
    }),
    works: link('SOURCE', { to: ['entity'], many: true }),
    aspects: link('ASPECT', { to: ['entity'], many: true }),
    aspectOf: part('ASPECT'),

    // Only of universes.
    definitions: group({
      is: definesLink('DEFINES_IS'),
      isPart: definesLink('DEFINES_IS_PART'),
      isSegment: definesLink('DEFINES_IS_SEGMENT'),
      isLocated: definesLink('DEFINES_IS_LOCATED'),
      system: definesLink('DEFINES_SYSTEM'),
      exemplar: definesLink('DEFINES_EXEMPLAR'),
    }),
  },
});

const german = { locale: 'de-DE' } as const;
const english = { locale: 'en-GB' } as const;
const lotr = (name: string) => ({ universe: 'lotr', name });
const named = (label: string) => ({ text: { name: { label } } });

/** Runs the trial with the modules of an app. */
export function describeEntity(
  name: string,
  setup: () => Promise<readonly ClusterModule[]>,
  close: () => Promise<unknown> = async () => undefined,
): void {
  describe(`an entity ${name}`, () => {
    const create = (modules: readonly ClusterModule[]) =>
      createClusters({ definitions: [EntityCluster], locales: AppLocale, modules });
    let clusters: ReturnType<typeof create>;

    const text: RichTextOf<typeof EntityText> = EntityText.schema.parse({
      role: 'section',
      content: [
        { content: 'Sam is a gardener.' },
        { type: 'placeholder', content: { uri: 'lotr/map', rel: 'asset' } },
        { type: 'placeholder', content: { uri: 'lotr/legacy', rel: 'aspect' } },
      ],
    });

    beforeEach(async () => {
      clusters = create(await setup());
      await clusters.setup();
      // What the old app creates before anything else: a universe and concepts.
      const result = await clusters.write((batch) => {
        const add = (one: string, fields: Parameters<typeof batch.entity.create>[1]) => {
          batch.entity.create(lotr(one), fields, german);
          batch.entity.publish(lotr(one));
        };
        add('lotr', { role: 'UNIVERSE', definitions: { is: lotr('is'), isPart: lotr('is-part') } });
        add('is', { role: 'RELATION', actuality: 'DEFINITION', metaData: named('ist') });
        add('is-part', { role: 'RELATION', actuality: 'DEFINITION', metaData: named('ist Teil von') });
        add('hobbit', { role: 'OBJECT', actuality: 'CONCEPT', metaData: named('Hobbit') });
        add('people', { role: 'OBJECT', metaData: named('Volk') });
        add('height', { role: 'PROPERTY', actuality: 'CONCEPT', quantity: { quality: 'QUANTITY' } });
        add('friendship', { role: 'RELATION', actuality: 'CONCEPT', metaData: named('Freundschaft') });
        add('meter', {
          role: 'SCALE',
          metaData: { text: { name: { label: 'Meter', abbreviation: ['m'] } } },
          scale: { level: 'PROPORTIONAL', minimum: ['0'], reference: lotr('meter') },
        });
        add('book', { role: 'OBJECT', actuality: 'EXEMPLAR', metaData: named('Der Herr der Ringe') });
        add('tolkien', { actuality: 'EXEMPLAR', metaData: named('Tolkien') });
        add('gardener', { role: 'WORD', word: { class: 'NOUN', language: 'de' }, metaData: named('Gärtner') });
        add('map', {
          format: 'IMAGE',
          resource: { file: new Blob(['map'], { type: 'image/png' }), text: { alt: 'Karte' } },
        });
        add('frodo', { role: 'OBJECT', actuality: 'EXEMPLAR', metaData: named('Frodo') });
        add('legacy', { actuality: 'ASPECT', metaData: named('Vermächtnis') });
      });
      expect(result.messages.filter(({ flavor }) => flavor !== 'success')).toEqual([]);
    });
    afterAll(close);

    /** One request, as the old app takes it: the entity, its property and its relation. */
    const createSam = () =>
      clusters.write((batch) => {
        batch.entity.create(
          { id: 5, ...lotr('sam') },
          {
            role: 'OBJECT',
            actuality: 'EXEMPLAR',
            format: 'TERM',
            grade: 'PUBLIC',
            home: lotr('lotr'),
            options: { visible: true, color: 'GREEN' },
            metaData: {
              text: { name: { label: 'Sam', words: ['lotr/gardener'] } },
              categories: [{ cluster: 'entity', id: lotr('hobbit'), properties: { main: true } }],
              authors: ['lotr/tolkien'],
              depictions: ['lotr/map', 'lotr/book'],
            },
            properties: [lotr('sam-height')],
            structure: { method: 'CONFIGURATION', public: true, isPart: lotr('people') },
            contents: text,
            sources: [{ work: 'lotr/book', references: [{ anchor: 'a', section: '3' }] }],
            aspects: ['lotr/legacy'],
          },
          german,
        );
        batch.entity.create(lotr('sam-height'), {
          role: 'PROPERTY',
          actuality: 'EXEMPLAR',
          quantity: { amount: ['1.27'] },
          measuredBy: lotr('meter'),
          metaData: { categories: [lotr('height')] },
        });
        batch.entity.create(
          lotr('sam-frodo'),
          {
            role: 'RELATION',
            actuality: 'EXEMPLAR',
            relation: {
              text: { nouns: { left: { label: 'Diener' }, right: { label: 'Herr' } } },
              ends: [
                { cluster: 'entity', id: lotr('sam'), properties: { directions: ['LEFT'] } },
                { cluster: 'entity', id: lotr('frodo'), properties: { directions: ['RIGHT'] } },
              ],
            },
            metaData: { categories: [lotr('friendship')] },
          },
          german,
        );
        batch.entity.publish(lotr('sam'));
      });
    const names = (list: readonly { readonly id: { readonly name?: unknown } }[] | undefined) =>
      list?.map(({ id }) => id.name);

    it('is written in one batch and read with all its parts', async () => {
      const written = await createSam();
      expect(Result.isSuccess(written)).toBe(true);

      const label = { metaData: { text: true } } as const;
      const { content: sam } = await clusters.entity.read(
        { id: 5 },
        {
          select: {
            role: true,
            grade: true,
            home: true,
            options: true,
            metaData: { text: true, words: label, categories: label, authors: label, depictions: true },
            properties: {
              quantity: true,
              measuredBy: label,
              metaData: { categories: { quantity: { quality: true } } },
            },
            relations: { relation: { text: true, ends: label }, metaData: { categories: label } },
            structure: { method: true, public: true, isPart: label },
            contents: true,
            embedded: { resource: true },
            sources: true,
            works: label,
            aspects: label,
          },
          ...german,
        },
      );
      expect(sam?.head).toMatchObject({ id: { id: 5, ...lotr('sam') }, stage: 'public', version: [0, 1] });
      expect(sam?.missing).toEqual([]);
      const fields = sam?.fields;
      expect(fields).toMatchObject({
        role: 'OBJECT',
        grade: 'PUBLIC',
        home: { id: lotr('lotr') },
        options: { visible: true, color: 'GREEN' },
        metaData: {
          text: { name: { label: 'Sam' } },
          words: [{ id: lotr('gardener') }],
          categories: [{ properties: { main: true }, fields: { metaData: { text: { name: { label: 'Hobbit' } } } } }],
        },
        // The quality comes from the concept if the property has none of its own.
        properties: [
          {
            fields: {
              quantity: { amount: ['1.27'] },
              measuredBy: { fields: { metaData: { text: { name: { abbreviation: ['m'] } } } } },
              metaData: { categories: [{ fields: { quantity: { quality: 'QUANTITY' } } }] },
            },
          },
        ],
        relations: [{ fields: { relation: { text: { nouns: { right: { label: 'Herr' } }, bidirectional: false } } } }],
        structure: { method: 'CONFIGURATION', isPart: { fields: { metaData: { text: { name: { label: 'Volk' } } } } } },
        contents: text,
        sources: [{ work: 'lotr/book', primary: false }],
      });
      // The order of the depictions is kept, and the first one is the main one.
      expect(names(fields?.metaData?.depictions)).toEqual(['map', 'book']);
      expect(names(fields?.embedded)).toEqual(['map']);
      expect(names(fields?.works)).toEqual(['book']);
      expect(names(fields?.aspects)).toEqual(['legacy']);
      const ends = fields?.relations?.[0]?.fields.relation?.ends;
      expect(ends?.map(({ id, properties }) => [id.name, properties?.directions])).toEqual([
        ['sam', ['LEFT']],
        ['frodo', ['RIGHT']],
      ]);
      const file = fields?.embedded?.[0]?.fields.resource?.file as AssetData;
      expect(await new Response(await file.open()).text()).toBe('map');
    });

    it('is found from the other side of its links', async () => {
      await createSam();
      const read = async (one: string, select: ClusterSelection<typeof EntityCluster, 'entity'>) =>
        (await clusters.entity.read(lotr(one), { select, ...german })).content?.fields as
          | Record<string, unknown>
          | undefined;
      expect(await read('hobbit', { exemplars: true })).toMatchObject({ exemplars: [{ id: lotr('sam') }] });
      expect(await read('people', { structure: { parts: true } })).toMatchObject({
        structure: { parts: [{ id: lotr('sam') }] },
      });
      expect(await read('gardener', { meanings: true })).toMatchObject({ meanings: [{ id: lotr('sam') }] });
      expect(await read('legacy', { aspectOf: true })).toMatchObject({ aspectOf: [{ id: lotr('sam') }] });
      // Two steps: the properties with this value, and what has them.
      await clusters.write((batch) => {
        batch.entity.create(lotr('brown'), {});
        batch.entity.publish(lotr('brown'));
        batch.entity.save(lotr('sam-height'), {
          values: [{ cluster: 'entity', id: lotr('brown'), properties: { index: 1, share: ['0.5'] } }],
        });
        batch.entity.publish(lotr('sam-height'));
      });
      expect(await read('brown', { valueIn: { propertyOf: true } })).toMatchObject({
        valueIn: [{ id: lotr('sam-height'), fields: { propertyOf: [{ id: lotr('sam') }] } }],
      });
    });

    it('is found by what classifies it', async () => {
      await createSam();
      const find = async (filter: Parameters<typeof clusters.entity.find>[0]) =>
        names((await clusters.entity.find(filter)).content?.map(({ head }) => head))?.sort();
      expect(await find({ actuality: 'EXEMPLAR', role: 'OBJECT' })).toEqual(['book', 'frodo', 'sam']);
      expect(await find({ grade: 'PUBLIC' })).toEqual(['sam']);
      expect(await find({ metaData: { categories: 'lotr/hobbit' } })).toEqual(['sam']);
      expect(await find({ home: 'lotr/lotr', role: { in: ['OBJECT', 'SET'] } })).toEqual(['sam']);
    });

    it('follows structures of several methods, and ends at a loop', async () => {
      await clusters.write((batch) => {
        batch.entity.save(lotr('people'), { structure: { isLocated: lotr('book') } });
        batch.entity.save(lotr('book'), { structure: { is: lotr('people') } });
        batch.entity.save(lotr('hobbit'), { structure: { isPart: lotr('people') } });
        for (const one of ['people', 'book', 'hobbit']) {
          batch.entity.publish(lotr(one));
        }
      });
      const paths = ['structure.is', 'structure.isPart', 'structure.isSegment', 'structure.isLocated'] as const;
      const { content: hobbit } = await clusters.entity.read(lotr('hobbit'), {
        select: { structure: { isPart: { $steps: 10, $follow: paths, role: true } } },
      });
      const people = hobbit?.fields.structure?.isPart;
      expect(people?.id).toEqual(lotr('people'));
      const [book, ...others] = people?.next ?? [];
      expect(others).toEqual([]);
      expect(book).toMatchObject({ via: 'structure.isLocated', id: lotr('book') });
      // It is shown again, but not followed any further.
      expect(book?.next).toMatchObject([{ via: 'structure.is', id: lotr('people') }]);
      expect(book?.next?.[0]).not.toHaveProperty('next');
    });

    it('keeps old names, links and values in its history', async () => {
      await createSam();
      await clusters.entity.save(
        lotr('sam'),
        {
          grade: 'INTERNAL',
          options: { color: 'BLUE' },
          metaData: { text: { name: { label: 'Bürgermeister' } }, authors: [] },
          structure: { method: 'NONE', isPart: null, is: lotr('hobbit') },
          contents: null,
        },
        german,
      );
      const select = {
        grade: true,
        options: { color: true },
        metaData: { text: true, words: true, authors: true },
        structure: { method: true, isPart: true, is: true },
        embedded: true,
      } as const;
      const read = async (version: 'current' | 'recent' | readonly [number, number]) =>
        (await clusters.entity.read(lotr('sam'), { select, version, ...german })).content?.fields;
      const old = {
        grade: 'PUBLIC',
        // An option has no versions.
        options: { color: 'BLUE' },
        metaData: { text: { name: { label: 'Sam' } }, words: [{}], authors: [{}] },
        structure: { method: 'CONFIGURATION', isPart: { id: lotr('people') } },
        embedded: [{ id: lotr('map') }],
      };
      const changed = {
        grade: 'INTERNAL',
        metaData: { text: { name: { label: 'Bürgermeister' } }, words: [], authors: [] },
        structure: { method: 'NONE', is: { id: lotr('hobbit') } },
        embedded: [],
      };
      expect(await read('current')).toMatchObject(old);
      expect(await read('recent')).toMatchObject(changed);
      await clusters.entity.publish(lotr('sam'));
      expect(await read('current')).toMatchObject(changed);
      expect((await read('current'))?.structure?.isPart).toBeUndefined();
      expect(await read([0, 1])).toMatchObject(old);
    });

    it('has languages of its own, and links that follow the contents of all languages', async () => {
      await createSam();
      const words = async () =>
        names(
          (await clusters.entity.read(lotr('sam'), { select: { metaData: { words: true } }, version: 'recent' }))
            .content?.fields.metaData?.words,
        );
      await clusters.entity.save(lotr('sam'), { metaData: named('Sam the gardener') }, english);
      expect(await words()).toEqual(['gardener']);
      await clusters.entity.save(lotr('sam'), { metaData: named('Sam') }, german);
      expect(await words()).toEqual([]);
      await clusters.entity.publish(lotr('sam'));
      const { content: sam } = await clusters.entity.read(lotr('sam'), {
        select: { metaData: { text: true }, contents: true },
        ...english,
      });
      expect(sam).toMatchObject({ locale: 'en-GB', missing: [{ field: 'contents', locales: ['de-DE'] }] });
    });

    it("isn't published without a name in a language that has other metadata", async () => {
      await clusters.entity.create(lotr('gollum'), { metaData: { text: {} } }, german);
      const result = await clusters.entity.publish(lotr('gollum'));
      expect(result.messages).toMatchObject([{ id: 'cluster_incomplete' }]);
      await clusters.entity.save(lotr('gollum'), { metaData: named('Gollum') }, german);
      expect(Result.isSuccess(await clusters.entity.publish(lotr('gollum')))).toBe(true);
    });

    it('can relate to itself, and a scale can be its own reference', async () => {
      await clusters.write((batch) => {
        batch.entity.create(lotr('split'), {
          role: 'RELATION',
          relation: {
            ends: [{ cluster: 'entity', id: lotr('frodo'), properties: { directions: ['LEFT', 'RIGHT'] } }],
          },
        });
        batch.entity.publish(lotr('split'));
      });
      const { content: frodo } = await clusters.entity.read(lotr('frodo'), {
        select: { relations: { relation: { ends: true } } },
      });
      expect(frodo?.fields.relations).toMatchObject([
        { fields: { relation: { ends: [{ id: lotr('frodo'), properties: { directions: ['LEFT', 'RIGHT'] } }] } } },
      ]);
      const { content: meter } = await clusters.entity.read(lotr('meter'), { select: { scale: true } });
      expect(meter?.fields.scale?.reference?.id).toEqual(lotr('meter'));
    });

    it('takes its property and its relation along when it is removed or purged', async () => {
      await createSam();
      const stage = async (one: string) => (await clusters.entity.head(lotr(one))).content?.stage;
      await clusters.entity.remove(lotr('sam'), { publish: true });
      expect(await Promise.all(['sam', 'sam-height', 'sam-frodo', 'frodo', 'height'].map(stage))).toEqual([
        'removed',
        'removed',
        'removed',
        'public',
        'public',
      ]);
      await clusters.entity.purge(lotr('sam'));
      expect(await Promise.all(['sam', 'sam-height', 'sam-frodo'].map(stage))).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    });
  });
}
