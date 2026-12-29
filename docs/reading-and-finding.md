# Reading and finding

The examples use the clusters of [Getting started](./getting-started.md).

## Read one cluster

```ts
const result = await clusters.character.read('lotr/sam', {
  select: { job: true, article: true, livesIn: { label: true } },
  locale: 'de-DE',
  version: 'recent',
});
```

| Option | Default | Meaning |
| --- | --- | --- |
| `select` | nothing | The fields to read. Without it, you get only the head. |
| `locale` | the default of the app | A language, or a list with the best one first |
| `version` | `'current'` | Which state to read |
| `available` | `false` | Also list which fields have a value, see [below](#see-what-else-there-is) |
| `versionFor` | | Read the current version of some clusters, see [below](#hide-the-drafts-of-others) |

The `content` of the result:

| Part | Content |
| --- | --- |
| `head` | The id, the stage, the version, and when it was published |
| `fields` | The values you selected |
| `locale` | The language that was chosen |
| `missing` | Selected fields that exist only in other languages: `[{ field: 'article', locales: ['en-GB'] }]` |
| `available` | Only with the option `available`: all fields with a value |
| `stamp` | Only with `recent`: protects a later save, see [Conflicts](./writing-and-publishing.md#conflicts) |

**If there is no such cluster** in this version, `content` is `undefined` and the message has the status 404. **A wrong id or option** throws a `MessageError`.

## Select

- `true` reads a value, a whole group, or only the ids behind a link.
- An object behind a link says what to read of the linked clusters, as deep as you like.

```ts
const { content: frodo } = await clusters.character.read('lotr/frodo', {
  select: { livesIn: { label: true, residents: { friends: true } } },
});
```

Each linked cluster has `cluster`, `id`, `fields`, `missing`, and `properties` if the link has any. Links to clusters that aren't visible in this version are left out. So a link to an unpublished character doesn't appear on the public page.

`olo-cluster` reads level by level: all friends of all residents are one query, not one for each.

## Follow a link over several steps

For trees and chains, say how far to go:

```ts
const { content: chain } = await clusters.character.read('lotr/sam', {
  select: { friends: { $steps: 3, job: true } },
});
chain?.fields.friends?.[0]?.next; // the friends of this friend
```

- Each target has the targets of the next step in `next`.
- The way ends at a cluster it has already been through, so circles are no problem.
- **To follow several links,** name them: `{ $steps: 3, $follow: ['friends', 'livesIn'] }`. Each target in `next` then says in `via` which link led to it.

## Languages

```ts
const request = AppLocale.request('de-AT,de;q=0.9,en;q=0.5'); // an Accept-Language header
await clusters.character.read('lotr/sam', { select: { article: true }, locale: request });
```

The first language of the request in which the cluster has any of the selected fields wins. Each linked cluster chooses for itself.

## See what else there is

```ts
const { content: sam } = await clusters.character.read('lotr/sam', { select: { job: true }, available: true });
sam?.available; // [{ field: 'job' }, { field: 'article', locales: ['de-DE', 'en-GB'] }]
```

Use it to offer other languages, or to link only to what exists. It lists all fields with a value, also those you didn't select, and the languages they have.

- Linked clusters have it too, if you select more than their ids.
- A link is listed only if it leads to a cluster that is visible in this version.
- Reverse links aren't listed, because they belong to the other clusters. Select them to see if there are any.
- It costs one more query to each database.

## Hide the drafts of others

With `version: 'recent'`, you read the drafts of all linked clusters as well. If the reader may see only some of them, choose the current version for the others:

```ts
await clusters.character.read('lotr/sam', {
  select: { job: true, friends: { job: true } },
  version: 'recent',
  versionFor: ({ id }) => (id['universe'] === 'lotr' ? undefined : 'current'),
});
```

- It is asked for every cluster of the read, also for Sam. `undefined` keeps `version`.
- A draft of Sam can link to a character that was never published. That link stays, with the id and empty fields, so the next save doesn't lose it.
- Only clusters whose drafts are read have a `stamp`.
- `find` doesn't have this option.

## Go back in time

```ts
await clusters.character.read('lotr/sam', { select: { job: true }, version: [0, 1] });
await clusters.character.read('lotr/sam', { select: { job: true }, version: { at: '2026-03-01T00:00:00Z' } });
```

With both, linked clusters are shown as they were then. A version belongs to one cluster, a time to all. So use a time if you want to see your whole site as it was.

## Read several clusters

```ts
const { content: both } = await clusters.character.readMany(['lotr/sam', 'lotr/frodo'], { select: { job: true } });
both?.map((one) => one?.fields.job);
```

The results are in the order of the ids, with `undefined` for a cluster that doesn't exist.

## Ask about the state

| Call | Tells you |
| --- | --- |
| `head(id)` | The id, stage and version, also of drafts, of removed clusters, and of `deprecated` ones, which `recent` doesn't show |
| `heads({ after, limit })` | The same for all clusters of this kind, in the order of their ids. `find` lists only what a reader sees. |
| `versions(id)` | All published versions with their times, and who published them if the app has said so. The last one of a removed cluster is its removal. |
| `changes(id)` | What isn't published yet, in which languages, and whether it is complete |

## Files

An asset comes as a description. The file is only opened when you ask for it:

```ts
const { content: withPortrait } = await clusters.character.read('lotr/sam', { select: { portrait: true } });
const portrait = withPortrait?.fields.portrait;

if (portrait) {
  const response = new Response(await portrait.open(), {
    headers: { 'Content-Type': portrait.type, 'Content-Length': String(portrait.size) },
  });
}
```

## Find clusters

```ts
const { content: residents } = await clusters.character.find(
  { livesIn: 'lotr/shire', job: { in: ['gardener', 'mayor'] } },
  { select: { article: true }, limit: 20 },
);
```

- **All conditions have to match.** `{ in: [...] }` takes any of several values, and `{}` finds all clusters of the kind.
- **You can filter by links, and by properties with `indexed: true`.** If a property holds a list, one item has to match.
- **It also works for old states:** pass `version: 'recent'` or `{ at: … }`. The number of a version isn't possible, because it belongs to one cluster.
- **There is no sorting** by a field, and no full-text search. For these, use a search index, see the [recipe](./recipes.md#keep-a-search-index-up-to-date).

For the next page, pass the id of the last result:

```ts
const last = residents?.at(-1);
if (last) {
  await clusters.character.find({ livesIn: 'lotr/shire' }, { limit: 20, after: last.head.id });
}
```
