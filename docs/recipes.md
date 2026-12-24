# Recipes

Patterns for common tasks. Unless a recipe defines its own clusters, it uses those of [Getting started](./getting-started.md).

## An editor API

Two handlers with the standard `Request` and `Response`. The stamp goes to the browser and back, so nobody overwrites the work of others:

```ts
import type { ClusterInput, ClusterStamp } from 'olo-cluster';
import { MessageError, Result } from 'olo-message';

type ArticleRequest = {
  fields: ClusterInput<typeof Place | typeof Character, 'character'>;
  stamp?: ClusterStamp;
};

async function openArticle(id: string): Promise<Response> {
  const result = await clusters.character.read(id, {
    select: { job: true, article: true },
    version: 'recent',
    locale: 'en-GB',
  });
  return Response.json(result, { status: Result.status(result) });
}

async function saveArticle(id: string, request: Request): Promise<Response> {
  const { fields, stamp } = (await request.json()) as ArticleRequest;
  try {
    const result = await clusters.character.save(id, fields, { locale: 'en-GB', stamp });
    return Response.json(result, { status: Result.status(result) }); // 409 if somebody else was faster
  } catch (error) {
    if (error instanceof MessageError) {
      return Response.json({ messages: error.messages }, { status: 400 }); // wrong input
    }
    throw error;
  }
}
```

`save` checks everything against the definition, so you can pass on the fields as they come in. Who may edit is up to you: check that before you call it.

## A preview for editors

Visitors and editors use the same code. Only the version differs:

```ts
const readPage = (id: string, isEditor: boolean) =>
  clusters.character.read(id, {
    select: { job: true, article: true, friends: { article: true } },
    version: isEditor ? 'recent' : 'current',
  });
```

An editor also sees the drafts of linked clusters, so they can check a change that covers several pages before it goes live.

## Relations with data of their own

A link can have a few properties. If a relation has a text, a history, or more than two ends, make it a cluster:

```ts
const relationClusters = {
  person: defineCluster({
    name: 'person',
    id: StoryId,
    storeBy: ['story', 'name'],
    fields: {
      label: property(z.string()),
      relations: link('RELATES', { to: ['relation'], many: true, reverse: true }),
    },
  }),
  relation: defineCluster({
    name: 'relation',
    id: StoryId,
    storeBy: ['story', 'name'],
    fields: {
      text: content(z.object({ label: z.string() }), { localized: true }),
      ends: link('RELATES', {
        to: ['person'],
        many: true,
        dependent: 'source', // the relation goes along with its ends
        properties: z.object({ role: z.string() }),
      }),
    },
  }),
};
const relations = createClusters({
  definitions: [relationClusters.person, relationClusters.relation],
  locales: AppLocale,
  modules: [memoryModule()],
});
await relations.setup();

await relations.write((batch) => {
  batch.person.create('lotr/sam', { label: 'Sam' });
  batch.person.create('lotr/frodo', { label: 'Frodo' });
  batch.relation.create(
    'lotr/sam-frodo',
    {
      text: { label: 'Gardener and master' },
      ends: [
        { cluster: 'person', id: 'lotr/sam', properties: { role: 'gardener' } },
        { cluster: 'person', id: 'lotr/frodo', properties: { role: 'master' } },
      ],
    },
    { locale: 'en-GB' },
  );
  batch.person.publish('lotr/sam');
  batch.person.publish('lotr/frodo');
});

const { content: person } = await relations.person.read('lotr/frodo', {
  select: { relations: { text: true, ends: { label: true } } },
});
person?.fields.relations?.[0]?.fields.text?.label; // 'Gardener and master'
```

The relation was published with Sam and Frodo, because it depends on them. If one of them is removed, it goes too, and the other one stays.

## Trees

A region is part of a larger one. One link is enough for both directions:

```ts
const Region = defineCluster({
  name: 'region',
  id: StoryId,
  storeBy: ['story', 'name'],
  fields: {
    label: property(z.string()),
    partOf: link('PART_OF', { to: ['region'] }),
    parts: link('PART_OF', { to: ['region'], many: true, reverse: true }),
  },
});
const atlas = createClusters({ definitions: [Region], locales: AppLocale, modules: [memoryModule()] });
await atlas.setup();

await atlas.write((batch) => {
  batch.region.create('lotr/eriador', { label: 'Eriador' });
  batch.region.create('lotr/shire', { label: 'The Shire', partOf: 'lotr/eriador' });
  batch.region.create('lotr/hobbiton', { label: 'Hobbiton', partOf: 'lotr/shire' });
  for (const name of ['eriador', 'shire', 'hobbiton']) {
    batch.region.publish(`lotr/${name}`);
  }
});

// Upwards, for breadcrumbs
const { content: hobbiton } = await atlas.region.read('lotr/hobbiton', {
  select: { partOf: { $steps: 10, label: true } },
});
hobbiton?.fields.partOf?.fields.label; // 'The Shire'
hobbiton?.fields.partOf?.next?.[0]?.fields.label; // 'Eriador'

// Downwards, for a menu
const { content: eriador } = await atlas.region.read('lotr/eriador', {
  select: { parts: { $steps: 2, label: true } },
});
eriador?.fields.parts?.[0]?.next?.[0]?.fields.label; // 'Hobbiton'
```

