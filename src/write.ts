import type { Logger } from 'olo-logger';
import { type MessageData, MessageError, type ResultData } from 'olo-message';
import type { ClusterDefinition } from './define-cluster.js';
import { type ClusterRef, type Element, formatRef } from './element.js';
import { type FieldInput, parseFields, toRef } from './input.js';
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
import { applyToAll, finish, isUnfinished, type Transition, transition } from './transition.js';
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
      readonly type: 'publish' | 'discard' | 'remove' | 'purge';
      readonly cluster: string;
      readonly id: unknown;
      readonly major?: boolean;
    };

/** What has changed in one cluster. */
export interface ClusterChange {
  readonly cluster: string;
  /** The complete plain id. */
  readonly id: unknown;
  readonly type: 'created' | 'saved' | 'discarded' | 'published' | 'removed' | 'purged';
  /** The new version, if it was published. */
  readonly version?: VersionData;
  /** The fields that were saved, discarded or published. A field in two languages is listed twice. */
  readonly fields: readonly SavedField[];
}

/** An operation whose input is checked. */
type Checked = Operation & { readonly definition: ClusterDefinition; readonly input: readonly FieldInput[] };

const toFields = (elements: readonly Element[]): SavedField[] => [
  ...new Map(
    elements.map(({ slot: { field, locale } }) => [
      JSON.stringify([field, locale ?? null]),
      { field, ...(locale !== undefined && { locale }) },
    ]),
  ).values(),
];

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
 * Runs operations together: new clusters first, then what is saved and discarded in the given order, and at the end
 * everything that is published, removed or purged at once. It stops at the first one that doesn't succeed.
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
      return { ...operation, definition, input };
    }),
  );
  const created = checked
    .filter(({ type }) => type === 'create')
    .map(({ definition, id }) => ({ ref: toRef(definition, id), id, definition }));

  const finders = await Promise.all(
    checked.map(async ({ definition, input }): Promise<FindTarget> => {
      const needed = getTargets(setup, definition, input);
      const removed = input.flatMap((one) => (one.kind === 'links' ? one.remove : []));
      const find = await findTargets(setup, [...needed, ...removed], created);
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

  // Look at everything that has a stamp first, so that a conflict doesn't leave half of the changes behind.
  await Promise.all(
    checked.map(async (operation) => {
      if (operation.type !== 'save' || !operation.stamp) {
        return;
      }
      const { definition, id, input, stamp } = operation;
      const head = await findHead(setup, definition, id);
      if (!head) {
        report('common_notFound', operation);
      } else if (await hasConflict(setup, head, input, stamp)) {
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

  const transitions: { readonly operation: Checked; readonly transition: Transition }[] = [];
  for (const [index, operation] of checked.entries()) {
    const { type, definition, input, id } = operation;
    const head = await findHead(setup, definition, id, type === 'purge');
    if (!head) {
      report('common_notFound', operation);
      return stop();
    }
    if (type === 'publish' || type === 'remove' || type === 'purge') {
      transitions.push({ operation, transition: { head, type, major: operation.major } });
      continue;
    }

    const base = { cluster: head.cluster, id: head.id };
    try {
      if (type === 'discard') {
        const discarded = await applyToAll(setup, head, { type: 'discard' });
        const elements = discarded.map(({ element }) => element as Element);
        changes.push({ ...base, type: 'discarded', fields: toFields(elements) });
        report(elements.length > 0 ? 'contentManagement_saved' : 'common_noChangesRequired', base);
        continue;
      }
      const stamp = 'stamp' in operation ? operation.stamp : undefined;
      const result = await saveFields(setup, definition, head, input, finders[index] as FindTarget, stamp);
      changes.push({ ...base, type: type === 'create' ? 'created' : 'saved', fields: result.saved });
      if (result.error !== undefined) {
        reportError(result.error, base);
        return stop();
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

  if (transitions.length > 0) {
    let done: Awaited<ReturnType<typeof transition>>;
    try {
      done = await transition(
        setup,
        transitions.map((one) => one.transition),
        now,
      );
    } catch (error) {
      if (changes.length === 0) {
        throw error;
      }
      reportError(error, transitions[0]?.transition.head as Head);
      return toResult();
    }
    const { results, incomplete } = done;
    if (incomplete.length > 0) {
      for (const { head, elements } of incomplete) {
        for (const { field, locale } of toFields(elements)) {
          report('cluster_incomplete', head, [...field.split('.'), ...(locale === undefined ? [] : [locale])]);
        }
      }
      return toResult();
    }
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
    const switched = new Set(results.map(({ head }) => formatRef(head)));
    for (const { operation, transition: one } of transitions) {
      const isDone = switched.has(formatRef(one.head as ClusterRef));
      const success = operation.type === 'publish' ? 'contentManagement_saved' : 'contentManagement_deleted';
      report(isDone ? success : 'common_noChangesRequired', one.head);
    }
  }
  return toResult();
}

/** Finishes everything that was interrupted. */
export async function repair(setup: Setup): Promise<number> {
  const heads = await setup.home.heads({ unfinished: true });
  await finish(setup, heads);
  return heads.length;
}
