import type { ClusterDefinition } from './define-cluster.js';
import type { ClusterRef, Element, ElementChange } from './element.js';
import type { FieldKind } from './fields.js';
import type { Stage } from './stage.js';
import type { VersionData } from './version.js';

/**
 * - `latest`: all that aren't removed, which are drafts and published values
 * - `{ at }`: those that were valid at this time, in milliseconds
 * - `all`: also those of earlier versions
 */
export type QueryState = 'latest' | 'all' | { readonly at: number };

/** Which elements to read. Each cluster has its own time, because each has its own current version. */
export type ElementQuery =
  | {
      /** The elements of this cluster. */
      readonly from: ClusterRef;
      /** The paths of the fields. All fields if it is left out. */
      readonly fields?: readonly string[];
      /** The locales whose values are needed. Elements in other locales come without their value. */
      readonly locales?: readonly string[];
      readonly state: QueryState;
    }
  | {
      /** The links that point to this cluster. */
      readonly to: ClusterRef;
      /** The kind of clusters they come from, and their field. */
      readonly cluster: string;
      readonly field: string;
      readonly state: QueryState;
    };

/** A version with the time it was published, in milliseconds. */
export interface PublishedVersion {
  readonly version: VersionData;
  readonly published: number;
  /** Who published it. Only the app knows what it means. */
  readonly by?: string;
}

/** The part of a head that can change. */
export interface HeadState {
  /** `draft` before the first publish, then `public`, `deprecated` if it is going to be removed, and `removed`. */
  readonly stage: Stage;
  /** All finished versions. The last one is the current version, or the removal if the cluster is removed. */
  readonly versions: readonly PublishedVersion[];
  /**
   * A version that is being published. Readers don't see it until it is one of the `versions`. If the cluster is
   * deprecated, it is the removal.
   */
  readonly publishing?: PublishedVersion;
  /** Whether the cluster is being deleted with its history. */
  readonly purging?: boolean;
}

/** A new head, before it is stored. */
export interface NewHead extends ClusterRef, HeadState {
  /** The complete plain id. */
  readonly id: unknown;
}

/** The record of a cluster in its home store. It decides which version is current. */
export interface Head extends NewHead {
  /** Changes with every change to the head. */
  readonly revision: number;
}

/** What clusters have to fulfil to be found. */
export type FindCondition =
  /** A property with one of these values. If it is a list, one of its items has to match. */
  | { readonly type: 'property'; readonly field: string; readonly values: readonly (string | number | boolean)[] }
  /** A link that starts at the cluster and leads to one of these. */
  | { readonly type: 'link'; readonly field: string; readonly targets: readonly ClusterRef[] }
  /** The cluster is one of these. */
  | { readonly type: 'place'; readonly refs: readonly ClusterRef[] };

/**
 * Which clusters to look for. All conditions have to match in the state that `view` asks for.
 *
 * A module may return more heads than those that match, because the engine checks them again, but it must not miss
 * any. They are in an order that is always the same, and that doesn't change when others are added. Without conditions,
 * it returns all heads of the kind, also those of removed clusters.
 */
export interface FindQuery {
  readonly cluster: string;
  readonly where: readonly FindCondition[];
  readonly view: 'current' | 'recent' | { readonly at: number };
  /** Starts behind this place. */
  readonly after?: ClusterRef;
  readonly limit?: number;
}

/** Which heads to read: by id, by the place where they are stored, by conditions, or those with an unfinished publish or purge. */
export type HeadQuery =
  | { readonly cluster: string /** Plain ids, by any of their keys. */; readonly ids: readonly unknown[] }
  | { readonly refs: readonly ClusterRef[] }
  | { readonly find: FindQuery }
  | { readonly unfinished: true }
  /** One head, if there are any. */
  | { readonly any: true };

/** A change to one head. It is refused if the head has changed since it was read, or if a new id is taken. */
export type HeadChange =
  | { readonly type: 'add'; readonly head: NewHead }
  /** Sets the given parts. `undefined` removes one. */
  | { readonly type: 'update'; readonly head: Head; readonly set: Partial<HeadState> }
  | { readonly type: 'delete'; readonly head: Head };

/** Stores elements in one kind of database. It applies changes, but doesn't know why they are made. */
export interface ClusterModule {
  /** The kinds of fields it can hold. */
  readonly holds: readonly FieldKind[];

  /** Prepares the database for these definitions. Has to be called first, and can be repeated. */
  setup(definitions: readonly ClusterDefinition[]): Promise<void>;

  /** The elements that match any of the queries, each of them once. */
  read(queries: readonly ElementQuery[]): Promise<Element[]>;

  /**
   * Applies each change completely or not at all, in the given order, and returns the refused ones.
   *
   * A change is refused if its element has changed since it was read, or if it adds a second draft or a second
   * public value to a slot.
   *
   * An element of a cluster that has no head may be refused, too, and a link to one.
   *
   * The value of an asset is an `AssetSource` on the way in and an `AssetData` on the way out.
   */
  commit(changes: readonly ElementChange[]): Promise<readonly ElementChange[]>;

  /** Cleans up what a process has left that stopped halfway, such as temporary files. */
  repair?(): Promise<void>;

  /**
   * Stores all elements of a cluster at another place, and all links that lead to it. They count as changed. It is
   * called before `moveHead`, only while nothing else uses the database, and can be repeated after an interruption.
   *
   * A module without it can't take part in `changeId` if it has elements of the cluster.
   */
  move?(from: ClusterRef, to: ClusterRef): Promise<void>;
}

/** A module that can also hold the heads. */
export interface HomeModule extends ClusterModule {
  heads(query: HeadQuery): Promise<Head[]>;

  /** Like `commit`, for heads. If the database has transactions, one refused change stops all of them. */
  commitHeads(changes: readonly HeadChange[]): Promise<readonly HeadChange[]>;

  /**
   * Gives a head another id and place, and keeps everything else. Returns `false` if the head has changed since it was
   * read, or if the id is taken. A home without it doesn't support `changeId`.
   */
  moveHead?(head: Head, to: Pick<NewHead, 'key' | 'id'>): Promise<boolean>;
}
