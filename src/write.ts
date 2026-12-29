import type { Logger } from 'olo-logger';
import { type MessageData, MessageError, type ResultData } from 'olo-message';
import type { ClusterDefinition } from './define-cluster.js';
import { type Action, findOrphans, readDependencies } from './dependents.js';
import { type ClusterRef, formatRef, type NewElement } from './element.js';
import { type FieldInput, getDependentTargets, parseFields, type SourceInput, toRef } from './input.js';
import { Messages } from './messages.js';
import type { Head } from './module.js';
import {
  ConflictError,
  checkTargets,
  type FindTarget,
  findTargets,
  getTargets,
  hasConflict,
  type SavedField,
  saveFields,
} from './save.js';
import type { Setup } from './setup.js';
import {
  deprecate,
  discard,
  finish,
  isUnfinished,
  type Revision,
  type TransitionResult,
  transition,
} from './transition.js';
import type { ClusterStamp } from './types.js';
import type { VersionData } from './version.js';

/** One thing to do with a cluster. */
export type Operation =
  | {
      readonly type: 'create' | 'save';
      readonly cluster: string;
      /** The plain id. */
      readonly id: unknown;
      readonly fields: unknown;
      readonly locale?: string;
      readonly stamp?: ClusterStamp;
    }
  | {
      /** `deprecate` removes with the next publish, and `remove` at once. */
      readonly type: 'publish' | 'discard' | 'deprecate' | 'remove' | 'purge';
      readonly cluster: string;
      readonly id: unknown;
      readonly major?: boolean;
      /** Who publishes. */
      readonly by?: string;
    };

/** What has changed in one cluster. */
export interface ClusterChange {
  readonly cluster: string;
  /** The complete plain id. */
  readonly id: unknown;
  /** A `deprecated` cluster is removed with the next publish. */
  readonly type: 'created' | 'saved' | 'discarded' | 'deprecated' | 'published' | 'removed' | 'purged';
  /** The new version, if it was published or removed. */
  readonly version?: VersionData;
  /** The fields that were saved, discarded, deprecated or published. A field in two languages is listed twice. */
  readonly fields: readonly SavedField[];
}

/** An operation whose input is checked. */
type Checked = Operation & {
  readonly definition: ClusterDefinition;
  readonly input: readonly FieldInput[];
  /** What to take out of reverse links. */
  readonly sources: readonly SourceInput[];
};

/** Whether a field was given, and not something to take out of a reverse link. */
const isField = (input: FieldInput | SourceInput): input is FieldInput => input.kind !== 'sources';

const toFields = (elements: readonly NewElement[]): SavedField[] => [
  ...new Map(
    elements.map(({ slot: { field, locale } }) => [
      JSON.stringify([field, locale ?? null]),
      { field, ...(locale !== undefined && { locale }) },
    ]),
  ).values(),
];

const isSameRef = (a: ClusterRef, b: ClusterRef): boolean => formatRef(a) === formatRef(b);

/** Follows which dependent clusters lose or change the one they belong to while a batch is saved. */
class Ownership {
  /** The links that were removed, and those that were added. */
  readonly #lost: { readonly leader: ClusterRef; readonly dependent: ClusterRef }[] = [];
  readonly #links = new Set<string>();
  readonly #unclear: ClusterRef[] = [];
  readonly #setup: Setup;

  constructor(setup: Setup) {
    this.#setup = setup;
  }

