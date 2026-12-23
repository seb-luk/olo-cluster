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
- **Linked clusters aren't published with it,** except for those of a `dependent` link.

## Take something back

| Call | What it does | Can it be undone? |
| --- | --- | --- |
| `discard(id)` | Drops all drafts. The public version stays. | No, the drafts are gone |
| `remove(id)` | Visitors don't find the cluster any more. Old versions can still be read, and the id stays taken. | The history is kept |
| `purge(id)` | Deletes the cluster with its history from all databases, for example for a request under data protection law | **No** |

`remove` and `purge` also apply to the targets of `dependent` links. If a cluster was never published, `remove` deletes it.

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

## Read the result

```ts
import { Result } from 'olo-message';

const saved = await clusters.character.save('lotr/pippin', { job: 'knight' });
Result.isSuccess(saved); // true
saved.content?.map(({ type, fields }) => [type, fields]); // [['saved', [{ field: 'job' }]]]
```

`content` lists what was changed: the cluster, its id, `type` (`created`, `saved`, `discarded`, `published`, `removed`, `purged`), the fields with their languages, and the new version. It includes dependent clusters.

| Status | Message | Meaning |
| --- | --- | --- |
| 409 | `contentManagement_idUnavailable` | `create` with an id that is taken, also by a removed cluster |
| 404 | `common_notFound` | There is no such cluster |
| 409 | `cluster_conflict` | Somebody else has changed it. Read it again. |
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
