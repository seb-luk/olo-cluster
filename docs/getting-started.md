# Getting started

In this tutorial you build the data layer of a small story encyclopedia. It has characters, places and portraits, in English and German. You start in memory, and at the end the data is on disk. It takes about 15 minutes.

## 1. Say what an id looks like

Every cluster has an id. Yours consists of the story and a name, such as `lotr/sam`:

```ts
import { defineId } from 'olo-id';
import { defineLocales } from 'olo-locale';

class StoryId extends defineId({ keys: [['story', 'name']] }) {}
class AppLocale extends defineLocales({ supported: ['en-GB', 'de-DE'], default: 'en-GB' }) {}
```

You can write an id as text, `'lotr/sam'`, or as an object, `{ story: 'lotr', name: 'sam' }`. The second class names the languages of the app.

## 2. Define your clusters

A **cluster** is one thing with an id and fields, even if its data ends up in several databases:

```ts
import { asset, content, createClusters, defineCluster, link, property } from 'olo-cluster';
import { z } from 'zod';

const Place = defineCluster({
  name: 'place',
  id: StoryId,
  storeBy: ['story', 'name'],
  fields: {
    label: property(z.string(), { indexed: true }),
    residents: link('LIVES_IN', { to: ['character'], many: true, reverse: true }),
  },
});

const Character = defineCluster({
  name: 'character',
  id: StoryId,
  storeBy: ['story', 'name'],
  fields: {
    job: property(z.string(), { indexed: true }),
    livesIn: link('LIVES_IN', { to: ['place'] }),
    friends: link('FRIEND', { to: ['character'], many: true }),
    article: content(z.object({ title: z.string(), text: z.string() }), { localized: true }),
    portrait: asset({ types: ['image/png', 'image/jpeg'] }),
  },
});
```

- **Four kinds of fields:** `property` for short values, `link` for connections, `content` for texts and other JSON, `asset` for files.
- **`storeBy`** is the key of the id under which the data is stored. Your ids have only one key, so the choice is easy.
- **`residents`** isn't stored. With `reverse: true`, it shows the links that lead to the place.

## 3. Create the store

```ts
import { memoryModule } from 'olo-cluster/memory';

const clusters = createClusters({
  definitions: [Place, Character],
  locales: AppLocale,
  modules: [memoryModule()],
});
await clusters.setup();
```

`setup` prepares the databases, for example their indexes. Call it when your app starts. It is safe to call it every time.

## 4. Write something

```ts
await clusters.write((batch) => {
  batch.place.create('lotr/shire', { label: 'The Shire' });
  batch.character.create('lotr/frodo', { job: 'ring-bearer', livesIn: 'lotr/shire' });
  batch.character.create(
    'lotr/sam',
    {
      job: 'gardener',
      livesIn: 'lotr/shire',
      friends: ['lotr/frodo'],
      article: { title: 'Sam', text: 'Sam looks after the garden of Bag End.' },
    },
    { locale: 'en-GB' },
  );
});
```

A batch writes several clusters together, so they can link to each other although they are all new. The locale says in which language the article is.

Nothing is visible yet. New clusters are drafts:

```ts
const draft = await clusters.character.read('lotr/sam');
draft.content; // undefined
draft.messages[0]?.status; // 404
```

Reads and writes return a result with `content` and `messages`. That something doesn't exist is a normal result, not an exception.

## 5. Publish and read

```ts
await clusters.write((batch) => {
  batch.place.publish('lotr/shire');
  batch.character.publish('lotr/frodo');
  batch.character.publish('lotr/sam');
});

const { content: sam } = await clusters.character.read('lotr/sam', {
  select: {
    job: true,
    article: true,
    livesIn: { label: true },
    friends: { job: true },
  },
});

sam?.head.version; // [0, 1]
sam?.fields.article?.title; // 'Sam'
sam?.fields.livesIn?.fields.label; // 'The Shire'
sam?.fields.friends?.[0]?.fields.job; // 'ring-bearer'
```

