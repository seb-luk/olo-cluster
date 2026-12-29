import type { JsonValue } from 'olo-platform';
import type { z } from 'zod';

/** A value that a property can have. Dates are stored as ISO text. */
export type PropertyValue = string | number | boolean | readonly string[] | readonly number[];

/** The properties of a link. */
export type LinkProperties = Readonly<Record<string, PropertyValue | undefined>>;

/**
 * The same type if it can be written as JSON, with `never` in place of everything that can't.
 * It keeps interfaces and read-only lists, which `JsonValue` doesn't accept.
 */
export type Json<T> = T extends JsonValue | undefined
  ? T
  : T extends ((...args: never) => unknown) | Date | RegExp | ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>
    ? never
    : T extends object
      ? { [K in keyof T]: Json<T[K]> }
      : never;

/** A field for a text, number, boolean, or a list of texts or numbers. */
export interface PropertyField<Schema extends z.ZodType = z.ZodType, Indexed extends boolean = boolean> {
  readonly kind: 'property';
  readonly schema: Schema;
  /** Whether `find` can filter by the property. */
  readonly indexed: Indexed;
  /** `false` if a change applies at once, without draft and history. */
  readonly versioned: boolean;
  /** What the value has to fulfil before it can be published. */
  readonly publish?: z.ZodType;
}

/**
 * Decides for a dependent cluster whether it is published with the one it depends on. It gets the values under which
 * both are stored, those in `storeBy`, and has to give the same answer every time.
 */
export type Together = (
  leader: Readonly<Record<string, string>>,
  dependent: Readonly<Record<string, string>>,
) => boolean;

/** A field for the ids of other clusters. */
export interface LinkField<
  To extends string = string,
  Many extends boolean = boolean,
  Properties extends z.ZodType | undefined = z.ZodType | undefined,
  Reverse extends boolean = boolean,
> {
  readonly kind: 'link';
  /** The name of the relationship in the graph. */
  readonly type: string;
  /** The names of the definitions that a target may have. */
  readonly to: readonly To[];
  /** Whether the field holds a list of targets. */
  readonly many: Many;
  /** `false` if the order of a list doesn't matter. It isn't stored, and the targets come back by key. */
  readonly sorted?: false;
  /** Whether the field shows links that start at the other cluster. They can only be read. */
  readonly reverse: Reverse;
  /** Which end goes along when the other one is published, discarded, removed or purged. */
  readonly dependent?: DependentEnd;
  /** Whether two clusters are published together. Without it, they always are. */
  readonly together?: Together;
  /** `false` if a change applies at once, without draft and history. */
  readonly versioned: boolean;
  /** The schema for the properties of the link. */
  readonly properties?: Properties;
}

/**
 * The end of a link that goes along with the other one: the `target` with the cluster that has the link, the `source`
 * with the cluster that the link leads to, or `both` with each other.
 */
export type DependentEnd = 'target' | 'source' | 'both';

/** Finds the ids in a content, so that a link field can be kept up to date with them. */
export type FindReferences<Value = never> = (value: Value) => readonly unknown[];

/** A field for a JSON value. */
export interface ContentField<Schema extends z.ZodType = z.ZodType> {
  readonly kind: 'content';
  readonly schema: Schema;
  /** Whether there is one value per locale. */
  readonly localized: boolean;
  /** What the value has to fulfil before it can be published. */
  readonly publish?: z.ZodType;
  /** The paths of link fields, with the function that finds their ids. */
  readonly references: Readonly<Record<string, FindReferences>>;
}

/** A field for a binary file. */
export interface AssetField {
  readonly kind: 'asset';
  /** The media types that are allowed. */
  readonly types: readonly string[];
  /** Whether there is one file per locale. */
  readonly localized: boolean;
}

/** A field with a value. */
export type ValueField = PropertyField | LinkField | ContentField | AssetField;

/** The kind of a field with a value. It decides which stores can hold the field. */
export type FieldKind = ValueField['kind'];

/** Several fields by name. */
export type ValueFields = Readonly<Record<string, ValueField>>;

/** Fields that belong together and can be selected together. */
export interface GroupField<Fields extends ValueFields = ValueFields> {
  readonly kind: 'group';
  readonly fields: Fields;
}

/** Any field of a definition. */
export type ClusterField = ValueField | GroupField;

/**
 * A text, number, boolean, or a list of texts or numbers.
 *
 * @example
 * property(z.enum(['person', 'place']), { indexed: true });
 */
export function property<Schema extends z.ZodType<PropertyValue>, const Indexed extends boolean = false>(
  schema: Schema,
  options: {
    /** Whether `find` can filter by the property. */
    readonly indexed?: Indexed;
    /** `false` makes a change apply at once, without draft and history. For technical settings. */
    readonly versioned?: boolean;
    /** A stricter schema that has to pass before publishing. */
    readonly publish?: z.ZodType;
  } = {},
): PropertyField<Schema, NoInfer<Indexed>> {
  const { indexed = false as Indexed, versioned = true, publish } = options;
  return Object.freeze({ kind: 'property', schema, indexed, versioned, ...(publish && { publish }) });
}

