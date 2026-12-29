# Writing and publishing

The examples use the clusters of [Getting started](./getting-started.md).

## Create and save

```ts
await clusters.character.create('lotr/pippin', { job: 'guard' });
await clusters.character.save(
  'lotr/pippin',
  { article: { title: 'Pippin', text: 'Pippin serves in Gondor.' } },
  { locale: 'en-GB' },
);
```

- **Both make drafts.** `create` fails if the id is taken, `save` if there is no such cluster.
- **Fields that you leave out stay as they are.**
- **`null` removes a value.** It stays public until the next publish.
- **Saving the public value again** drops the draft, so nothing is left to publish.
- **Localized fields need a `locale`.**

### Links

```ts
await clusters.character.save('lotr/pippin', { friends: ['lotr/sam', 'lotr/frodo'] }); // the whole list
await clusters.character.save('lotr/pippin', { friends: { remove: ['lotr/sam'] } }); // a single one
await clusters.character.save('lotr/pippin', { friends: { add: ['lotr/sam'] } });
```

If a link has properties or several kinds of targets, use the long form: `{ cluster: 'character', id: 'lotr/sam', properties: { since: 3018 } }`. All targets have to exist.

### Files

```ts
const picture = new Blob(['…'], { type: 'image/png' });
await clusters.character.save('lotr/pippin', { portrait: picture });
```

For large files, pass a stream with its media type: `{ type: 'image/png', stream }`.

## Publish

```ts
await clusters.character.publish('lotr/pippin'); // 0.1
await clusters.character.publish('lotr/pippin', { major: true }); // 1.0
```

- **It publishes all changes of the cluster, in all languages.**
- **It is refused with the status 422** if a draft doesn't pass its `publish` schema. The messages name the fields.
- **Without changes, it does nothing,** except for a major version.
- **Linked clusters aren't published with it,** except for [dependent ones](./defining-clusters.md#dependent-clusters).
- **A cluster that is going to be removed is removed now.** See the next section.

A version can note who published it. Pass any text, preferably an id, because it stays in the history:

```ts
await clusters.character.save('lotr/pippin', { job: 'soldier' });
await clusters.character.publish('lotr/pippin', { by: 'person:merry' });

const { content: versions } = await clusters.character.versions('lotr/pippin');
versions?.at(-1)?.by; // 'person:merry'
```

## Take something back

| Call | What it does | Can it be undone? |
| --- | --- | --- |
| `discard(id)` | Drops everything that isn't published: drafts, and also a removal | No, the drafts are gone |
| `remove(id)` | Removes the cluster with the next publish. Editors don't see it any more, but visitors still do. Its drafts are deleted. | Yes, with `discard`, but the drafts are gone |
| `remove(id, { publish: true })` | Removes it at once. Old versions can still be read, and the id stays taken. | No, but the history is kept |
| `purge(id)` | Deletes the cluster with its history from all databases, for example for a request under data protection law | **No** |

```ts
await clusters.character.remove('lotr/pippin'); // visitors still see him
await clusters.character.discard('lotr/pippin'); // changed my mind
await clusters.character.remove('lotr/pippin');
await clusters.character.publish('lotr/pippin', { by: 'person:merry' }); // now he is gone
```

- **A cluster follows the same rules as a single value.** `head(id)` shows its stage: `deprecated` until the publish, and `removed` after it.
- **You can't save a cluster that is going to be removed.** Discard the removal first.
- **The removal is the last version.** `versions(id)` marks it with `removed: true`, and there is nothing to read in it.
- **If a cluster was never published, `remove` deletes it at once.**
- **All of this also applies to [dependent clusters](./defining-clusters.md#dependent-clusters).**

## Write several clusters together

```ts
await clusters.write((batch) => {
  const rivendell = batch.place.create({ story: 'lotr', name: 'rivendell' }, { label: 'Rivendell' });
  batch.character.create('lotr/elrond', { livesIn: rivendell });
  batch.place.publish(rivendell);
  batch.character.publish('lotr/elrond');
});
```

- **The order doesn't matter for links.** All new ids are reserved first, then everything is saved, and at the end everything is published.
- **If a save fails, nothing is published.** Drafts that were already saved stay.
- **All clusters of a batch become visible at the same moment** with Neo4j, with disk, or with MongoDB as a replica set. With a single MongoDB server, they follow one after the other.

## Conflicts

Two editors open the same article. Both save. Without protection, the first one loses their work. With a **stamp**, the second save is refused:

```ts
const { content: opened } = await clusters.character.read('lotr/pippin', {
  select: { job: true },
  version: 'recent',
});

await clusters.character.save('lotr/pippin', { job: 'thain' }); // somebody else

const late = await clusters.character.save('lotr/pippin', { job: 'cook' }, { stamp: opened?.stamp });
late.messages[0]?.status; // 409
```

- **A stamp covers single values.** Two people can edit the German and the English article, or the job and the friends, at the same time.
- **If one field has a conflict, nothing of this save is kept.** The same is true for several saves with `clusters.write`: all stamps are checked before the first save.
- **Linked clusters have a stamp too,** if you selected fields of them. Use it to save them.
- **After saving, read again** to get a new stamp.
- **Without a stamp, the last save wins.**

## Give a cluster another id

An id is fixed while your app runs. For maintenance, you can still change it. **Stop everything that uses the databases first,** because a reader could otherwise find half of the cluster under each id.

```ts
const result = await clusters.character.changeId('lotr/pippin', 'shire/pippin');
Result.isSuccess(result); // false if the new id is taken, or if the cluster has files on disk
```

- **Drafts, versions and links go along.** Whatever links to the cluster still does.
- **It needs Neo4j.**
- **If it is interrupted, call it again.**
- **Contents that name the old id stay as they are.** Change them with `rewrite`, which passes every stored value of a field through a function, in all clusters of the kind. It includes drafts and old versions, and makes no new version:

```ts
await clusters.character.rewrite('article', (article) => replaceLinks(article, 'lotr/pippin', 'shire/pippin'));
```

`rewrite` doesn't check the result, so test your function before. Make a backup first.

## Read the result

```ts
import { Result } from 'olo-message';

const saved = await clusters.character.save('lotr/pippin', { job: 'knight' });
Result.isSuccess(saved); // true
saved.content?.map(({ type, fields }) => [type, fields]); // [['saved', [{ field: 'job' }]]]
```

`content` lists what was changed: the cluster, its id, `type` (`created`, `saved`, `discarded`, `deprecated`, `published`, `removed`, `purged`), the fields with their languages, and the new version. It includes dependent clusters.

| Status | Message | Meaning |
| --- | --- | --- |
| 409 | `contentManagement_idUnavailable` | `create` with an id that is taken, also by a removed cluster |
| 404 | `common_notFound` | There is no such cluster |
| 409 | `cluster_conflict` | Somebody else has changed it. Read it again. |
| 409 | `cluster_deprecated` | The cluster is going to be removed. Discard that before you save. |
| 422 | `cluster_incomplete` | A draft can't be published yet |
| 206 | `contentManagement_partialContentSaved` | One of the databases failed. Save again. |

The package exports the messages it adds as `clusterMessages`, with English and German texts in `clusterPhrases`.

**Wrong input throws a `MessageError`** before anything is written, with a message for each wrong field.

## After a crash

An interrupted publish never shows half a version. The next write to the cluster finishes it. To finish all of them, call this when your app starts, or from time to time:

```ts
await clusters.repair(); // the number of clusters it has finished
```

It also deletes temporary files that a stopped process has left on disk.