You get what you select, and nothing else. For a link, the selection says what to read of the linked cluster. Try `sam?.fields.portrait` in your editor: TypeScript reports an error, because you didn't select it.

The link also works from the other side:

```ts
const { content: shire } = await clusters.place.read('lotr/shire', { select: { residents: { job: true } } });
shire?.fields.residents?.map(({ id }) => id.name); // ['frodo', 'sam']
```

## 6. Edit without anybody noticing

```ts
await clusters.character.save('lotr/sam', { job: 'mayor' });

const current = await clusters.character.read('lotr/sam', { select: { job: true } });
current.content?.fields.job; // 'gardener'

const recent = await clusters.character.read('lotr/sam', { select: { job: true }, version: 'recent' });
recent.content?.fields.job; // 'mayor'
```

`save` changes only the fields you pass. `version: 'recent'` is the view for editors. Before you publish, you can ask what would change:

```ts
const { content: changes } = await clusters.character.changes('lotr/sam');
changes; // [{ field: 'job', stage: 'draft', complete: true }]

await clusters.character.publish('lotr/sam');
```

## 7. Go back in time

```ts
const { content: versions } = await clusters.character.versions('lotr/sam');
versions?.map(({ version }) => version); // [[0, 1], [0, 2]]

const old = await clusters.character.read('lotr/sam', { select: { job: true }, version: [0, 1] });
old.content?.fields.job; // 'gardener'
```

## 8. Add a language

```ts
await clusters.character.save(
  'lotr/sam',
  { article: { title: 'Sam', text: 'Sam kümmert sich um den Garten von Beutelsend.' } },
  { locale: 'de-DE' },
);
await clusters.character.publish('lotr/sam');

const german = await clusters.character.read('lotr/sam', { select: { article: true }, locale: 'de-DE' });
german.content?.locale; // 'de-DE'
german.content?.fields.article?.text; // 'Sam kümmert sich um den Garten von Beutelsend.'
```

The English article is still there. Properties and links have no language, so they are the same in both.

## 9. Find clusters

```ts
const { content: found } = await clusters.character.find({ livesIn: 'lotr/shire' }, { select: { job: true } });
found?.map(({ head }) => head.id.name); // ['frodo', 'sam']
```

You can search by links, and by properties with `indexed: true`.

## 10. Keep it on disk

So far, everything is gone when the process ends. A folder is enough to keep properties and files:

```ts
import { diskModule } from 'olo-cluster/disk';

const Photo = defineCluster({
  name: 'photo',
  id: StoryId,
  storeBy: ['story', 'name'],
  fields: { year: property(z.number()), file: asset({ types: ['image/png'] }) },
});

const album = createClusters({
  definitions: [Photo],
  locales: AppLocale,
  modules: [diskModule({ directory: 'data' })],
});
await album.setup();

await album.photo.create('lotr/party', { year: 3001, file: new Blob(['…'], { type: 'image/png' }) });
await album.photo.publish('lotr/party');

const { content: photo } = await album.photo.read('lotr/party', { select: { file: true } });
photo?.fields.file?.type; // 'image/png'
const stream = await photo?.fields.file?.open(); // a ReadableStream
```

Look into the folder `data`: there is a folder for each cluster, and the names of the files tell their version and times.

This app has no links and no texts, because a disk can't hold them. For the whole encyclopedia, you need Neo4j for the links and MongoDB for the articles. The definitions and all calls above stay the same, and only `modules` changes. [Databases](./databases.md) shows how to start both on your computer.

## Where to go next

- [Core concepts](./core-concepts.md) explains what happened here, and what happens if a publish is interrupted.
- [Defining clusters](./defining-clusters.md) has all options of the fields.
- [Recipes](./recipes.md) shows an editor API, relations with data of their own, and trees.
