# Databases

A module connects `olo-cluster` to one kind of storage. You pass the ones you need to `createClusters`.

## Which ones do you need?

| Your fields | Modules |
| --- | --- |
| Properties and files, small amounts | Disk |
| Properties and texts, no links | MongoDB |
| Properties and links | Neo4j |
| Links and texts | Neo4j and MongoDB |
| Everything | Neo4j, MongoDB and disk |

`createClusters` throws if no module can hold a field, for example a link without Neo4j.

The first of Neo4j, MongoDB and disk is the **home**. It holds the properties and decides which version is current. **You can't change the home of an app with data:** if you add Neo4j later, the properties are still in MongoDB. `setup()` throws in this case, so nothing is lost silently.

## Try it on your computer

```yaml
# compose.yaml
services:
  neo4j:
    image: neo4j:2026.11-community
    ports: ['127.0.0.1:7687:7687', '127.0.0.1:7474:7474']
    environment:
      NEO4J_AUTH: neo4j/choose-a-password
  mongo:
    image: mongo:9.0
    command: ['--replSet', 'rs0', '--bind_ip_all']
    ports: ['127.0.0.1:27017:27017']
    healthcheck:
      # Starts the replica set on the first run.
      test: mongosh --quiet --eval "try { rs.status().ok } catch { rs.initiate({ _id:'rs0', members:[{ _id:0, host:'localhost:27017' }] }).ok }"
      interval: 5s
```

```ts
import { createClusters } from 'olo-cluster';
import { cypherModule } from 'olo-cluster/cypher';
import { diskModule } from 'olo-cluster/disk';
import { mongodbModule } from 'olo-cluster/mongodb';
import { createMongoClient } from 'olo-mongo-client';
import { createNeo4jClient } from 'olo-neo4j-client';

const neo4j = createNeo4jClient({
  url: 'neo4j://localhost:7687',
  user: 'neo4j',
  password: process.env['NEO4J_PASSWORD'] ?? '',
});
const mongo = createMongoClient({ url: 'mongodb://localhost:27017', database: 'encyclopedia' });

const clusters = createClusters({
  definitions: [Place, Character],
  locales: AppLocale,
  modules: [cypherModule(neo4j), mongodbModule(mongo), diskModule({ directory: 'data' })],
});
await clusters.setup();
```

`setup` creates the collections, indexes and constraints that follow from your definitions. It doesn't create users: see [logins for a real app](#logins-for-a-real-app). When your app stops, call `neo4j.close()` and `mongo.close()`. The recipe [Start, check and stop an app](./recipes.md#start-check-and-stop-an-app) does this for you, and tells your platform when the app is ready.

> [!IMPORTANT]
> Read the databases directly as much as you like, but **change data only through `olo-cluster`**. It keeps drafts, history and revisions next to the values.

## Logins for a real app

The MongoDB above has no login, so use it only on your own computer. **Create the user of your app when you set up the database, not from the app.** Otherwise the app would need the password of an administrator, and whoever breaks into it controls the whole server.

### A user for MongoDB

The app needs only the role `readWrite` on its own database. It covers everything that `olo-cluster` does, including `setup()`.

```js
// create-user.js
db.getSiblingDB('admin').createUser({
  user: 'encyclopedia',
  pwd: process.env.MONGO_APP_PASSWORD,
  roles: [{ role: 'readWrite', db: 'encyclopedia' }],
});
```

The container runs this file once, when its database is still empty:

```yaml
# compose.yaml
services:
  mongo:
    image: mongo:9.0
    # With logins, the servers of a replica set need a common key. This is a single server, so it can be new each time.
    entrypoint:
      - bash
      - -c
      - |
        openssl rand -base64 756 > /etc/mongo.key && chmod 400 /etc/mongo.key && chown mongodb /etc/mongo.key
        exec docker-entrypoint.sh mongod --replSet rs0 --keyFile /etc/mongo.key --bind_ip_all
    ports: ['127.0.0.1:27017:27017']
    environment:
      MONGO_INITDB_ROOT_USERNAME: admin
      MONGO_INITDB_ROOT_PASSWORD: ${MONGO_ADMIN_PASSWORD:?}
      MONGO_APP_PASSWORD: ${MONGO_PASSWORD:?}
    volumes:
      - mongo:/data/db
      - ./create-user.js:/docker-entrypoint-initdb.d/create-user.js:ro
    healthcheck:
      # Starts the replica set on the first run.
      test: mongosh --quiet -u admin -p "$$MONGO_INITDB_ROOT_PASSWORD" --eval "try { rs.status().ok } catch { rs.initiate({ _id:'rs0', members:[{ _id:0, host:'localhost:27017' }] }).ok }"
      interval: 5s
volumes:
  mongo:
```

