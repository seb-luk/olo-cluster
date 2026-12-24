import type { IdData } from 'olo-id';
import type { z } from 'zod';
import type { ClusterDefinition, ClusterIdClass } from './define-cluster.js';
import type { AssetField, ContentField, GroupField, LinkField, PropertyField } from './fields.js';
import type { Stage } from './stage.js';
import type { VersionData } from './version.js';

/** The definition with this name. */
type Definition<Clusters extends ClusterDefinition, Name extends string> = Extract<Clusters, { readonly name: Name }>;

/** The fields of the definition with this name. */
type FieldsOf<Clusters extends ClusterDefinition, Name extends string> = Definition<Clusters, Name>['fields'];

/** The names of all definitions in a union. */
export type ClusterName<Clusters extends ClusterDefinition> = Clusters['name'];

/** The plain id of the cluster with this name. */
export type ClusterId<Clusters extends ClusterDefinition, Name extends string> = IdData<
  Definition<Clusters, Name>['id']
>;

/** An id as it can be passed in: plain, as an instance, or in its text form. */
export type ClusterIdInput<Clusters extends ClusterDefinition, Name extends string> =
  | ClusterId<Clusters, Name>
  | InstanceType<Definition<Clusters, Name>['id'] & ClusterIdClass>
  | string;

/** Several values, any of which may match. */
type OneOf<Value> = Value | { readonly in: readonly Value[] };

// Assets

/** An asset in a result. Its content is read only when it is opened. */
export interface AssetData {
  /** The media type. */
  readonly type: string;
  /** The size in bytes. */
  readonly size: number;
  open(): Promise<ReadableStream<Uint8Array>>;
}

/** An asset on its way to a module. */
export interface AssetSource {
  /** The media type. */
  readonly type: string;
  open(): ReadableStream<Uint8Array>;
}

/** An asset to save: a `Blob` with a type, or a stream with its media type. */
export type AssetInput = Blob | { readonly type: string; readonly stream: ReadableStream<Uint8Array> };

// Selecting

/** The names of all fields, also if there are several definitions. `keyof` would give only the shared ones. */
type NameIn<Fields> = Fields extends unknown ? keyof Fields : never;

/** The field with this name, from each definition that has it. */
type FieldIn<Fields, Key> = Fields extends unknown ? (Key extends keyof Fields ? Fields[Key] : never) : never;

/** The paths of all links among these fields, such as `metaData.authors`. */
type LinkPathIn<Fields> = Fields extends unknown
  ? {
      [Key in keyof Fields & string]: Fields[Key] extends LinkField
        ? Key
        : Fields[Key] extends GroupField<infer Inner>
          ? `${Key}.${LinkPathIn<Inner>}`
          : never;
    }[keyof Fields & string]
  : never;

/** The field with this path, from each definition that has it. */
type FieldAt<Fields, Path extends string> = Path extends `${infer Name}.${infer Inner}`
  ? FieldIn<Fields, Name> extends infer Group
    ? Group extends GroupField<infer InnerFields>
      ? FieldIn<InnerFields, Inner>
      : never
    : never
  : FieldIn<Fields, Path>;

/** How often to follow a link: `{ $steps: 3 }` also reads the targets of the targets, and theirs. */
type Steps<Clusters extends ClusterDefinition> =
  | { readonly $steps?: number; readonly $follow?: undefined }
  | {
      readonly $steps: number;
      /**
       * The links to follow after the first step, by their paths. Without it, it is always the same link.
       * Each target in `next` then names the link that led to it in `via`.
       */
      readonly $follow: readonly LinkPathIn<Clusters['fields']>[];
    };

type SelectionOf<Clusters extends ClusterDefinition, Field> =
  Field extends GroupField<infer Fields>
    ? true | { readonly [Key in keyof Fields]?: SelectionOf<Clusters, Fields[Key]> }
    : Field extends LinkField<infer To>
      ? true | (ClusterSelection<Clusters, To> & Steps<Clusters>)
      : true;

/**
 * Which fields of a cluster to read. `true` reads a whole group, or only the ids behind a link.
 *
 * If a link has several kinds of targets, each target returns those of the selected fields that it has.
 *
 * @example
 * type AppClusters = typeof EntityCluster | typeof UniverseCluster;
 * const selection: ClusterSelection<AppClusters, 'entity'> = { metaData: { text: true }, universe: { label: true } };
 */
