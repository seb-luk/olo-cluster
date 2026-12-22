import { getFields } from './define-cluster.js';
import { type ClusterRef, type Element, type ElementChange, formatRef } from './element.js';
import { getRecent, type LifecycleAction, plan } from './lifecycle.js';
import type { ClusterModule, ElementQuery, Head, HeadChange } from './module.js';
import type { Setup } from './setup.js';
import { Version, type VersionData } from './version.js';

/** How often to try again if somebody else changes the same elements at the same time. */
const maxAttempts = 20;

/** The version that readers see, or `null` if there is none yet. */
export const getCurrent = ({ versions }: Head): VersionData | null => versions.at(-1)?.version ?? null;

/** The modules that hold fields of this kind of cluster. The home comes last. */
export function getModules(setup: Setup, cluster: string): ClusterModule[] {
  const definition = setup.definitions.get(cluster);
  const modules = new Set((definition ? getFields(definition) : []).map(({ field }) => setup.moduleFor(field.kind)));
  return [...modules].sort((a, b) => Number(a === setup.home) - Number(b === setup.home));
}

/**
 * Reads elements, works out the changes and applies them, until nothing is left to do.
 * If somebody else was faster, it starts again from the new state. Returns all changes that were applied.
 */
export async function change(
  module: ClusterModule,
  queries: readonly ElementQuery[],
  getChanges: (elements: readonly Element[], attempt: number) => readonly ElementChange[],
): Promise<readonly ElementChange[]> {
  const applied: ElementChange[] = [];
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const changes = getChanges(await module.read(queries), attempt);
    const refused = new Set(changes.length > 0 ? await module.commit(changes) : []);
    applied.push(...changes.filter((one) => !refused.has(one)));
    if (refused.size === 0) {
      return applied;
    }
  }
  throw new Error('The elements of a cluster changed too often while they were saved.');
}

/** Applies an action to all elements of a cluster, in every store. */
export async function applyToAll(setup: Setup, ref: ClusterRef, action: LifecycleAction): Promise<ElementChange[]> {
  // The rules for whole clusters don't look at values, so none has to be loaded.
  const queries: ElementQuery[] = [{ from: ref, state: 'latest', locales: [] }];
  const changes = getModules(setup, ref.cluster).map((module) =>
    change(module, queries, (elements) => plan(action, elements)),
  );
  return (await Promise.all(changes)).flat();
}

const deleteElements = async (setup: Setup, head: Head): Promise<void> => {
  const removeAll = (elements: readonly Element[]): ElementChange[] =>
    elements.map((element) => ({ type: 'delete', element }));
  await Promise.all(
    getModules(setup, head.cluster).map((module) =>
      change(module, [{ from: head, state: 'all', locales: [] }], removeAll),
    ),
  );
  // Links that lead here would otherwise belong to the next cluster with this id.
  const incoming = [...setup.definitions.values()].flatMap((definition) =>
    getFields(definition).flatMap(({ path, field }): ElementQuery[] =>
      field.kind === 'link' && !field.reverse && field.to.includes(head.cluster)
        ? [{ to: head, cluster: definition.name, field: path, state: 'all' }]
        : [],
    ),
  );
  if (incoming.length > 0) {
    await change(setup.home, incoming, removeAll);
  }
};

/** The last step of what a head has announced. */
const getSwitch = (head: Head): HeadChange | undefined => {
  if (head.purging) {
    return { type: 'delete', head };
  }
  if (head.removing !== undefined) {
    return {
      type: 'update',
      head,
      set: { stage: 'removed', removed: head.removing, removing: undefined, publishing: undefined },
    };
  }
  return (
    head.publishing && {
      type: 'update',
      head,
      set: { stage: 'public', versions: [...head.versions, head.publishing], publishing: undefined },
    }
  );
};

export const isUnfinished = (head: Head): boolean =>
  head.purging === true || head.removing !== undefined || head.publishing !== undefined;

/**
 * Does what the heads have announced: first in all stores, then the heads switch, together if the home can do that.
 * It can be repeated after an interruption, and several processes may do it at once.
 */
export async function finish(setup: Setup, heads: readonly Head[]): Promise<void> {
  const unfinished = heads.filter(isUnfinished);
  await Promise.all(
    unfinished.map(async (head) => {
      if (head.purging) {
        await deleteElements(setup, head);
      } else if (head.removing !== undefined) {
        await applyToAll(setup, head, { type: 'removeAll', time: head.removing });
      } else if (head.publishing) {
        const { version, published } = head.publishing;
        await applyToAll(setup, head, { type: 'publish', version, time: published });
      }
    }),
  );
  const switches = unfinished.flatMap((head) => getSwitch(head) ?? []);
  const refused = switches.length > 0 ? await setup.home.commitHeads(switches) : [];
  if (refused.length > 0 && switches.length > 1) {
    // Another process has finished one of them. The others may still need their switch.
    const rest = await setup.home.heads({ refs: unfinished });
    await Promise.all(rest.filter(isUnfinished).map((head) => finish(setup, [head])));
  }
}