/**
 * The ids of other clusters. Targets are named, so that definitions can refer to each other.
 *
 * @example
 * link('AUTHOR', { to: ['entity'], many: true });
 */
export function link<
  const To extends string,
  const Many extends boolean = false,
  Properties extends z.ZodType<LinkProperties> | undefined = undefined,
  const Reverse extends boolean = false,
>(
  /** The name of the relationship in the graph: upper-case letters, digits and `_`. */
  type: string,
  options: {
    /** The names of the definitions that a target may have. */
    readonly to: readonly To[];
    /** Whether the field holds a list of targets. */
    readonly many?: Many;
    /**
     * `false` if the order of a list doesn't matter, as in a set. It isn't stored, so a new order isn't a change, and
     * the targets come back by key. A list keeps its order by default.
     */
    readonly sorted?: boolean;
    /**
     * Shows the links of this type that start at the targets and lead here. A link belongs to the cluster it starts
     * from, so these can only be read.
     */
    readonly reverse?: Reverse;
    /**
     * Which end of the link makes no sense without the other one. It goes along when the other one is published,
     * discarded, removed or purged. A reverse link can't have it, because it only shows a link.
     */
    readonly dependent?: DependentEnd;
    /**
     * Whether the changes of a dependent cluster are published and discarded with those of the other one. If not, it
     * stays as it is, also if the link to it is taken out. It still goes along when the other one is removed or purged,
     * because it makes no sense alone. By default, it always goes along.
     */
    readonly together?: Together;
    /**
     * `false` makes a change apply at once, without draft and history. For technical links. A reverse link can't have
     * it, because the link it shows decides.
     */
    readonly versioned?: boolean;
    /** The schema for the properties of the link. */
    readonly properties?: Properties;
  },
): LinkField<NoInfer<To>, NoInfer<Many>, NoInfer<Properties>, NoInfer<Reverse>> {
  const {
    to,
    many = false as Many,
    reverse = false as Reverse,
    dependent,
    together,
    versioned = true,
    properties,
  } = options;
  if (options.sorted === false && (!many || reverse)) {
    throw new TypeError(
      `The link "${type}" can't be unsorted, because ${reverse ? 'a reverse link has no order of its own' : 'it has only one target'}.`,
    );
  }
  if (dependent && (reverse || !versioned)) {
    throw new TypeError(
      `The link "${type}" can't be dependent, because it ${reverse ? 'only shows a link from the other side' : 'has no versions'}.`,
    );
  }
  if (together && !dependent) {
    throw new TypeError(`The link "${type}" can't have "together", because neither end is dependent.`);
  }
  return Object.freeze({
    kind: 'link',
    type,
    to: Object.freeze([...to]),
    many,
    reverse,
    versioned,
    ...(options.sorted === false && { sorted: false as const }),
    ...(dependent && { dependent }),
    ...(together && { together }),
    ...(properties && { properties }),
  });
}

/**
 * Any JSON value.
 *
 * @example
 * content(EntityText.schema, { localized: true });
 */
export function content<Schema extends z.ZodType>(
  schema: Schema & (z.output<Schema> extends Json<z.output<Schema>> ? unknown : 'The schema has to give JSON'),
  options: {
    /** Whether there is one value per locale. */
    readonly localized?: boolean;
    /** A stricter schema that has to pass before publishing. */
    readonly publish?: z.ZodType;
    /** Functions that find the ids in the content, by the path of the link field to keep up to date with them. */
    readonly references?: Readonly<Record<string, FindReferences<z.output<Schema>>>>;
  } = {},
): ContentField<Schema> {
  const { localized = false, publish, references = {} } = options;
  return Object.freeze({
    kind: 'content',
    schema,
    localized,
    references: Object.freeze({ ...references }),
    ...(publish && { publish }),
  });
}

/**
 * A binary file.
 *
 * @example
 * asset({ types: ['image/jpeg', 'image/png'] });
 */
export function asset(options: {
  /** The media types that are allowed. */
  readonly types: readonly string[];
  /** Whether there is one file per locale. */
  readonly localized?: boolean;
}): AssetField {
  const { types, localized = false } = options;
  return Object.freeze({ kind: 'asset', types: Object.freeze([...types]), localized });
}

/** Fields that belong together and can be selected together. A group contains no other groups. */
export function group<Fields extends ValueFields>(fields: Fields): GroupField<Fields> {
  return Object.freeze({ kind: 'group', fields: Object.freeze({ ...fields }) });
}