export type ClusterSelection<Clusters extends ClusterDefinition, Name extends ClusterName<Clusters>> = {
  readonly [Key in NameIn<FieldsOf<Clusters, Name>>]?: SelectionOf<Clusters, FieldIn<FieldsOf<Clusters, Name>, Key>>;
};

// Results

type PropertiesOf<Properties> = Properties extends z.ZodType ? { readonly properties: z.output<Properties> } : unknown;

/** A field that exists only in other locales than the one that was chosen. */
export interface MissingField {
  /** The path of the field, such as `metaData.text`. */
  readonly field: string;
  readonly locales: readonly string[];
}

/** A field that a cluster has a value for, whether it was selected or not. */
export interface AvailableField {
  /** The path of the field, such as `metaData.text`. */
  readonly field: string;
  /** The locales it exists in. Only if the field is localized. */
  readonly locales?: readonly string[];
}

/** What was read of a cluster. */
interface ReadFields<Clusters extends ClusterDefinition, Name extends string, Selection> {
  /** The locale of all localized fields, or `undefined` if none was found. Each linked cluster has its own. */
  readonly locale?: string;
  readonly fields: ClusterFields<Clusters, Name, Selection>;
  readonly missing: readonly MissingField[];
  /** All fields with a value, in the order of the definition. Only with the option `available`. */
  readonly available?: readonly AvailableField[];
  /** For a later save of this cluster. Only if the version is `recent`. */
  readonly stamp?: ClusterStamp;
}

/** The state of a cluster in a result. */
export interface ClusterHead<Id = unknown> {
  readonly cluster: string;
  readonly id: Id;
  readonly stage: Stage;
  /** The version that was read, or the current one if unpublished changes are included. */
  readonly version?: VersionData;
  /** When this version was published, as an ISO time. */
  readonly published?: string;
  /** When the cluster was removed, as an ISO time. */
  readonly removed?: string;
}

/**
 * The state of what was read. Pass it to `save` to make sure that nobody else has changed it since.
 * What is inside can change.
 */
export type ClusterStamp = Readonly<Record<string, string>>;

/** A cluster as `read` returns it. */
export interface ClusterContent<Clusters extends ClusterDefinition, Name extends string, Selection>
  extends ReadFields<Clusters, Name, Selection> {
  readonly head: ClusterHead<ClusterId<Clusters, Name>>;
}

/** The targets of one of several links to follow. */
type FollowedCluster<Clusters extends ClusterDefinition, Path extends string, Selection> = Path extends string
  ? FieldAt<Clusters['fields'], Path> extends infer Field
    ? Field extends LinkField<infer To, boolean, infer Properties>
      ? LinkedCluster<Clusters, To, Selection, Properties> & { readonly via: Path }
      : never
    : never
  : never;

/** The targets of the next step, for a link that is followed over several. */
type NextOf<Clusters extends ClusterDefinition, To extends string, Selection, Properties> = Selection extends {
  readonly $follow: readonly (infer Path extends string)[];
}
  ? { readonly next?: readonly FollowedCluster<Clusters, Path, Selection>[] }
  : Selection extends { readonly $steps: number }
    ? { readonly next?: readonly LinkedCluster<Clusters, To, Selection, Properties>[] }
    : unknown;

/** The target of a link in a result. It has `fields` only if some were selected. */
export type LinkedCluster<
  Clusters extends ClusterDefinition,
  To extends string,
  Selection = true,
  Properties = undefined,
  AllTargets extends string = To,
> = To extends string
  ? { readonly cluster: To; readonly id: ClusterId<Clusters, To> } & PropertiesOf<Properties> &
      (Selection extends true
        ? unknown
        : ReadFields<Clusters, To, Selection> & NextOf<Clusters, AllTargets, Selection, Properties>)
  : never;

type OutputOf<Clusters extends ClusterDefinition, Field, Selection> =
  Field extends PropertyField<infer Schema>
    ? z.output<Schema>
    : Field extends ContentField<infer Schema>
      ? z.output<Schema>
      : Field extends AssetField
        ? AssetData
        : Field extends LinkField<infer To, infer Many, infer Properties>
          ? Many extends true
            ? readonly LinkedCluster<Clusters, To, Selection, Properties>[]
            : LinkedCluster<Clusters, To, Selection, Properties>
          : Field extends GroupField<infer Fields>
            ? {
                readonly [Key in Selection extends true ? keyof Fields : keyof Fields & keyof Selection]?: OutputOf<
                  Clusters,
                  Fields[Key],
                  Selection extends true ? true : Selection[Key & keyof Selection]
                >;
              }
            : never;

