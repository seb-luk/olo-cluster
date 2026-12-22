import { describeEntity } from './entity.shared.js';
import { memoryModule } from './memory/index.js';

// The specs of the Cypher module run it again with Neo4j, MongoDB and disk together.
describeEntity('in memory', async () => [memoryModule()]);
