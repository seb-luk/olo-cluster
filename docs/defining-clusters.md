# Defining clusters

A definition says which fields a kind of cluster has. Types, checks and storage follow from it. This guide goes through all fields and options.

```ts
import { asset, content, defineCluster, group, link, property } from 'olo-cluster';
import { defineId } from 'olo-id';
import { z } from 'zod';

class CharacterId extends defineId({ keys: [['id'], ['story', 'name']] }) {}

const Character = defineCluster({
  name: 'character',
  id: CharacterId,
  storeBy: ['story', 'name'],
  fields: {
    job: property(z.string(), { indexed: true }),
    highlighted: property(z.boolean(), { versioned: false }),
    about: group({
      article: content(z.object({ title: z.string(), text: z.string().optional() }), {
        localized: true,
        publish: z.object({ title: z.string(), text: z.string().min(1) }),
      }),
      authors: link('AUTHOR', { to: ['character'], many: true }),
    }),
    friends: link('FRIEND', {
      to: ['character'],
      many: true,
      properties: z.object({ since: z.number().optional() }),
    }),
    portrait: asset({ types: ['image/png', 'image/jpeg'] }),
  },
});
```

## Ids

The id class comes from [`olo-id`](https://github.com/seb-luk/olo-id). An id can have several keys, here a number and the pair of story and name.

- **`storeBy` chooses the key under which all databases keep the data.** Every cluster needs a value for it, so take one that never changes.
- **Every key can be used for reading,** if the cluster has it: `read({ id: 5 })` and `read('lotr/sam')` find the same character.
- **Every key is unique on its own.** A new cluster is refused if another one of its kind has the same values for any of them.
- **Another value is another cluster.** You can't rename `lotr/sam` to `lotr/samwise`.

## Properties

```ts
property(z.enum(['hero', 'villain']), { indexed: true });
property(z.array(z.string()));
```

A text, a number, a boolean, or a list of texts or numbers. TypeScript rejects a schema with other values, such as a `Date`. Store times as numbers or ISO texts.

| Option | Default | Meaning |
| --- | --- | --- |
| `indexed` | `false` | `find` can filter by it |
| `versioned` | `true` | `false` makes changes apply at once, without draft and history. For technical settings, such as whether something is highlighted. |
| `publish` | | A stricter schema that has to pass before publishing |

## Links

```ts
link('FRIEND', { to: ['character'], many: true });
```

The first value is the type of the relationship in the graph: upper-case letters, digits and `_`. Targets are named by the `name` of their definition, so definitions can refer to each other.

| Option | Default | Meaning |
| --- | --- | --- |
| `to` | required | The kinds of clusters that a target can be |
| `many` | `false` | A list of targets. It keeps the order in which it was saved. |
| `sorted` | `true` | `false` for a list whose order doesn't matter, as in a set. No position is stored, so a new order isn't a change, and the targets come back in the order of their keys. |
| `properties` | | A schema for data on the link itself, such as `since` |
| `reverse` | `false` | Shows the links that lead here. It can only be read, with [one exception](#dependent-clusters). |
| `dependent` | | Which end of the link makes no sense without the other: `'target'`, `'source'` or `'both'`. See [below](#dependent-clusters). |
| `together` | Always | A function that decides whether a dependent cluster is published with the other one. See [below](#dependent-clusters). |
| `versioned` | `true` | As for properties |

- **A reverse link** needs exactly one link with the same type in the definition of its targets. `createClusters` checks that.
- **A field has at most one link to the same target.** If you need more, for example two roles of one person in a film, put a list into the properties of the link, or make the role a cluster of its own.

### Dependent clusters

Some clusters make no sense alone. `dependent` names the end of a link that goes along with the other one:

| `dependent` | Meaning | Example |
| --- | --- | --- |
| `'target'` | The target goes along with the cluster that has the link | A character and their biography |
| `'source'` | The cluster that has the link goes along with its targets | A friendship, which links to two characters. If it is removed, they stay. |
| `'both'` | Each end goes along with the other | Two clusters that only make sense together |

- **It goes along with every change:** publish, discard, remove and purge, through all levels.
- **If you take a dependent target out of the field, it is removed** with the next publish. Add it again before that, and it stays.
- **It goes along, whoever else links to it.** Use `dependent` only for what nobody else needs.
- **It can move to another cluster.** Take it out of one and add it to the other in the same batch.
- **It is set where the link starts,** and not on the `reverse` link that shows it.
- **A `reverse` link can remove dependent sources:** `save('lotr/sam', { friendships: { remove: ['lotr/friendship'] } })`.

If somebody else is responsible for the dependent cluster, you may not want to publish their unfinished work. `together` decides that for two clusters:

```ts
biography: link('BIOGRAPHY', {
  to: ['character'],
  dependent: 'target',
  together: (leader, dependent) => leader['universe'] === dependent['universe'],
}),
```

It gets the values of `storeBy` of both. If it returns `false`, the dependent cluster stays as it is when the other one is published or discarded, and when its link is taken out. It is still removed and purged with the other one.

## Contents

```ts
content(z.object({ title: z.string() }), { localized: true });
```

Any JSON value, with the schema you give it.

| Option | Default | Meaning |
| --- | --- | --- |
| `localized` | `false` | One value per language |
| `publish` | | A stricter schema that has to pass before publishing |
| `references` | | Functions that find ids in the content, to keep a link field up to date. See the [recipe](./recipes.md#links-that-follow-a-text). |

With `publish`, editors can save unfinished work, but not publish it. In the example at the top, an article without a text is a valid draft.

## Assets

```ts
asset({ types: ['image/png', 'image/jpeg'], localized: true });
```

A file with one of the media types in `types`. With `localized`, there is one per language, for example for audio.

## Groups

```ts
group({ title: property(z.string()), authors: link('AUTHOR', { to: ['character'], many: true }) });
```

Fields that belong together. You can select a group with one word: `select: { about: true }`. A group can't contain another one, and it stores nothing of its own.

## Rules for names

Names of clusters and fields start with a lower-case letter and contain only ASCII letters and digits. Two kinds of names aren't possible:

- names of methods that every object has, such as `valueOf` or `constructor`
- in an app with Neo4j, parts of the id, such as `story` in the example

> [!WARNING]
> **Names are stored.** If you rename a cluster, a field or a link type, or change `storeBy`, the existing data isn't found any more. There are no migrations yet, so you would have to move it yourself.

You can add new fields at any time. Existing clusters have no value for them until you save one.

`defineCluster` throws a `TypeError` if a definition can't work, and `createClusters` does if the definitions don't fit together or no module can hold a field. So mistakes show up when the app starts.

## Use the types

Links lead to other definitions, so the types take a union of all definitions of your app:

```ts
import type { ClusterFields, ClusterFilter, ClusterInput, ClusterSelection } from 'olo-cluster';

type App = typeof Character;

const selection = { job: true, friends: { job: true } } as const satisfies ClusterSelection<App, 'character'>;
type Row = ClusterFields<App, 'character', typeof selection>;
// { job?: string; friends?: { cluster: 'character'; id: …; properties: …; fields: { job?: string } }[] }

const input: ClusterInput<App, 'character'> = { job: 'gardener', portrait: null };
const filter: ClusterFilter<App, 'character'> = { job: { in: ['gardener', 'mayor'] } };
```

All fields of a result are optional, because a value can be missing in the chosen language, or not be saved yet.

`getFields(Character)` lists the fields with their paths, such as `about.authors`, for example to build a form.