/**
 * The fields that a read with this selection returns.
 *
 * All are optional, because a value may be missing in the chosen language, or not be saved yet.
 */
export type ClusterFields<Clusters extends ClusterDefinition, Name extends string, Selection> = {
  readonly [Key in keyof Selection & keyof FieldsOf<Clusters, Name>]?: OutputOf<
    Clusters,
    FieldsOf<Clusters, Name>[Key],
    Selection[Key]
  >;
};

// Saving

type IsUnion<T, All = T> = T extends unknown ? ([All] extends [T] ? false : true) : never;

type NamedTarget<Clusters extends ClusterDefinition, To extends string, Properties> = To extends string
  ? {
      readonly cluster: To;
      readonly id: ClusterIdInput<Clusters, To>;
    } & (Properties extends z.ZodType ? { readonly properties?: z.input<Properties> } : unknown)
  : never;

/**
 * The target of a link to save: `{ cluster, id }`, with the properties of the link if it has any.
 * If the link has only one kind of target, its id is enough.
 */
export type LinkTarget<Clusters extends ClusterDefinition, To extends string, Properties = undefined> =
  | NamedTarget<Clusters, To, Properties>
  | (true extends IsUnion<To> ? never : ClusterIdInput<Clusters, To>);

/** What to do with a list of links: replace it, or add and remove single ones. */
type LinksInput<Target> = readonly Target[] | { readonly add?: readonly Target[]; readonly remove?: readonly Target[] };

type InputOf<Clusters extends ClusterDefinition, Field> =
  Field extends PropertyField<infer Schema>
    ? z.input<Schema> | null
    : Field extends ContentField<infer Schema>
      ? z.input<Schema> | null
      : Field extends AssetField
        ? AssetInput | null
        : Field extends LinkField<infer To, infer Many, infer Properties, infer Reverse>
          ? Reverse extends true
            ? Many extends true
              ? { readonly remove: readonly LinkTarget<Clusters, To>[] }
              : never
            :
                | (Many extends true
                    ? LinksInput<LinkTarget<Clusters, To, Properties>>
                    : LinkTarget<Clusters, To, Properties>)
                | null
          : Field extends GroupField<infer Fields>
            ? InputFields<Clusters, Fields>
            : never;

type InputFields<Clusters extends ClusterDefinition, Fields> = {
  readonly [Key in keyof Fields as [InputOf<Clusters, Fields[Key]>] extends [never] ? never : Key]?: InputOf<
    Clusters,
    Fields[Key]
  >;
};

/**
 * The fields to create or save. `null` removes a value, and fields that are left out stay as they are.
 * A reverse link is saved with the cluster it starts from. Only if that one is dependent, it can be taken out here:
 * `{ relations: { remove: ['lotr/friendship'] } }`.
 */
export type ClusterInput<Clusters extends ClusterDefinition, Name extends ClusterName<Clusters>> = InputFields<
  Clusters,
  FieldsOf<Clusters, Name>
>;

// Finding

/** A property that holds a list matches if one of its items does. */
type ItemOf<Value> = Value extends readonly (infer Item)[] ? Item : Value;

type FilterOf<Clusters extends ClusterDefinition, Field> =
  Field extends PropertyField<infer Schema, infer Indexed>
    ? Indexed extends true
      ? OneOf<ItemOf<z.output<Schema>>>
      : never
    : Field extends LinkField<infer To>
      ? OneOf<LinkTarget<Clusters, To>>
      : Field extends GroupField<infer Fields>
        ? FilterFields<Clusters, Fields>
        : never;

type FilterFields<Clusters extends ClusterDefinition, Fields> = {
  readonly [Key in keyof Fields as [FilterOf<Clusters, Fields[Key]>] extends [never] ? never : Key]?: FilterOf<
    Clusters,
    Fields[Key]
  >;
};

/** What to look for: indexed properties and links. All conditions have to match. */
export type ClusterFilter<Clusters extends ClusterDefinition, Name extends ClusterName<Clusters>> = FilterFields<
  Clusters,
  FieldsOf<Clusters, Name>
>;