/** The clusters that exist only because of these, and theirs. */
async function getDependents(setup: Setup, heads: readonly Head[], state: 'latest' | 'all'): Promise<Head[]> {
  const known = new Set(heads.map(formatRef));
  const dependents: Head[] = [];
  let level = heads;
  while (level.length > 0) {
    const queries = level.flatMap((head) => {
      const definition = setup.definitions.get(head.cluster);
      return (definition ? getFields(definition) : []).flatMap(({ path, field }): ElementQuery[] => {
        if (field.kind !== 'link' || !field.dependent) {
          return [];
        }
        return field.reverse
          ? setup.sourcesOf(head.cluster, field).map((source) => ({ to: head, ...source, state }))
          : [{ from: head, fields: [path], state }];
      });
    });
    const elements = queries.length > 0 ? await setup.home.read(queries) : [];
    const from = new Set(level.map(formatRef));
    const refs = new Map(
      (state === 'latest' ? getRecent(elements) : elements).flatMap(({ slot }) => {
        // One end of the link is a cluster of this level, the other one depends on it.
        const other = from.has(formatRef(slot)) ? slot.target : slot;
        return other && !known.has(formatRef(other)) ? [[formatRef(other), other] as const] : [];
      }),
    );
    level = refs.size > 0 ? await setup.home.heads({ refs: [...refs.values()] }) : [];
    for (const ref of refs.keys()) {
      known.add(ref);
    }
    dependents.push(...level);
  }
  return dependents;
}

/** What to do with a whole cluster. */
export interface Transition {
  readonly head: Head;
  readonly type: 'publish' | 'remove' | 'purge';
  readonly major?: boolean;
}

/** What has become of a cluster. */
export interface TransitionResult {
  readonly head: Head;
  readonly type: 'published' | 'removed' | 'purged';
  readonly version?: VersionData;
  readonly changes: readonly Element[];
}

/** Drafts that can't be published yet. */
export interface Incomplete {
  readonly head: Head;
  readonly elements: readonly Element[];
}

/**
 * Publishes, removes or purges clusters together with those they own.
 *
 * Nothing changes if a draft isn't complete. Otherwise the heads announce what is going to happen, the stores follow,
 * and the heads switch at the end.
 */
export async function transition(
  setup: Setup,
  transitions: readonly Transition[],
  now: () => number,
): Promise<{ readonly results: readonly TransitionResult[]; readonly incomplete: readonly Incomplete[] }> {
  const refs = transitions.map(({ head }) => head);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await finish(setup, await setup.home.heads({ refs }));
    const heads = new Map((await setup.home.heads({ refs })).map((head) => [formatRef(head), head]));

    // Dependent clusters follow the one they depend on, unless they are asked for themselves.
    const wanted = new Map<string, Transition>();
    for (const one of transitions) {
      const head = heads.get(formatRef(one.head));
      if (head) {
        wanted.set(formatRef(head), { ...one, head });
      }
    }
    for (const { head, type } of [...wanted.values()]) {
      for (const dependent of await getDependents(setup, [head], type === 'purge' ? 'all' : 'latest')) {
        if (!wanted.has(formatRef(dependent))) {
          wanted.set(formatRef(dependent), { head: dependent, type });
        }
      }
    }
    const all = [...wanted.values()].filter(({ head, type }) => type === 'purge' || head.stage !== 'removed');
    const interrupted = all.map(({ head }) => head).filter(isUnfinished);
    if (interrupted.length > 0) {
      await finish(setup, interrupted);
      continue;
    }

    // Later than every version so far, even if the clock of another server is ahead.
    const time = Math.max(now(), ...all.flatMap(({ head }) => head.versions.map(({ published }) => published + 1)));
    const planned = await Promise.all(
      all.map(async ({ head, type, major }) => {
        if (type !== 'publish') {
          // Without a version, there is no history to keep.
          const isPurge = type === 'purge' || head.versions.length === 0;
          const set = isPurge ? { purging: true } : { removing: time };
          const result: TransitionResult = { head, type: isPurge ? 'purged' : 'removed', changes: [] };
          return { set, result, incomplete: [] };
        }
        const version = Version.next(getCurrent(head) ?? undefined, { major });
        const modules = getModules(setup, head.cluster);
        const queries: ElementQuery[] = [{ from: head, state: 'latest', locales: [] }];
        const elements = (await Promise.all(modules.map((module) => module.read(queries)))).flat();
        const changes = plan({ type: 'publish', version, time }, elements).flatMap((one) =>
          one.type === 'update' ? [one.element] : [],
        );
        const incomplete = elements.filter(({ stage, complete }) => stage === 'draft' && complete === false);
        if (changes.length === 0 && incomplete.length === 0 && !major && head.versions.length > 0) {
          return undefined;
        }
        const result: TransitionResult = { head, type: 'published', version, changes };
        return { set: { publishing: { version, published: time } }, result, incomplete };
      }),
    );

    const steps = planned.filter((one) => one !== undefined);
    const incomplete = steps.flatMap(({ result, incomplete: elements }) =>
      elements.length > 0 ? [{ head: result.head, elements }] : [],
    );
    if (incomplete.length > 0 || steps.length === 0) {
      return { results: [], incomplete };
    }

    const announced = await setup.home.commitHeads(
      steps.map(({ set, result }) => ({ type: 'update', head: result.head, set })),
    );
    if (announced.length === 0) {
      await finish(setup, await setup.home.heads({ refs: steps.map(({ result }) => result.head) }));
      return { results: steps.map(({ result }) => result), incomplete: [] };
    }
  }
  throw new Error('The clusters changed too often while they were published or removed.');
}
