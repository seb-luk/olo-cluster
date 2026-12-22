/** Fields with JSON values. */
export type Fields = Readonly<Record<string, unknown>>;

/** A stored document. */
export type MongoDocument = Fields & { readonly _id: string | number };

/** A change to one document. */
export type MongoChange =
  | { readonly type: 'insert'; readonly collection: string; readonly document: MongoDocument }
  | {
      readonly type: 'update';
      readonly collection: string;
      readonly filter: Fields;
      readonly set?: Fields;
      readonly unset?: readonly string[];
    }
  | { readonly type: 'delete'; readonly collection: string; readonly filter: Fields };

/** `missing`: no document matches the filter. `taken`: the change would break a unique index. */
export type MongoChangeResult = 'done' | 'missing' | 'taken';

/** What can be done inside and outside of a transaction. */
export interface MongoSteps {
  find(
    collection: string,
    filter: Fields,
    options?: {
      readonly fields?: readonly string[];
      readonly sort?: Readonly<Record<string, 1 | -1>>;
      readonly limit?: number;
    },
  ): Promise<readonly MongoDocument[]>;
  /** Applies the changes in their order. In a transaction, a broken unique index throws an error of the kind `constraint`. */
  write(changes: readonly MongoChange[]): Promise<readonly MongoChangeResult[]>;
}

/** What the module needs from a database client. `olo-mongo-client` fits it. */
export interface MongoClient extends MongoSteps {
  /** Runs several steps together. `work` may run again after a temporary problem, such as a conflict. */
  transaction<T>(work: (steps: MongoSteps) => Promise<T>): Promise<T>;
  supportsTransactions(): Promise<boolean>;
  createIndexes(
    collection: string,
    indexes: readonly {
      readonly name: string;
      readonly fields: Readonly<Record<string, 1 | -1>>;
      readonly unique?: boolean;
      readonly where?: Fields;
    }[],
  ): Promise<void>;
}
