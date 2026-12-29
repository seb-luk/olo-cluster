import { getFields } from './define-cluster.js';
import { type ClusterRef, formatRef } from './element.js';
import type { LinkField } from './fields.js';
import { getRecent } from './lifecycle.js';
import type { ElementQuery, Head } from './module.js';
import type { Setup } from './setup.js';

/** A link of which one end goes along with the other. */
export interface Dependency {
  /** The end that the other one follows. */
  readonly leader: ClusterRef;
  readonly dependent: ClusterRef;
  /** Which end of the link the dependent one is. */
  readonly end: 'source' | 'target';
  /** `false` if the link is deprecated or removed. */
  readonly isAlive: boolean;
  /** `false` if the changes of the dependent one stay when those of the leader are published or discarded. */
  readonly isTogether: boolean;
}

/** What to do with a whole cluster. */
export interface Action {
  readonly head: Head;
  readonly type: 'publish' | 'discard' | 'remove' | 'purge';
  readonly major?: boolean | undefined;
  /** Who publishes. */
  readonly by?: string | undefined;
  /** Leaves out the clusters that would go along, because they are known already. */
  readonly alone?: boolean;
}

/** Whether this end of a link goes along with the other one. */
export const isDependent = ({ dependent }: LinkField, end: 'source' | 'target'): boolean =>
  dependent === end || dependent === 'both';

/** The part of an id under which a cluster is stored. */
const getStoredId = ({ definitions }: Setup, { cluster, key }: ClusterRef): Readonly<Record<string, string>> =>
  Object.fromEntries((definitions.get(cluster)?.storeBy ?? []).map((name, index) => [name, key[index] ?? '']));

/** Whether the changes of a dependent cluster are published and discarded with those of its leader. */
export const areTogether = (setup: Setup, { together }: LinkField, leader: ClusterRef, dependent: ClusterRef) =>
  together?.(getStoredId(setup, leader), getStoredId(setup, dependent)) ?? true;

/** What an action does. To publish a deprecated cluster means to remove it. */
export const getEffect = ({ head, type }: Pick<Action, 'head' | 'type'>): Action['type'] =>
  type === 'publish' && head.stage === 'deprecated' ? 'remove' : type;

/** If a cluster depends on several others, the strongest effect counts. */
const strength = { discard: 0, publish: 0, remove: 1, purge: 2 } as const;

const getStrength = (action: Action): number => strength[getEffect(action)];

/** The dependent links of some clusters, for which they are either all leaders or all dependents. */
export async function readDependencies(
  setup: Setup,
  refs: readonly ClusterRef[],
  role: 'leader' | 'dependent',
  state: 'latest' | 'all' = 'latest',
): Promise<Dependency[]> {
  // The dependent end is the target in one kind of link, and the source in the other.
  const [asSource, asTarget] = role === 'leader' ? (['target', 'source'] as const) : (['source', 'target'] as const);
  const links = [...setup.definitions.values()].flatMap((definition) =>
    getFields(definition).flatMap(({ path, field }) =>
      field.kind === 'link' && !field.reverse && field.dependent ? [{ cluster: definition.name, path, field }] : [],
    ),
  );
  const queries = refs.flatMap((ref) =>
    links.flatMap(({ cluster, path, field }): ElementQuery[] => [
      ...(cluster === ref.cluster && isDependent(field, asSource) ? [{ from: ref, fields: [path], state }] : []),
      ...(field.to.includes(ref.cluster) && isDependent(field, asTarget)
        ? [{ to: ref, cluster, field: path, state }]
        : []),
    ]),
  );
  if (queries.length === 0) {
    return [];
  }
  const elements = await setup.home.read(queries);
  const alive = new Set(getRecent(elements));
  const known = new Set(refs.map(formatRef));
  return elements
    .flatMap((element) => {
      const { slot } = element;
      const link = links.find(({ cluster, path }) => cluster === slot.cluster && path === slot.field);
      if (!link || !slot.target) {
        return [];
      }
      const source: ClusterRef = { cluster: slot.cluster, key: slot.key };
      const isAlive = alive.has(element);
      return [
        ...(isDependent(link.field, 'target')
          ? [
              {
                leader: source,
                dependent: slot.target,
                end: 'target' as const,
                isAlive,
                isTogether: areTogether(setup, link.field, source, slot.target),
              },
            ]
          : []),
        ...(isDependent(link.field, 'source')
          ? [
              {
                leader: slot.target,
                dependent: source,
                end: 'source' as const,
                isAlive,
                isTogether: areTogether(setup, link.field, slot.target, source),
              },
            ]
          : []),
      ];
    })
    .filter((one) => known.has(formatRef(one[role])));
}

