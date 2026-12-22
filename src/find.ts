import type { ClusterDefinition } from './define-cluster.js';
import { type ClusterRef, type Element, formatRef } from './element.js';
import type { LinkField, ValueField } from './fields.js';
import { readTarget } from './input.js';
import { Messages } from './messages.js';
import type { ElementQuery, FindCondition, FindQuery, Head } from './module.js';
import { groupBy, type ReadRequest } from './read.js';
import type { Setup } from './setup.js';
import { getShown, getVisible, type View, type VisibleCluster } from './view.js';

interface Target {
  readonly cluster: string;
  readonly id: unknown;
}

/** A condition of a filter, before its targets are looked up. */
export type FilterCondition =
  | Extract<FindCondition, { readonly type: 'property' }>
  | { readonly type: 'link'; readonly path: string; readonly field: LinkField; readonly targets: readonly Target[] };

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Checks a filter, because it may come from a request. Throws a `MessageError` that names the wrong part. */
export function parseFilter(
  definitions: ReadonlyMap<string, ClusterDefinition>,
  definition: ClusterDefinition,
  filter: unknown,
): FilterCondition[] {
  const fail = (id: 'common_badRequest' | 'contentManagement_partNotSupported', path: readonly string[]): never => {
    throw Messages.error(id, { source: definition.name, path: ['filter', ...path] });
  };

  const parseField = (field: ValueField, raw: unknown, path: readonly string[]): FilterCondition => {
    const values = isObject(raw) && Array.isArray(raw['in']) ? (raw['in'] as unknown[]) : [raw];
    if (field.kind === 'link') {
      const targets = values.map((value) => readTarget(definitions, field, value) ?? fail('common_badRequest', path));
      return { type: 'link', path: path.join('.'), field, targets };
    }
    if (field.kind !== 'property' || !field.indexed) {
      return fail('contentManagement_partNotSupported', path);
    }
    const isValue = (value: unknown): value is string | number | boolean =>
      typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
    return {
      type: 'property',
      field: path.join('.'),
      values: values.every(isValue) ? values : fail('common_badRequest', path),
    };
  };

  return Object.entries(isObject(filter) ? filter : fail('common_badRequest', [])).flatMap(([name, value]) => {
    if (value === undefined) {
      return [];
    }
    const field = Object.hasOwn(definition.fields, name)
      ? definition.fields[name]
      : fail('contentManagement_partNotSupported', [name]);
    if (field.kind !== 'group') {
      return [parseField(field, value, [name])];
    }
    return Object.entries(isObject(value) ? value : fail('common_badRequest', [name])).flatMap(
      ([inner, innerValue]) => {
        if (innerValue === undefined) {
          return [];
        }
        return Object.hasOwn(field.fields, inner)
          ? [parseField(field.fields[inner], innerValue, [name, inner])]
          : fail('contentManagement_partNotSupported', [name, inner]);
      },
    );
  });
}

/** The heads of the targets. One that doesn't exist has none, so nothing links to it. */
async function findTargetHeads(setup: Setup, targets: readonly Target[]): Promise<Head[]> {
  const kinds = [...new Set(targets.map(({ cluster }) => cluster))];
  const heads = await Promise.all(
    kinds.map((cluster) =>
      setup.home.heads({ cluster, ids: targets.filter((one) => one.cluster === cluster).map(({ id }) => id) }),
    ),
  );
  return heads.flat();
}

/** The clusters that a reverse link shows for one of these: those to which their own links lead. */
async function followSources(
  setup: Setup,
  definition: ClusterDefinition,
  field: LinkField,
  heads: readonly Head[],
  view: View,
): Promise<ClusterRef[]> {
  const sources = setup.sourcesOf(definition.name, field);
  const visible = heads.flatMap((head) => {
    const own = getVisible(head, view);
    return own ? [{ head, state: own.state }] : [];
  });
  const queries = visible.flatMap(({ head, state }): ElementQuery[] => {
    const fields = sources.filter(({ cluster }) => cluster === head.cluster).map((source) => source.field);
    return [{ from: head, fields, state }];
  });
  const elements = queries.length > 0 ? await setup.home.read(queries) : [];
  return visible.flatMap(({ head, state }) =>
    getShown(
      elements.filter(({ slot }) => formatRef(slot) === formatRef(head)),
      state,
    ).flatMap(({ slot }) => (slot.target?.cluster === definition.name ? [slot.target] : [])),
  );
}

const matches = (condition: FindCondition, ref: ClusterRef, shown: readonly Element[]): boolean => {
  if (condition.type === 'place') {
    return condition.refs.some((one) => formatRef(one) === formatRef(ref));
  }
  const own = shown.filter(({ slot }) => slot.field === condition.field);
  if (condition.type === 'link') {
    const targets = new Set(condition.targets.map(formatRef));
    return own.some(({ slot }) => slot.target && targets.has(formatRef(slot.target)));
  }
  const values = new Set<unknown>(condition.values);
  return own.some(({ value }) => (Array.isArray(value) ? value.some((item) => values.has(item)) : values.has(value)));
};

/** A cluster that was found. */
export type FoundCluster = ReadRequest & VisibleCluster;

/**
 * Finds the clusters that match all conditions, in the order of the home.
 *
 * The home narrows down the search. Whether a cluster matches is decided here, with the same rules as for reading, so
 * that a publish which isn't finished doesn't change what is found.
 */
export async function findClusters(
  setup: Setup,
  definition: ClusterDefinition,
  conditions: readonly FilterCondition[],
  { view, after, limit }: { readonly view: View; readonly after?: ClusterRef; readonly limit?: number },
): Promise<FoundCluster[]> {
  const where = await Promise.all(
    conditions.map(async (condition): Promise<FindCondition> => {
      if (condition.type === 'property') {
        return condition;
      }
      const heads = await findTargetHeads(setup, condition.targets);
      return condition.field.reverse
        ? { type: 'place', refs: await followSources(setup, definition, condition.field, heads, view) }
        : { type: 'link', field: condition.path, targets: heads };
    }),
  );
  const fields = where.flatMap((condition) => (condition.type === 'place' ? [] : [condition.field]));

  const found: FoundCluster[] = [];
  let start = after;
  for (;;) {
    const query: FindQuery = {
      cluster: definition.name,
      where,
      view,
      ...(start && { after: start }),
      ...(limit !== undefined && { limit }),
    };
    const heads = await setup.home.heads({ find: query });
    const candidates = heads.flatMap((head): FoundCluster[] => {
      const visible = getVisible(head, view);
      return visible ? [{ head, view, ...visible }] : [];
    });
    const elements =
      fields.length > 0 && candidates.length > 0
        ? await setup.home.read(candidates.map(({ head, state }) => ({ from: head, fields, state })))
        : [];
    const byRef = groupBy(elements, ({ slot }) => formatRef(slot));
    found.push(
      ...candidates.filter(({ head, state }) => {
        const shown = getShown(byRef.get(formatRef(head)) ?? [], state);
        return where.every((condition) => matches(condition, head, shown));
      }),
    );
    const last = heads.at(-1);
    if (limit === undefined || !last || heads.length < limit || found.length >= limit) {
      return limit === undefined ? found : found.slice(0, limit);
    }
    start = { cluster: last.cluster, key: last.key };
  }
}
