import { getFields } from './define-cluster.js';
import { type Action, areTogether, getEffect, isDependent, withDependents } from './dependents.js';
import { type ClusterRef, type Element, type ElementChange, formatRef } from './element.js';
import { type LifecycleAction, plan } from './lifecycle.js';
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
  return (
    head.publishing && {
      type: 'update',
      head,
      set: {
        stage: head.stage === 'deprecated' ? 'removed' : 'public',
        versions: [...head.versions, head.publishing],
        publishing: undefined,
      },
    }
  );
};

export const isUnfinished = (head: Head): boolean => head.purging === true || head.publishing !== undefined;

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
      } else if (head.publishing) {
        const { version, published: time } = head.publishing;
        await applyToAll(
          setup,
          head,
          head.stage === 'deprecated' ? { type: 'removeAll', time } : { type: 'publish', version, time },
        );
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
  transitions: readonly Action[],
  now: () => number,
): Promise<{ readonly results: readonly TransitionResult[]; readonly incomplete: readonly Incomplete[] }> {
  const refs = transitions.map(({ head }) => head);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await finish(setup, await setup.home.heads({ refs }));
    const heads = new Map((await setup.home.heads({ refs })).map((head) => [formatRef(head), head]));

    const actions = transitions.flatMap((one) => {
      const head = heads.get(formatRef(one.head));
      return head ? [{ ...one, head }] : [];
    });
    const all = (await withDependents(setup, actions)).filter(
      ({ head, type }) => type === 'purge' || head.stage !== 'removed',
    );
    const interrupted = all.map(({ head }) => head).filter(isUnfinished);
    if (interrupted.length > 0) {
      await finish(setup, interrupted);
      continue;
    }

    // Later than every version so far, even if the clock of another server is ahead.
    const time = Math.max(now(), ...all.flatMap(({ head }) => head.versions.map(({ published }) => published + 1)));
    const planned = await Promise.all(
      all.map(async (action) => {
        const { head, major, by } = action;
        const effect = getEffect(action);
        const version = Version.next(getCurrent(head) ?? undefined, { major });
        const publishing = { version, published: time, ...(by !== undefined && { by }) };
        if (effect !== 'publish') {
          // Without a version, there is no history to keep.
          if (effect === 'purge' || head.versions.length === 0) {
            const result: TransitionResult = { head, type: 'purged', changes: [] };
            return { set: { purging: true }, result, incomplete: [] };
          }
          // The stage tells whoever finishes it that this is a removal.
          const result: TransitionResult = { head, type: 'removed', version, changes: [] };
          return { set: { stage: 'deprecated', publishing } as const, result, incomplete: [] };
        }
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
        return { set: { publishing }, result, incomplete };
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

/** What was changed in one cluster without publishing it. */
export interface Revision {
  readonly head: Head;
  readonly changes: readonly ElementChange[];
  /** Whether the stage of the cluster itself has changed. */
  readonly isSwitched: boolean;
}

/** The clusters and those that go along, as they are now. Whatever was interrupted is finished first. */
async function getActions(setup: Setup, refs: readonly ClusterRef[], type: 'discard' | 'remove'): Promise<Head[]> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await finish(setup, await setup.home.heads({ refs }));
    const heads = await setup.home.heads({ refs });
    const all = (
      await withDependents(
        setup,
        heads.map((head) => ({ head, type })),
      )
    ).map(({ head }) => head);
    const interrupted = all.filter(isUnfinished);
    if (interrupted.length === 0) {
      return all.filter(({ stage }) => stage !== 'removed');
    }
    await finish(setup, interrupted);
  }
  throw new Error('The clusters changed too often while they were read.');
}

/**
 * Marks clusters and those that go along as deprecated, with all their values. The heads come first, together if the
 * home can do that.
 *
 * Those that were never published can't be deprecated. They are returned, because they have to be deleted.
 */
export async function deprecate(
  setup: Setup,
  refs: readonly ClusterRef[],
): Promise<{ readonly revisions: readonly Revision[]; readonly unpublished: readonly Head[] }> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const all = await getActions(setup, refs, 'remove');
    const published = all.filter(({ versions }) => versions.length > 0);
    const switched = published.filter(({ stage }) => stage !== 'deprecated');
    const refused =
      switched.length > 0
        ? await setup.home.commitHeads(switched.map((head) => ({ type: 'update', head, set: { stage: 'deprecated' } })))
        : [];
    if (refused.length === 0) {
      const revisions = await Promise.all(
        published.map(async (head) => ({
          head,
          changes: await applyToAll(setup, head, { type: 'deprecateAll', base: getCurrent(head) }),
          isSwitched: switched.includes(head),
        })),
      );
      return { revisions, unpublished: all.filter((head) => !published.includes(head)) };
    }
  }
  throw new Error('The clusters changed too often while they were deprecated.');
}

/**
 * Drops all unpublished changes of clusters and of those that go along, also a deprecation. The heads come last.
 *
 * Those that go along and were never published are returned, because nothing is left of them. So are the dependent
 * targets in `lost`, whose links were only drafts: they may belong to nobody any more.
 */
export async function discard(
  setup: Setup,
  refs: readonly ClusterRef[],
): Promise<{
  readonly revisions: readonly Revision[];
  readonly unpublished: readonly Head[];
  readonly lost: readonly ClusterRef[];
}> {
  const given = new Set(refs.map(formatRef));
  const done = new Map<string, readonly ElementChange[]>();
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const all = await getActions(setup, refs, 'discard');
    const unpublished = all.filter((head) => head.versions.length === 0 && !given.has(formatRef(head)));
    const kept = all.filter((head) => !unpublished.includes(head));
    await Promise.all(
      kept.map(async (head) => {
        const changes = await applyToAll(setup, head, { type: 'discard' });
        done.set(formatRef(head), [...(done.get(formatRef(head)) ?? []), ...changes]);
      }),
    );
    const switched = kept.filter(({ stage }) => stage === 'deprecated');
    const refused =
      switched.length > 0
        ? // The clusters that were given come last. If it stops in between, they are still deprecated, so a second call
          // finds the others again.
          await setup.home.commitHeads(
            [...switched].reverse().map((head) => ({ type: 'update', head, set: { stage: 'public' } })),
          )
        : [];
    if (refused.length === 0) {
      const revisions = kept.map((head) => ({
        head,
        changes: done.get(formatRef(head)) ?? [],
        isSwitched: switched.includes(head),
      }));
      return { revisions, unpublished, lost: revisions.flatMap(({ head, changes }) => getLost(setup, head, changes)) };
    }
  }
  throw new Error('The clusters changed too often while their changes were discarded.');
}

/** The dependent targets whose links were only drafts and are deleted. */
const getLost = (setup: Setup, head: Head, changes: readonly ElementChange[]): ClusterRef[] => {
  const definition = setup.definitions.get(head.cluster);
  const fields = new Map(
    (definition ? getFields(definition) : []).flatMap(({ path, field }) =>
      field.kind === 'link' && isDependent(field, 'target') ? [[path, field] as const] : [],
    ),
  );
  return changes.flatMap(({ type, element: { slot } }) => {
    const field = fields.get(slot.field);
    return type === 'delete' && slot.target && field && areTogether(setup, field, head, slot.target)
      ? [slot.target]
      : [];
  });
};
