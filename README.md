# olo-cluster

**A versioned, multilingual content graph for TypeScript.** Describe your content once: its properties, links, texts and files. `olo-cluster` keeps it in Neo4j, MongoDB and on disk, and gives you drafts, publishing, history and languages on top, with types that follow from your definitions.

> [!NOTE]
> Early version has an extensive test suite that runs against real databases, but no production app uses it so far, and the API can still change.

## The problem it solves

Say you build an encyclopedia, an archive, a museum guide or a wiki. It starts with a few tables. Then the requests come in:

- Editors want to work on a text **without visitors seeing it**.
- Somebody asks **what the page said last March**, and what it was linked to.
- The German version is ready, the English one isn't.
- Everything is connected to everything, so you add a **graph database**. The long texts go to a document store, and the images on disk.
- Now publishing touches three systems, and **one of them fails halfway**.

Each of these is manageable. Together they become a layer of code that every project writes again and few get right. `olo-cluster` is that layer as a library.

## What it looks like

This runs as it is. It uses the memory module, so you need no database to try it:

```ts
import { content, createClusters, defineCluster, link, property } from 'olo-cluster';
import { memoryModule } from 'olo-cluster/memory';
import { defineId } from 'olo-id';
import { defineLocales } from 'olo-locale';
import { z } from 'zod';

class Slug extends defineId({ keys: [['slug']] }) {}
class AppLocale extends defineLocales({ supported: ['en-GB', 'de-DE'], default: 'en-GB' }) {}

const Place = defineCluster({
  name: 'place',
  id: Slug,
  storeBy: ['slug'],
  fields: { label: property(z.string()) },
});

const Character = defineCluster({
  name: 'character',
  id: Slug,
  storeBy: ['slug'],
  fields: {
    job: property(z.string(), { indexed: true }),
    livesIn: link('LIVES_IN', { to: ['place'] }),
    story: content(z.object({ text: z.string() }), { localized: true }),
  },
});

const clusters = createClusters({
  definitions: [Place, Character],
  locales: AppLocale,
  modules: [memoryModule()],
});
await clusters.setup();

// Create and publish several things together.
await clusters.write((batch) => {
  batch.place.create('shire', { label: 'The Shire' });
  batch.place.create('bag-end', { label: 'Bag End' });
  batch.character.create(
    'sam',
    { job: 'gardener', livesIn: 'shire', story: { text: 'Sam looks after the garden.' } },
    { locale: 'en-GB' },
  );
  batch.place.publish('shire');
  batch.place.publish('bag-end');
  batch.character.publish('sam');
});

// An editor changes a property and a link. Visitors don't see it yet.
await clusters.character.save('sam', { job: 'mayor', livesIn: 'bag-end' });

const select = { job: true, livesIn: { label: true }, story: true } as const;

const visitor = await clusters.character.read('sam', { select });
visitor.content?.fields.job; // 'gardener'

const editor = await clusters.character.read('sam', { select, version: 'recent' });
editor.content?.fields.job; // 'mayor'

// Publish, and look back.
await clusters.character.publish('sam');

const before = await clusters.character.read('sam', { select, version: [0, 1] });
before.content?.fields.job; // 'gardener'
before.content?.fields.livesIn?.fields.label; // 'The Shire'
```

The last line is the point: **the history includes the links**, not only the fields of one document. And `fields.livesIn?.fields.label` is typed as `string | undefined`, because you selected it.

To use real databases, exchange one line. Definitions, reads and writes stay the same:

```ts
modules: [cypherModule(neo4j), mongodbModule(mongo), diskModule({ directory: 'data' })],
```

## What you get