  /** The dependent targets of a cluster, without those that stay when their link is taken out. */
  async read(
    leader: ClusterRef,
  ): Promise<{ readonly alive: readonly ClusterRef[]; readonly dead: readonly ClusterRef[] }> {
    const links = (await readDependencies(this.#setup, [leader], 'leader')).filter(
      ({ end, isTogether }) => end === 'target' && isTogether,
    );
    const alive = links.filter(({ isAlive }) => isAlive).map(({ dependent }) => dependent);
    const dead = links.filter(({ isAlive }) => !isAlive).map(({ dependent }) => dependent);
    return { alive, dead: dead.filter((ref) => !alive.some((one) => isSameRef(one, ref))) };
  }

  /** Notes what a save has changed. Returns the targets that were added again although they are deprecated. */
  async compare(
    leader: ClusterRef,
    before: { readonly alive: readonly ClusterRef[] },
    added: readonly ClusterRef[],
  ): Promise<Head[]> {
    const { alive, dead } = await this.read(leader);
    for (const dependent of before.alive.filter((ref) => !alive.some((one) => isSameRef(one, ref)))) {
      this.#lost.push({ leader, dependent });
      this.#links.add(this.#format(leader, dependent));
    }
    for (const dependent of added) {
      this.#links.add(this.#format(leader, dependent));
    }
    // An earlier save may have stopped before the cluster itself was deprecated.
    this.checkLater(dead);
    const returning = added.filter((ref) => alive.some((one) => isSameRef(one, ref)));
    const heads = returning.length > 0 ? await this.#setup.home.heads({ refs: returning }) : [];
    return heads.filter(({ stage }) => stage === 'deprecated');
  }

  /** Clusters that are lost only if they don't belong to another one. */
  checkLater(refs: readonly ClusterRef[]): void {
    this.#unclear.push(...refs);
  }

  /** The dependent clusters that belong to none of the clusters any more that were saved. */
  async findLost(): Promise<ClusterRef[]> {
    const refs = this.#lost.map(({ dependent }) => dependent);
    const kept = new Set(
      (refs.length > 0 ? await readDependencies(this.#setup, refs, 'dependent') : [])
        .filter(({ leader, dependent, isAlive }) => isAlive && this.#links.has(this.#format(leader, dependent)))
        .map(({ dependent }) => formatRef(dependent)),
    );
    const orphans = this.#unclear.length > 0 ? await findOrphans(this.#setup, this.#unclear) : [];
    const lost = [...refs.filter((ref) => !kept.has(formatRef(ref))), ...orphans];
    return [...new Map(lost.map((ref) => [formatRef(ref), ref])).values()];
  }

  /** Those of the clusters that have a dependent link to this one. */
  async findSources(leader: ClusterRef, refs: readonly ClusterRef[]): Promise<ClusterRef[]> {
    const links = (await readDependencies(this.#setup, [leader], 'leader')).filter(({ end }) => end === 'source');
    const deprecated = (await this.#setup.home.heads({ refs })).filter(({ stage }) => stage === 'deprecated');
    return refs.filter((ref) =>
      links.some(
        ({ dependent, isAlive }) =>
          isSameRef(dependent, ref) && (isAlive || deprecated.some((head) => isSameRef(head, ref))),
      ),
    );
  }

  #format(leader: ClusterRef, dependent: ClusterRef): string {
    return JSON.stringify([formatRef(leader), formatRef(dependent)]);
  }
}

/** The head of a cluster after finishing what was interrupted, or `undefined` if it doesn't exist or is removed. */
async function findHead(
  setup: Setup,
  definition: ClusterDefinition,
  id: unknown,
  withRemoved = false,
): Promise<Head | undefined> {
  const find = async () => (await setup.home.heads({ cluster: definition.name, ids: [id] }))[0];
  let head = await find();
  if (head && isUnfinished(head)) {
    await finish(setup, [head]);
    head = await find();
  }
  return head?.stage === 'removed' && !withRemoved ? undefined : head;
}

/**
 * Runs operations together: new clusters first, then what is saved, discarded and deprecated in the given order, and at
 * the end everything that is published, removed or purged at once. It stops at the first one that doesn't succeed.
 *
 * All input is checked before anything is written. Throws a `MessageError` if something is wrong with it.
 */
export async function runOperations(
  setup: Setup,
  operations: readonly Operation[],
  now: () => number,
  logger: Logger,
): Promise<ResultData<readonly ClusterChange[]>> {
  const checked = await Promise.all(
    operations.map(async (operation): Promise<Checked> => {
      const definition = setup.definitions.get(operation.cluster) as ClusterDefinition;
      const input =
        operation.type === 'create' || operation.type === 'save'
          ? await parseFields(setup.definitions, definition, operation.fields, operation.locale)
          : [];
      return {
        ...operation,
        definition,
        input: input.filter(isField),
        sources: input.flatMap((one) => (isField(one) ? [] : [one])),
      };
    }),
  );
  const created = checked
    .filter(({ type }) => type === 'create')
    .map(({ definition, id }) => ({ ref: toRef(definition, id), id, definition }));

  const finders = await Promise.all(
    checked.map(async ({ definition, input, sources }): Promise<FindTarget> => {
      const needed = getTargets(setup, definition, input);
      const removed = input.flatMap((one) => (one.kind === 'links' ? one.remove : []));
      const taken = sources.flatMap(({ remove }) => remove);
      const find = await findTargets(setup, [...needed, ...removed, ...taken], created);
      checkTargets(definition, needed, find);
      return find;
    }),
  );

  const messages: MessageData[] = [];
  const changes: ClusterChange[] = [];
  const getSource = (cluster: string, id: unknown): string => {
    const definition = setup.definitions.get(cluster) as ClusterDefinition;
    return `${cluster}/${definition.id.format(id)}`;
  };
  const report = (
    message: Parameters<typeof Messages.create>[0],
    { cluster, id }: { readonly cluster: string; readonly id: unknown },
    path?: readonly string[],
  ): void => {
    messages.push(Messages.create(message, { source: getSource(cluster, id), ...(path && { path: [...path] }) }));
  };
  const toResult = (): ResultData<readonly ClusterChange[]> => ({ messages, content: changes });

  // Look at what can't be saved first, so that a conflict doesn't leave half of the changes behind.
  await Promise.all(
    checked.map(async (operation, index) => {
      if (operation.type !== 'save') {
        return;
      }
      const { definition, id, input, stamp } = operation;
      const head = await findHead(setup, definition, id);
      if (!head) {
        // Without a stamp, the save itself finds out.
        if (stamp) {
          report('common_notFound', operation);
        }
      } else if (head.stage === 'deprecated') {
        // An earlier operation may take the removal back.
        const returns = checked
          .slice(0, index)
          .some(
            (one) =>
              one.type === 'discard' ||
              getDependentTargets(setup.definitions, one.definition, one.input)?.some(
                (target) => target.cluster === head.cluster && definition.id.isSame(target.id, head.id),
              ),
          );
        if (!returns) {
          report('cluster_deprecated', head);
        }
      } else if (stamp && (await hasConflict(setup, head, input, stamp))) {
        report('cluster_conflict', head);
      }
    }),
  );
  if (messages.length > 0) {
    return toResult();
  }

  if (created.length > 0) {
    const taken = await setup.home.commitHeads(
      created.map(({ ref, id }) => ({ type: 'add', head: { ...ref, id, stage: 'draft', versions: [] } })),
    );
    if (taken.length > 0) {
      for (const { head } of taken) {
        report('contentManagement_idUnavailable', head);
      }
      return toResult();
    }
  }

  /** Notes the new clusters whose fields weren't saved any more. They exist as empty drafts. */
  const stop = (): ResultData<readonly ClusterChange[]> => {
    const known = new Set(
      changes.filter(({ type }) => type === 'created').map(({ cluster, id }) => getSource(cluster, id)),
    );
    changes.push(
      ...created
        .filter(({ ref, id }) => !known.has(getSource(ref.cluster, id)))
        .map(({ ref, id }): ClusterChange => ({ cluster: ref.cluster, id, type: 'created', fields: [] })),
    );
    return toResult();
  };

  /** Reports what went wrong after something was saved already. */
  const reportError = (error: unknown, base: { readonly cluster: string; readonly id: unknown }): void => {
    if (error instanceof ConflictError) {
      report('cluster_conflict', base);
    } else if (error instanceof MessageError) {
      messages.push(...error.messages);
    } else {
      logger.error('A write was done only partly.', { cluster: getSource(base.cluster, base.id), error });
    }
    report('contentManagement_partialContentSaved', base);
  };

  /** Lists the clusters that were changed without publishing them, except those in which there was nothing to do. */
  const addRevisions = (type: 'discarded' | 'deprecated', revisions: readonly Revision[], given?: Head): boolean => {
    const changed = revisions.filter(({ changes: own, isSwitched }) => own.length > 0 || isSwitched);
    const listed = revisions.filter((one) => changed.includes(one) || (given && isSameRef(one.head, given)));
    changes.push(
      ...listed.map(
        ({ head, changes: own }): ClusterChange => ({
          cluster: head.cluster,
          id: head.id,
          type,
          fields: toFields(own.map(({ element }) => element)),
        }),
      ),
    );
    return changed.length > 0;
  };
  const addResults = (results: readonly TransitionResult[]): void => {
    changes.push(
      ...results.map(
        ({ head, type, version, changes: elements }): ClusterChange => ({
          cluster: head.cluster,
          id: head.id,
          type,
          ...(version && { version }),
          fields: toFields(elements),
        }),
      ),
    );
  };

  const transitions: { readonly operation: Checked; readonly action: Action }[] = [];
  const ownership = new Ownership(setup);
  /** Clusters without a version that are removed, so nothing of them has to be kept. */
  const unpublished: Head[] = [];
  for (const [index, operation] of checked.entries()) {
    const { type, definition, input, sources, id } = operation;
    const head = await findHead(setup, definition, id, type === 'purge');
    if (!head) {
      report('common_notFound', operation);
      return stop();
    }
    if (type === 'publish' || type === 'remove' || type === 'purge') {
      transitions.push({ operation, action: { head, type, major: operation.major, by: operation.by } });
      continue;
    }

    const base = { cluster: head.cluster, id: head.id };
    try {
      if (type === 'deprecate') {
        const result = await deprecate(setup, [head]);
        const hasChanged = addRevisions('deprecated', result.revisions);
        unpublished.push(...result.unpublished);
        const isDeleted = result.unpublished.some((one) => isSameRef(one, head));
        // What was never published is deleted below.
        if (!isDeleted) {
          report(
            hasChanged || result.unpublished.length > 0 ? 'contentManagement_saved' : 'common_noChangesRequired',
            base,
          );
        }
        continue;
      }
      if (type === 'discard') {
        const result = await discard(setup, [head]);
        const hasChanged = addRevisions('discarded', result.revisions, head);
        unpublished.push(...result.unpublished);
        ownership.checkLater(result.lost);
        report(
          hasChanged || result.unpublished.length > 0 ? 'contentManagement_saved' : 'common_noChangesRequired',
          base,
        );
        continue;
      }
      if (head.stage === 'deprecated') {
        report('cluster_deprecated', base);
        return changes.length === 0 && created.length === 0 ? toResult() : stop();
      }
      const stamp = 'stamp' in operation ? operation.stamp : undefined;
      const find = finders[index] as FindTarget;
      const targets = getDependentTargets(setup.definitions, definition, input);
      const before = targets && (await ownership.read(head));
      const result = await saveFields(setup, definition, head, input, find, stamp);
      const saved = [
        ...result.saved,
        ...(result.error === undefined ? sources.map(({ path }) => ({ field: path })) : []),
      ];
      changes.push({ ...base, type: type === 'create' ? 'created' : 'saved', fields: saved });
      if (result.error !== undefined) {
        reportError(result.error, base);
        return stop();
      }
      if (before) {
        const added = targets.flatMap((target) => find(target) ?? []);
        const returning = await ownership.compare(head, before, added);
        if (returning.length > 0) {
          addRevisions('discarded', (await discard(setup, returning)).revisions);
        }
      }
      const taken = sources.flatMap(({ remove }) => remove.flatMap((target) => find(target) ?? []));
      if (taken.length > 0) {
        const result = await deprecate(setup, await ownership.findSources(head, taken));
        addRevisions('deprecated', result.revisions);
        unpublished.push(...result.unpublished);
      }
      report('contentManagement_saved', base);
    } catch (error) {
      const isFirst = changes.length === 0 && created.length === 0;
      if (isFirst && error instanceof ConflictError) {
        report('cluster_conflict', base);
        return toResult();
      }
      if (isFirst) {
        throw error;
      }
      reportError(error, base);
      return stop();
    }
  }

  let results: readonly TransitionResult[] = [];
  try {
    // Only now it is known which clusters have moved to another one.
    const lost = await ownership.findLost();
    if (lost.length > 0) {
      const result = await deprecate(setup, lost);
      addRevisions('deprecated', result.revisions);
      unpublished.push(...result.unpublished);
    }
    if (unpublished.length > 0) {
      const actions = unpublished.map((head): Action => ({ head, type: 'remove', alone: true }));
      addResults((await transition(setup, actions, now)).results);
      for (const operation of checked) {
        const deleted = unpublished.find(
          (head) => head.cluster === operation.cluster && operation.definition.id.isSame(head.id, operation.id),
        );
        if (operation.type === 'deprecate' && deleted) {
          report('contentManagement_deleted', deleted);
        }
      }
    }
    if (transitions.length > 0) {
      const done = await transition(
        setup,
        transitions.map(({ action }) => action),
        now,
      );
      if (done.incomplete.length > 0) {
        for (const { head, elements } of done.incomplete) {
          for (const { field, locale } of toFields(elements)) {
            report('cluster_incomplete', head, [...field.split('.'), ...(locale === undefined ? [] : [locale])]);
          }
        }
        return toResult();
      }
      results = done.results;
    }
  } catch (error) {
    if (changes.length === 0) {
      throw error;
    }
    const [first] = transitions;
    reportError(error, first?.action.head ?? (checked[0] as Checked));
    return toResult();
  }
  addResults(results);
  const switched = new Map(results.map((result) => [formatRef(result.head), result.type]));
  for (const { action } of transitions) {
    const type = switched.get(formatRef(action.head));
    const success = type === 'published' ? 'contentManagement_saved' : 'contentManagement_deleted';
    report(type ? success : 'common_noChangesRequired', action.head);
  }
  return toResult();
}

/** Finishes everything that was interrupted. */
export async function repair(setup: Setup): Promise<number> {
  const heads = await setup.home.heads({ unfinished: true });
  await finish(setup, heads);
  return heads.length;
}
