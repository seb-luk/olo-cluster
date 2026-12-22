import { vi } from 'vitest';
import { createMixedModule, createTestDatabase } from './database.shared.js';
import { describeMongodb } from './module.shared.js';

const database = createTestDatabase('single');

// The specs of the engine run again here, with MongoDB for everything that it can hold.
vi.mock('../memory/index.js', async (importOriginal) => {
  const { memoryModule } = await importOriginal<typeof import('../memory/index.js')>();
  return { memoryModule: createMixedModule(memoryModule, database) };
});

describeMongodb('with a single server', database, { hasTransactions: false });
