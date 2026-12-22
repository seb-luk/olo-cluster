import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { createMongoClient } from 'olo-mongo-client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createClusters } from '../create-clusters.js';
import { defineCluster } from '../define-cluster.js';
import { content, property } from '../fields.js';
import { createMixedModule, createTestDatabase } from './database.shared.js';
import { mongodbModule } from './index.js';
import { describeMongodb } from './module.shared.js';

const database = createTestDatabase('single');

// The specs of the engine run again here, with MongoDB for everything that it can hold.
vi.mock('../memory/index.js', async (importOriginal) => {
  const { memoryModule } = await importOriginal<typeof import('../memory/index.js')>();
  return { memoryModule: createMixedModule(memoryModule, database) };
});

// The guide about databases says so. It runs first, because the other specs close the connection at their end.
describe.skipIf(!database)('a user of an app', () => {
  it('needs only the role "readWrite"', async () => {
    const { driver, name: prefix } = database as NonNullable<typeof database>;
    const name = `${prefix}-user`;
    const login = { user: name, password: 'olo-test-only' };
    const admin = driver.db('admin');
    const removeUser = () => admin.command({ dropUser: name }).catch(() => undefined);
    await removeUser(); // from a run that was stopped
    await admin.command({ createUser: name, pwd: login.password, roles: [{ role: 'readWrite', db: name }] });
    const client = createMongoClient({ url: process.env['MONGO_SINGLE_TEST_URL'] as string, database: name, ...login });
    try {
      await client.verify();
      class NoteId extends defineId({ keys: [['name']] }) {}
      class AppLocale extends defineLocales(oloteoLocales) {}
      const Note = defineCluster({
        name: 'note',
        id: NoteId,
        storeBy: ['name'],
        fields: { rating: property(z.number(), { indexed: true }), text: content(z.string()) },
      });
      const clusters = createClusters({ definitions: [Note], locales: AppLocale, modules: [mongodbModule(client)] });
      await clusters.setup();
      await clusters.note.create({ name: 'a' }, { rating: 1, text: 'first' });
      await clusters.note.publish({ name: 'a' });
      const { content: note } = await clusters.note.read({ name: 'a' }, { select: { text: true } });
      expect(note?.fields.text).toBe('first');
      expect((await clusters.note.find({ rating: 1 }, { select: {} })).content).toHaveLength(1);
      await clusters.note.purge({ name: 'a' });
      expect((await clusters.note.head({ name: 'a' })).content).toBeUndefined();
    } finally {
      await client.close();
      await removeUser();
      await driver.db(name).dropDatabase();
    }
  });
});

describeMongodb('with a single server', database, { hasTransactions: false });
