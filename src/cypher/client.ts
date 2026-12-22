/** The rows of a result: the returned values by the names of their columns. */
export type CypherRow = Readonly<Record<string, unknown>>;

/** Runs one statement and returns its rows. */
export type CypherRun = (statement: string, parameters?: Readonly<Record<string, unknown>>) => Promise<CypherRow[]>;

/**
 * Locks clusters until the transaction ends. Whatever depends on the lock has to be read by a later statement, because
 * a statement may read a value before it waits for a lock.
 */
export const lockClusters = async (run: CypherRun, keys: Iterable<string>): Promise<void> => {
  // Always in the same order, so that two transactions don't wait for each other.
  const sorted = [...new Set(keys)].sort();
  if (sorted.length > 0) {
    await run('UNWIND $keys AS key MATCH (n:Cluster {_key: key}) SET n._lock = true', { keys: sorted });
  }
};

/** What the module needs from a database client. `olo-neo4j-client` fits it. */
export interface CypherClient {
  readonly run: CypherRun;
  /** Runs several statements together. `work` may run again after a temporary problem, such as a deadlock. */
  transaction<T>(work: (run: CypherRun) => Promise<T>): Promise<T>;
}
