import { type MessageData, MessageError } from 'olo-message';
import type { z } from 'zod';
import type { ClusterDefinition } from './define-cluster.js';
import { getFields, getStorageKey } from './define-cluster.js';
import { isDependent } from './dependents.js';
import type { ClusterRef } from './element.js';
import type { AssetField, ContentField, LinkField, PropertyField, ValueField } from './fields.js';
import { Messages } from './messages.js';
import type { AssetSource } from './types.js';

/** Where in the input something is. */
type Path = readonly (string | number)[];

/** A target of a link, before it is known whether it exists. */
export interface LinkInput {
  readonly cluster: string;
  /** The plain id. */
  readonly id: unknown;
  readonly properties?: unknown;
  readonly path: Path;
}

/** A field to save, with its checked value. */
export type FieldInput =
  | {
      readonly kind: 'value';
      readonly path: string;
      readonly field: PropertyField | ContentField | AssetField;
      readonly locale?: string;
      /** `undefined` removes the value. */
      readonly value: unknown;
      /** Whether it can be published. */
      readonly complete: boolean;
    }
  | {
      readonly kind: 'links';
      readonly path: string;
      readonly field: LinkField;
      /** Whether `add` replaces all links there are. */
      readonly replace: boolean;
      readonly add: readonly LinkInput[];
      readonly remove: readonly LinkInput[];
    };

/** Clusters to take out of a reverse link. They are removed as a whole, because they depend on this one. */
export interface SourceInput {
  readonly kind: 'sources';
  readonly path: string;
  readonly remove: readonly LinkInput[];
}

type RawFields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is RawFields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The link fields that are filled from the ids in contents. */
export const getDerivedLinks = (definition: ClusterDefinition): ReadonlySet<string> =>
  new Set(
    getFields(definition).flatMap(({ field }) => (field.kind === 'content' ? Object.keys(field.references) : [])),
  );

/**
 * The target of a link: `{ cluster, id }`, or only an id if the link has one kind of target.
 * `undefined` if it can't be read, or if the link can't lead there.
 */
export function readTarget(
  definitions: ReadonlyMap<string, ClusterDefinition>,
  { to }: LinkField,
  raw: unknown,
): { readonly cluster: string; readonly id: unknown; readonly properties?: unknown } | undefined {
  const isNamed = isObject(raw) && Object.hasOwn(raw, 'cluster') && Object.hasOwn(raw, 'id');
  const {
    cluster,
    id: rawId,
    properties,
  }: RawFields = isNamed ? raw : { cluster: to.length === 1 ? to[0] : '', id: raw };
  if (typeof cluster !== 'string' || !to.includes(cluster)) {
    return undefined;
  }
  const id = definitions.get(cluster)?.id.from(rawId);
  return id === undefined ? undefined : { cluster, id, properties };
}