const readHeads = async (setup: Setup, refs: readonly ClusterRef[]): Promise<Map<string, Head>> =>
  new Map((refs.length > 0 ? await setup.home.heads({ refs }) : []).map((head) => [formatRef(head), head]));

/** The deprecated clusters among these that also depend on another deprecated one, which isn't part of the action. */
async function findWaiting(
  setup: Setup,
  heads: readonly Head[],
  actions: ReadonlyMap<string, Action>,
): Promise<Set<string>> {
  const deprecated = heads.filter(({ stage }) => stage === 'deprecated');
  const others = (await readDependencies(setup, deprecated, 'dependent')).filter(
    ({ leader }) => !actions.has(formatRef(leader)),
  );
  const leaders = await readHeads(
    setup,
    others.map(({ leader }) => leader),
  );
  return new Set(
    others.flatMap(({ leader, dependent }) =>
      leaders.get(formatRef(leader))?.stage === 'deprecated' ? [formatRef(dependent)] : [],
    ),
  );
}

/**
 * Adds an action for each cluster that goes along, through all levels. The clusters that are given come first.
 *
 * A cluster whose link has ended goes along only if it is deprecated or removed as well. Otherwise it belongs to
 * another one by now.
 */
export async function withDependents(setup: Setup, actions: readonly Action[]): Promise<Action[]> {
  const all = new Map<string, Action>();
  const add = (action: Action): boolean => {
    const ref = formatRef(action.head);
    const known = all.get(ref);
    if (known && getStrength(known) >= getStrength(action)) {
      return false;
    }
    all.set(ref, action);
    return true;
  };

  for (const action of actions) {
    add(action);
  }
  let level = [...all.values()].filter(({ alone }) => !alone);
  while (level.length > 0) {
    const leaders = new Map(level.map((action) => [formatRef(action.head), action]));
    const purged = level.filter(({ type }) => type === 'purge').map(({ head }) => head);
    const others = level.filter(({ type }) => type !== 'purge').map(({ head }) => head);
    const dependencies = [
      ...(await readDependencies(setup, purged, 'leader', 'all')),
      ...(await readDependencies(setup, others, 'leader')),
    ];
    const heads = await readHeads(setup, [
      ...new Map(dependencies.map(({ dependent }) => [formatRef(dependent), dependent])).values(),
    ]);
    const waiting = await findWaiting(setup, [...heads.values()], all);

    const next = new Set<string>();
    for (const { leader, dependent, isAlive, isTogether } of dependencies) {
      const ref = formatRef(dependent);
      const head = heads.get(ref);
      const action = leaders.get(formatRef(leader));
      if (!head || !action || (!isAlive && head.stage !== 'deprecated' && head.stage !== 'removed')) {
        continue;
      }
      const type = getEffect(action);
      // A removal is another matter, also one that is discarded: both were deprecated together.
      const isRemoval = strength[type] > 0 || (action.head.stage === 'deprecated' && head.stage === 'deprecated');
      if (!isTogether && !isRemoval) {
        continue;
      }
      if (waiting.has(ref) && (strength[type] === 0 || !isAlive)) {
        continue;
      }
      if (add({ head, type, by: action.by })) {
        next.add(ref);
      }
    }
    level = [...next].flatMap((ref) => all.get(ref) ?? []);
  }
  return [...all.values()];
}

/** The dependent targets among these to which only links lead that are going to be removed. */
export async function findOrphans(setup: Setup, refs: readonly ClusterRef[]): Promise<ClusterRef[]> {
  const links = (await readDependencies(setup, refs, 'dependent')).filter(({ end }) => end === 'target');
  const alive = new Set(links.filter(({ isAlive }) => isAlive).map(({ dependent }) => formatRef(dependent)));
  const dead = new Set(links.filter(({ isAlive }) => !isAlive).map(({ dependent }) => formatRef(dependent)));
  return refs.filter((ref) => dead.has(formatRef(ref)) && !alive.has(formatRef(ref)));
}