## Links that follow a text

A text mentions other clusters. With `references`, a link field always matches what the text contains:

```ts
const Article = defineCluster({
  name: 'article',
  id: StoryId,
  storeBy: ['story', 'name'],
  fields: {
    text: content(z.string(), {
      localized: true,
      references: { mentions: (text) => [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map(([, id]) => id) },
    }),
    mentions: link('MENTIONS', { to: ['article'], many: true }),
    mentionedIn: link('MENTIONS', { to: ['article'], many: true, reverse: true }),
  },
});
const wiki = createClusters({ definitions: [Article], locales: AppLocale, modules: [memoryModule()] });
await wiki.setup();

await wiki.write((batch) => {
  batch.article.create('lotr/ring', { text: 'It was found by chance.' }, { locale: 'en-GB' });
  batch.article.create('lotr/bilbo', { text: 'Bilbo found the [[lotr/ring]].' }, { locale: 'en-GB' });
  batch.article.publish('lotr/ring');
  batch.article.publish('lotr/bilbo');
});

const { content: ring } = await wiki.article.read('lotr/ring', { select: { mentionedIn: true } });
ring?.fields.mentionedIn?.map(({ id }) => id.name); // ['bilbo']
```

You get backlinks for free. The field holds the links of all languages together, and you can't save it yourself. A text that mentions something that doesn't exist is refused.

## Keep a search index up to date

Every write says what it has changed. Pass that on to your search engine:

```ts
const published = await clusters.character.publish('lotr/sam');

for (const { type, cluster, id } of published.content ?? []) {
  if (type === 'published') {
    // read the cluster again and update the index
  } else if (type === 'removed' || type === 'purged') {
    // delete it from the index
  }
}
```

## Start, check and stop an app

A platform such as Kubernetes has to know whether your app can take requests. [`olo-system-health`](https://github.com/seb-luk/olo-system-health) tells it, and [`olo-shutdown`](https://github.com/seb-luk/olo-shutdown) closes the connections at the end:

```ts
import { createLogger, jsonOutput } from 'olo-logger';
import { createShutdown } from 'olo-shutdown';
import { handleSignals } from 'olo-shutdown/node';
import { createHealth } from 'olo-system-health';

const logger = createLogger({ app: 'encyclopedia', outputs: [jsonOutput()] });
const shutdown = createShutdown({ logger });
const health = createHealth({ logger, shutdown });
handleSignals(shutdown, { uncaught: true });

const neo4j = createNeo4jClient({
  url: 'neo4j://localhost:7687',
  user: 'neo4j',
  password: process.env['NEO4J_PASSWORD'] ?? '',
  logger,
  shutdown,
});
const mongo = createMongoClient({
  url: 'mongodb://localhost:27017',
  database: 'encyclopedia',
  logger,
  shutdown,
});
const clusters = createClusters({
  definitions: [Place, Character],
  locales: AppLocale,
  modules: [cypherModule(neo4j), mongodbModule(mongo)],
  logger,
});

health.check('neo4j', () => neo4j.verify());
health.check('mongodb', () => mongo.verify());

// Start your server here, so that it answers while the databases are set up.
const setupDatabases = health.setup('app.databases', async () => {
  await Promise.all([neo4j.verify(), mongo.verify()]);
  await clusters.setup();
});
await setupDatabases();
health.ready();
```

Your server answers the platform with `health.response('live')` and `health.response('ready')`.

- **If the setup fails, the app stops.** The clients first try for 30 seconds, so the databases may start later than your app.
- **If a database fails later, the app isn't ready,** and the platform sends no requests until it is back. The app doesn't restart, because that wouldn't help.
- **Several processes can run the setup at the same time,** and running it again is harmless.
- **The disk needs no check.** `setup()` creates the folder, and fails if it can't.

## Test your app

Use the memory module, with a new one for each test. You need no database and no cleaning up:

```ts
const createTestClusters = async () => {
  const test = createClusters({ definitions: [Place, Character], locales: AppLocale, modules: [memoryModule()] });
  await test.setup();
  return test;
};
```

The memory module is a little more tolerant than Neo4j. For example, it accepts a field that is named like a part of the id. So run at least one test with your real databases.
