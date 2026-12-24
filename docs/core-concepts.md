# Core concepts

This guide explains the ideas behind `olo-cluster`. You don't need it to start, but it helps you to decide whether the package fits, and to predict what it does.

## Clusters

A **cluster** is one thing: a character, a place, a painting. Its parts belong in different databases. The links belong in a graph, the long text in a document store, the portrait on disk. Your app shouldn't have to care, so it reads and writes the cluster as a whole.

```text
           your app            definitions: which fields does a character have?
              │
         olo-cluster           takes clusters apart and puts them together,
              │                languages, drafts, versions, order of writes
   ┌──────────┼──────────┐
 cypher    mongodb      disk   one module for each kind of storage
   │          │          │
 Neo4j     MongoDB     files
```

A definition never names a database. The kind of the field decides, together with the modules that your app has.

## The life of a value

Drafts and history work on every single value: a property, one link, the text in one language, one file.

| Stage | Meaning |
| --- | --- |
| `draft` | Saved, but not published. Only editors see it. |
| `public` | Part of the current version |
| `deprecated` | Still public, but it disappears with the next publish |
| `removed` | Part of an old version. It keeps the times from when to when it was public. |

You save a new job for Sam. The old one stays public, and the new one is a draft next to it. When you publish, the draft becomes public, and the old value becomes `removed` with its times. Nothing that was ever published is overwritten.

A whole cluster has the same four stages. If you remove Sam, he and all his values are `deprecated`, and the next publish makes them `removed`. Until then, you can change your mind with `discard`.

You rarely see these stages yourself. You choose a view when you read:

| `version` | Shows |
| --- | --- |
| `'current'`, the default | What visitors see |
| `'recent'` | The newest state with all drafts: what editors see |
| `[2, 4]` | Version 2.4 of this cluster |
| `{ at: '2026-03-01T00:00:00Z' }` | What was public at this time |

## Versions belong to a cluster, times to all

Every publish gives a cluster a new version: `0.1`, `0.2`, `0.3`. With `{ major: true }`, the next one is `1.0`.

Sam's version 2.4 has nothing to do with version 2.4 of the Shire. If you read Sam in version 2.4, `olo-cluster` looks up when that version was current, and reads the linked clusters **as they were at that time**. So an old version is a consistent picture, not old text with new links.

Some values don't deserve a history, such as whether a cluster is highlighted. For those, use `versioned: false`. They change at once.

## A link belongs to where it starts

If Sam has the field `livesIn`, the link belongs to Sam. It is saved with him, and appears when *he* is published. The Shire can show its residents with a `reverse` link, but it can't change them.

This rule answers many questions: who has to be published, whose history contains the link, and who has a conflict if two people change it.

Some clusters make no sense alone. "Sam is Frodo's gardener" can be a cluster of its own, with its own text and links to both. It shouldn't outlive Sam. Its links say `dependent: 'source'`, so it is published, removed and purged with him. The other way round, Sam stays if only the relation is removed. For a target that goes along, such as a biography, it is `dependent: 'target'`.

## The home

One of the databases is the **home**. It holds the **head** of each cluster: its id, its stage, and its versions with their times. It is the first of Neo4j, MongoDB and disk that your app has, and it also holds the properties.

The head decides what is current. This makes the next part possible.

## Publishing across databases

Neo4j, MongoDB and a disk share no transaction. Publish a text in one and a link in the other, and a crash in between leaves half a page online. `olo-cluster` avoids that with three steps:

1. **Announce.** The head notes the coming version and its time `T`. Readers notice nothing.
2. **Apply.** Every database publishes its own changes with the time `T`.
3. **Switch.** The head makes the version current.

Every value notes from when to when it is valid. A reader gets the head first, with the time of the current version, and then asks every database for the values that were valid at that time. Before the switch, all of them give the old version. After it, all give the new one.

If the process stops at any point, visitors keep seeing the old version. The next write to the cluster finishes the publish, and so does `clusters.repair()`.

**What isn't covered:** saving drafts to several databases isn't atomic. If one of them fails, the drafts in the others are saved. The result says so with the status 206, and you can simply save again. Only editors can see such a state.

## Languages

- `content` and `asset` can be `localized`. They then have one value per language. Properties and links have none.
- **A read chooses one language for each cluster:** the first one of the request in which the cluster has any of the selected fields. So you don't get a German title with an English text.
- **The result says what is missing.** If the article exists only in English and you asked for German, `missing` names the field and its languages.
- **Linked clusters choose their own language.** A German page can show a place that is described only in English.
- **A publish covers all languages.**

## Results and errors

| What happens | What you get |
| --- | --- |
| It worked | A result with `content`, and a message with a status such as 200 |
| There is no such cluster | A result without `content`, status 404 |
| Somebody else was faster | A result with the status 409. Nothing was saved. |
| A draft is incomplete and can't be published | A result with the status 422, and the path of the field |
| The input is wrong: a bad id, an unknown field, a value that breaks its schema | A `MessageError` before anything is written |
| A database fails | An error. If something was saved already, a result that says what. |

Expected outcomes are data that you can send to your user, and mistakes are exceptions. The messages come from [`olo-message`](https://github.com/seb-luk/olo-message).