```ts
const mongo = createMongoClient({
  url: 'mongodb://localhost:27017',
  database: 'encyclopedia',
  user: 'encyclopedia',
  password: process.env['MONGO_PASSWORD'] ?? '',
});
await mongo.verify(); // throws if the login is wrong
```

- **The passwords come from the environment,** or from a file `.env` next to `compose.yaml`. Keep it out of your repository.
- **The app gets only `MONGO_PASSWORD`,** never the one of the administrator.
- **`localhost` is the address that the replica set tells its clients.** If your app runs in a container too, replace it in the health check with the name of the service, `mongo:27017`.
- **If the first start fails,** MongoDB doesn't run the script again. Delete the volume with `docker compose down --volumes`, which also deletes all data in it.
- **For a database that exists already,** run the script once as an administrator, with `mongosh`. With a hosted MongoDB, create the user in its web interface.

### A user for Neo4j

`NEO4J_AUTH` sets the password of the user `neo4j` at the first start. The Community Edition has no roles, so every user can do everything. The Enterprise Edition has roles.

## Neo4j

It holds properties and links, and is always the home. It needs Cypher 25. The Community Edition is enough.

```text
(:Cluster:Character {_key: 'character/lotr/sam', story: 'lotr', name: 'sam', job: 'gardener'})
   ├─[:FRIEND]─▶ (:Cluster:Character)
   ├─[:RECORD]─▶ (:Draft)          values that aren't published yet
   └─[:RECORD]─▶ (:Recording)      an old value, with its times
```

**Published values are on the node itself,** so you can use Cypher, the Neo4j Browser or graph algorithms on them:

```cypher
MATCH (c:Character {_stage: 'public'})-[l:LIVES_IN {_stage: 'public'}]->(p:Place)
RETURN p.label, count(c)
```

- Everything that `olo-cluster` adds has a `_` in its name. Your fields never do.
- **Ask for `_stage: 'public'`,** as above. Otherwise you also get unpublished clusters and links.
- A field in a group needs quotes: `` c.`about.rating` ``.

## MongoDB

It holds contents. Without Neo4j, it is the home and holds the properties too. It needs MongoDB 9.

- The collection `elements` has one document for each value, also for drafts and old ones. `clusters` has the heads, if MongoDB is the home.
- **Use a replica set.** It can consist of a single server, as in the example above. Without one, MongoDB has no transactions, and the clusters of a batch become visible one after the other.
- A document can have at most 16 MB.

## Disk

It holds files. Without a database, it is the home and holds the properties too. It runs only on Node.

```text
data/character/lotr/sam/
  portrait~draft-2.4~1.png                  a draft, based on version 2.4
  portrait~1766400000000~2.png              public since this time
  portrait~1750000000000-1766400000000~4.png  public between these times
  audio@de-DE~1766400000000~2.mp3           with a language
```

- **The state of a file is in its name.** There is no separate index that could get lost, and you can read a backup with your own eyes.
- **Don't rename or delete files yourself.**
- **Several processes can use the same folder.** It has to be on a local disk, or on a network drive with atomic renames.
- **As the home, it suits only small amounts,** because `find` has to read all heads of a kind.
- Call `clusters.repair()` from time to time, to delete what a stopped process has left.

## Memory

`memoryModule()` from `olo-cluster/memory` holds everything and forgets it at the end. It passes the same tests as the other modules, so it suits the tests of your app.

## Write your own module

A module is an object with a few functions: `setup`, `read` and `commit`, and `heads` and `commitHeads` if it can be the home. `move` and `moveHead` are only needed for `changeId`. The types `ClusterModule` and `HomeModule` describe them. A module stores and finds values. It doesn't have to know the rules for drafts and versions, because those are in one place in `olo-cluster`.

The clients are small interfaces too. If you have your own wrapper around a driver, you can pass it instead of `olo-neo4j-client` or `olo-mongo-client`.