/** Checks the fields to save. Throws a `MessageError` that lists everything that is wrong. */
export async function parseFields(
  definitions: ReadonlyMap<string, ClusterDefinition>,
  definition: ClusterDefinition,
  input: unknown,
  locale: string | undefined,
): Promise<(FieldInput | SourceInput)[]> {
  const messages: MessageData[] = [];
  const derived = getDerivedLinks(definition);

  const report = (id: Parameters<typeof Messages.create>[0], path: Path): void => {
    messages.push(Messages.create(id, { source: definition.name, path: ['fields', ...path] }));
  };

  /** The output of a schema, or `undefined` after reporting what is wrong. */
  const parse = async (schema: z.ZodType, value: unknown, path: Path): Promise<unknown> => {
    const result = await schema.safeParseAsync(value);
    if (result.success) {
      return result.data;
    }
    const issues = Messages.fromZod(result.error, { input: value }).messages;
    messages.push(
      ...issues.map((message) => ({
        ...message,
        source: definition.name,
        path: ['fields', ...path, ...(message.path ?? [])],
      })),
    );
    return undefined;
  };

  const parseAsset = (field: AssetField, value: unknown, path: Path): AssetSource | undefined => {
    const { type, stream } = isObject(value) ? value : {};
    if (typeof type !== 'string' || (typeof stream !== 'function' && !isObject(stream))) {
      report('common_badRequest', path);
      return undefined;
    }
    if (!field.types.includes(type)) {
      report('contentManagement_wrongFiletype', path);
      return undefined;
    }
    if (typeof stream === 'function') {
      return { type, open: () => (value as unknown as Blob).stream() };
    }
    let isUsed = false;
    return {
      type,
      open() {
        // A stream can be read only once. If the draft has changed in the meantime, the app has to send it again.
        if (isUsed) {
          throw Messages.error('cluster_conflict', { source: definition.name, path: ['fields', ...path] });
        }
        isUsed = true;
        return stream as unknown as ReadableStream<Uint8Array>;
      },
    };
  };

  const parseLink = async (field: LinkField, raw: unknown, path: Path): Promise<LinkInput[]> => {
    const target = readTarget(definitions, field, raw);
    if (!target) {
      report('common_badRequest', path);
      return [];
    }
    const { cluster, id, properties } = target;
    if (!field.properties) {
      if (properties !== undefined) {
        report('contentManagement_partNotSupported', [...path, 'properties']);
      }
      return [{ cluster, id, path }];
    }
    const parsed = await parse(field.properties, properties ?? {}, [...path, 'properties']);
    return [{ cluster, id, properties: parsed, path }];
  };

  /** Whether the clusters of this kind go along with those that their links of this type lead to. */
  const isDependentSource = (cluster: string, { type }: LinkField): boolean =>
    getFields(definitions.get(cluster) as ClusterDefinition).some(
      ({ field }) =>
        field.kind === 'link' &&
        !field.reverse &&
        field.type === type &&
        field.to.includes(definition.name) &&
        isDependent(field, 'source'),
    );

  /** A reverse link only shows links of other clusters. Those that depend on this one can be removed here. */
  const parseSources = async (path: string, field: LinkField, raw: unknown, at: Path): Promise<SourceInput[]> => {
    if (
      !isObject(raw) ||
      Object.keys(raw).join() !== 'remove' ||
      !field.to.some((to) => isDependentSource(to, field))
    ) {
      report('contentManagement_partNotSupported', at);
      return [];
    }
    const list = raw['remove'];
    if (!Array.isArray(list)) {
      report('common_badRequest', [...at, 'remove']);
      return [];
    }
    const own = { ...field, properties: undefined };
    const items = list.map((item, index) => parseLink(own, item, [...at, 'remove', index]));
    const remove = (await Promise.all(items)).flat();
    for (const target of remove) {
      if (!isDependentSource(target.cluster, field)) {
        report('contentManagement_partNotSupported', target.path);
      }
    }
    return [{ kind: 'sources', path, remove }];
  };

  const parseLinks = async (
    path: string,
    field: LinkField,
    raw: unknown,
    at: Path,
  ): Promise<(FieldInput | SourceInput)[]> => {
    if (field.reverse) {
      return parseSources(path, field, raw, at);
    }
    if (derived.has(path)) {
      report('contentManagement_partNotSupported', at);
      return [];
    }
    const parseList = async (list: unknown, own: Path, target = field): Promise<LinkInput[]> => {
      if (!Array.isArray(list)) {
        report('common_badRequest', own);
        return [];
      }
      return (await Promise.all(list.map((item, index) => parseLink(target, item, [...own, index])))).flat();
    };
    if (raw === null) {
      return [{ kind: 'links', path, field, replace: true, add: [], remove: [] }];
    }
    if (!field.many) {
      return [{ kind: 'links', path, field, replace: true, add: await parseLink(field, raw, at), remove: [] }];
    }
    if (!isObject(raw)) {
      return [{ kind: 'links', path, field, replace: true, add: await parseList(raw, at), remove: [] }];
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'add' && key !== 'remove') {
        report('contentManagement_partNotSupported', [...at, key]);
      }
    }
    const add = await parseList(raw['add'] ?? [], [...at, 'add']);
    // Only the ids matter for links that are removed.
    const remove = await parseList(raw['remove'] ?? [], [...at, 'remove'], { ...field, properties: undefined });
    return [{ kind: 'links', path, field, replace: false, add, remove }];
  };

  const parseField = async (
    path: string,
    field: ValueField,
    raw: unknown,
    at: Path,
  ): Promise<(FieldInput | SourceInput)[]> => {
    if (raw === undefined) {
      return [];
    }
    if (field.kind === 'link') {
      return parseLinks(path, field, raw, at);
    }
    const isLocalized = field.kind !== 'property' && field.localized;
    if (isLocalized && locale === undefined) {
      report('contentManagement_missingLanguage', at);
      return [];
    }
    const base = { kind: 'value', path, field, ...(isLocalized && { locale }) } as const;
    if (raw === null) {
      return [{ ...base, value: undefined, complete: true }];
    }
    if (field.kind === 'asset') {
      return [{ ...base, value: parseAsset(field, raw, at), complete: true }];
    }
    const value = await parse(field.schema, raw, at);
    if (field.publish && field.kind === 'property' && !field.versioned && value !== undefined) {
      // It applies at once, so there is no later check.
      await parse(field.publish, value, at);
    }
    const complete = !field.publish || (await field.publish.safeParseAsync(value)).success;
    return [{ ...base, value, complete }];
  };

  if (!isObject(input)) {
    throw Messages.error('common_badRequest', { source: definition.name, path: ['fields'] });
  }
  const fields = await Promise.all(
    Object.entries(input).map(async ([name, raw]): Promise<(FieldInput | SourceInput)[]> => {
      const field = Object.hasOwn(definition.fields, name) ? definition.fields[name] : undefined;
      if (!field) {
        report('contentManagement_partNotSupported', [name]);
        return [];
      }
      if (field.kind !== 'group') {
        return parseField(name, field, raw, [name]);
      }
      if (raw === undefined) {
        return [];
      }
      if (!isObject(raw)) {
        report('common_badRequest', [name]);
        return [];
      }
      const inner = Object.entries(raw).map(async ([key, value]) => {
        if (!Object.hasOwn(field.fields, key)) {
          report('contentManagement_partNotSupported', [name, key]);
          return [];
        }
        return parseField(`${name}.${key}`, field.fields[key], value, [name, key]);
      });
      return (await Promise.all(inner)).flat();
    }),
  );
  if (messages.length > 0) {
    throw new MessageError(messages);
  }
  return fields.flat();
}