- **Drafts and publishing** for every field and link. A publish covers all changes of a cluster, in all languages.
- **History you can read.** Ask for version `[2, 4]`, or for `{ at: '2026-03-01T00:00:00Z' }`, and you also get the linked clusters as they were then.
- **Publishing across databases.** Readers see either the old version or the new one, even if the process stops in the middle. The next write finishes what was interrupted.
- **Languages.** Texts and files can have one value per locale. A read tells you what is missing in the language you asked for.
- **Types from the definition,** for reading, saving and searching. A selection gives exactly the type of what was selected.
- **Links in both directions, over many steps,** for trees, networks and family relations.
- **Protection against overwriting.** If two people edit the same field, the second save is refused. If they edit different fields or languages, both go through.
- **A graph you can still query.** Current values are on normal nodes and relationships, so your own Cypher and the Neo4j tools work.

## Is it for you?

| Your project | Better choice |
| --- | --- |
| Connected, curated content with an editorial process: encyclopedias, archives, museums, knowledge bases, story worlds | **`olo-cluster`** |
| Orders, bookings, users, reports with totals | An ORM such as Prisma or Drizzle on a relational database |
| Articles and pages, and editors need a finished admin interface | A CMS such as Payload, Strapi or Sanity |
| Only a typed way to run Cypher | [`olo-neo4j-client`](https://github.com/seb-luk/olo-neo4j-client), or the driver of Neo4j |

**What it doesn't do,** so that you find out now and not later:

- **Links need Neo4j.** Without a graph, you have properties, texts and files, but no links.
- **No migrations yet.** Names of clusters and fields are stored. If you rename one, you have to move its data yourself.
- **No totals, joins or full-text search.** `find` filters by indexed properties and links. Writes report what changed, so you can keep a search index up to date.
- **No relational databases.**
- **No access rights and no user interface.** It is a library for your server.
- **Only recent databases:** Neo4j with Cypher 25, and MongoDB 9.

## Which database holds what

You only need the databases for the kinds of fields you use:

| Field | For | Neo4j | MongoDB | Disk |
| --- | --- | :---: | :---: | :---: |
| `property` | Short values: a role, a year, a color | ✓ | without Neo4j | without both |
| `link` | Connections to other clusters | ✓ | | |
| `content` | Texts and any other JSON | | ✓ | |
| `asset` | Images, audio, any file | | | ✓ |

So a small app can start with a folder on disk, and one without links with MongoDB alone. See [Databases](./docs/databases.md).

## Installation

Not published yet. Once it is, you install it with what your databases need:

```sh
npm install olo-cluster olo-id olo-locale zod
npm install olo-neo4j-client   # for olo-cluster/cypher
npm install olo-mongo-client   # for olo-cluster/mongodb
```

| Import | Content | Runs in |
| --- | --- | --- |
| `olo-cluster` | Definitions, types, reading and writing | Browsers and servers |
| `olo-cluster/cypher` | Neo4j | Servers. The client needs Node. |
| `olo-cluster/mongodb` | MongoDB | Servers. The client needs Node. |
| `olo-cluster/disk` | Files on disk | Node |
| `olo-cluster/memory` | Everything in memory, for tests and trying it out | Anywhere |

The package is ESM only. A frontend can import the definitions for their types and schemas without any database code.

## Guides

| Guide | Read it to |
| --- | --- |
| [Getting started](./docs/getting-started.md) | Build a small story encyclopedia, from the first definition to data that stays on disk |
| [Core concepts](./docs/core-concepts.md) | Understand clusters, versions, and how publishing works across databases |
| [Defining clusters](./docs/defining-clusters.md) | Look up every kind of field and its options |
| [Reading and finding](./docs/reading-and-finding.md) | Select fields, follow links, go back in time, search |
| [Writing and publishing](./docs/writing-and-publishing.md) | Save, publish, remove, write in batches, handle conflicts |
| [Databases](./docs/databases.md) | Set up Neo4j, MongoDB and disk, and see how the data is stored |
| [Recipes](./docs/recipes.md) | Copy patterns: an editor API, relations with data, trees, links from texts, tests |

## License

MIT © [Sebastian Luksic](https://github.com/seb-luk)
