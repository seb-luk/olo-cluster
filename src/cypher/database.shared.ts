import { createNeo4jClient, type Neo4jClient } from 'olo-neo4j-client';

// See compose.yaml in the root of the monorepo for the database.
const { NEO4J_TEST_URL: url, NEO4J_TEST_PASSWORD: password = 'olo-test-only', CI } = process.env;
if (!url) {
  if (CI) {
    throw new Error('NEO4J_TEST_URL is missing. These specs must not be skipped in CI.');
  }
  console.warn('The specs with a database are skipped. Set NEO4J_TEST_URL to run them.');
}

export const testPassword = password;

export const hasDatabase = url !== undefined && url !== '';

export const createTestClient = (): Neo4jClient => createNeo4jClient({ url: url as string, user: 'neo4j', password });

/** Deletes everything these specs create. The database holds only test data. */
export const clearDatabase = async (client: Neo4jClient): Promise<void> => {
  await client.run('MATCH (n:Cluster|Draft|Recording) DETACH DELETE n');
};
