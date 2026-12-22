import { z } from 'zod';
import { type ClusterDefinition, getFields } from '../define-cluster.js';
import type { PropertyField } from '../fields.js';
import type { FindCondition, FindQuery } from '../module.js';
import { toKey } from '../storage-key.js';
import { quote, recordType, toLabel } from './layout.js';

/** A condition as Cypher. `n` is the cluster. */
interface Compiled {
  /** The condition, for clusters that are found already. */
  readonly test: string;
  /** Statements that find the clusters with an index or from the other end of a link. Together they miss none. */
  readonly starts?: readonly string[];
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** Whether the values of a property are lists, or `undefined` if the schema doesn't tell. */
const isList = ({ schema }: PropertyField): boolean | undefined => {
  try {
    const { type } = z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' });
    return type === undefined ? undefined : type === 'array';
  } catch {
    return undefined;
  }
};

const compileProperty = (
  { field: path, values }: Extract<FindCondition, { type: 'property' }>,
  definition: ClusterDefinition,
  { view }: FindQuery,
  label: string,
  name: string,
): Compiled => {
  const field = getFields(definition).find((entry) => entry.path === path)?.field as PropertyField;
  const list = isList(field);
  const property = quote(path);
  const has = (node: string): string => {
    const single = `${node}.${property} IN $${name}`;
    const several = `any(item IN ${node}.${property} WHERE item IN $${name})`;
    if (list === undefined) {
      return `CASE WHEN ${node}.${property} IS :: LIST<ANY> THEN ${several} ELSE ${single} END`;
    }
    return list ? several : single;
  };

  // A value may be on another node than the cluster: a draft, or an old value. For visitors, an old value counts only
  // while a publish isn't finished.
  const isRecent = view === 'recent';
  const match = `(n)-[:${recordType}]->(o:${isRecent ? 'Draft' : 'Recording'})`;
  const where = isRecent ? has('o') : `o._field = $${name}Field AND ${has('o')}`;
  const unfinished = view === 'current' ? 'n:Unfinished AND ' : '';
  return {
    test: `(${has('n')} OR (${unfinished}EXISTS { MATCH ${match} WHERE ${where} }))`,
    // An index finds only single values.
    ...(list === false && {
      starts: [
        `MATCH (n:${label}) WHERE ${has('n')} RETURN n`,
        `MATCH ${match} WHERE ${unfinished}n:${label} AND ${where} RETURN n`,
      ],
    }),
    parameters: { [name]: values, ...(!isRecent && { [`${name}Field`]: path }) },
  };
};

const compileLink = (
  { field: path, targets }: Extract<FindCondition, { type: 'link' }>,
  definition: ClusterDefinition,
  { view }: FindQuery,
  label: string,
  name: string,
): Compiled => {
  const field = getFields(definition).find((entry) => entry.path === path)?.field;
  const type = quote(field?.kind === 'link' ? field.type : '');
  const hidden = view === 'recent' ? 'removed' : 'draft';
  const match = `MATCH (n:${label})-[r:${type}]->(t:Cluster)`;
  const where = `t._key IN $${name} AND r._field = $${name}Field AND r._stage <> '${hidden}'`;
  return {
    test: `EXISTS { ${match} WHERE ${where} }`,
    starts: [`${match} WHERE ${where} RETURN n`],
    parameters: { [name]: targets.map(toKey), [`${name}Field`]: path },
  };
};

/**
 * The statement for a search. It finds all clusters that match, and may find a few more: it doesn't compare times,
 * because the engine does.
 */
export function compileFind(
  definition: ClusterDefinition,
  query: FindQuery,
): { readonly statement: string; readonly parameters: Readonly<Record<string, unknown>> } {
  const label = quote(toLabel(definition.name));
  const compiled = query.where.map((condition, index): Compiled & { readonly rank: number } => {
    const name = `c${index}`;
    if (condition.type === 'place') {
      const test = `n._key IN $${name}`;
      return {
        rank: 0,
        test,
        starts: [`MATCH (n:Cluster) WHERE ${test} AND n:${label} RETURN n`],
        parameters: { [name]: condition.refs.map(toKey) },
      };
    }
    return condition.type === 'link'
      ? { rank: 1, ...compileLink(condition, definition, query, label, name) }
      : { rank: 2, ...compileProperty(condition, definition, query, label, name) };
  });

  // It starts with the condition that probably leaves the fewest clusters, and tests the others on those.
  const [first] = compiled.filter(({ starts }) => starts).sort((a, b) => a.rank - b.rank);
  const { after, limit } = query;
  const conditions = [
    ...compiled.filter((one) => one !== first).map(({ test }) => test),
    ...(after ? ['n._key > $after'] : []),
  ];
  const start = first?.starts ? `CALL () { ${first.starts.join(' UNION ')} }` : `MATCH (n:${label})`;
  const parameters: Record<string, unknown> = {
    ...(after && { after: toKey(after) }),
    ...(limit !== undefined && { limit }),
  };
  for (const one of compiled) {
    Object.assign(parameters, one.parameters);
  }
  return {
    statement: [
      start,
      // Several ways can lead to the same cluster.
      'WITH DISTINCT n',
      ...(conditions.length > 0 ? [`WHERE ${conditions.join(' AND ')}`] : []),
      'RETURN properties(n) AS head ORDER BY n._key',
      ...(limit === undefined ? [] : ['LIMIT $limit']),
    ].join('\n'),
    parameters,
  };
}