/** The ids that a content refers to, for each link field that follows them. */
export function findReferences(
  definitions: ReadonlyMap<string, ClusterDefinition>,
  definition: ClusterDefinition,
  { path, field }: { readonly path: string; readonly field: ContentField },
  value: unknown,
): Map<string, LinkInput[]> {
  const links = new Map(getFields(definition).map((entry) => [entry.path, entry.field]));
  return new Map(
    Object.entries(field.references).map(([link, find]) => {
      const targets = value === undefined ? [] : find(value as never);
      return [
        link,
        targets.flatMap((raw): LinkInput[] => {
          const target = readTarget(definitions, links.get(link) as LinkField, raw);
          if (!target) {
            throw Messages.error('common_badRequest', {
              source: definition.name,
              path: ['fields', ...path.split('.')],
            });
          }
          return [{ cluster: target.cluster, id: target.id, path: path.split('.') }];
        }),
      ];
    }),
  );
}

/**
 * The targets that these fields give to dependent links, or `undefined` if none of the fields is such a link. A link
 * may also follow the ids in a content.
 */
export function getDependentTargets(
  definitions: ReadonlyMap<string, ClusterDefinition>,
  definition: ClusterDefinition,
  fields: readonly FieldInput[],
): readonly LinkInput[] | undefined {
  const links = new Set(
    getFields(definition).flatMap(({ path, field }) =>
      field.kind === 'link' && isDependent(field, 'target') ? [path] : [],
    ),
  );
  const found = fields.flatMap((input): (readonly LinkInput[])[] => {
    if (input.kind === 'links') {
      return links.has(input.path) ? [input.add] : [];
    }
    if (input.field.kind !== 'content') {
      return [];
    }
    const references = findReferences(definitions, definition, { path: input.path, field: input.field }, input.value);
    return [...references].flatMap(([link, targets]) => (links.has(link) ? [targets] : []));
  });
  return found.length > 0 ? found.flat() : undefined;
}

/** The place where a new cluster with this id is stored. Throws a `MessageError` if the id isn't complete enough. */
export function toRef(definition: ClusterDefinition, id: unknown): ClusterRef {
  const key = getStorageKey(definition, id);
  if (!key) {
    throw Messages.error('common_badRequest', { source: definition.name, path: ['id'] });
  }
  return { cluster: definition.name, key };
}
