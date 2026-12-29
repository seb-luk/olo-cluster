import type { ResultData } from 'olo-message';
import { type ClusterDefinition, getFields, getStorageKey } from './define-cluster.js';
import type { ClusterRef, Element, ElementChange } from './element.js';
import { Messages } from './messages.js';
import type { Head } from './module.js';
import type { Setup } from './setup.js';
import { change, finish, getModules, isUnfinished } from './transition.js';

/** How many clusters `rewrite` reads at once. */
const pageSize = 100;

/** The head for an id, after an interrupted publish or purge is finished. */
async function findFinished(setup: Setup, { name, id: idClass }: ClusterDefinition, id: unknown) {
  const find = async () =>
    (await setup.home.heads({ cluster: name, ids: [id] })).find((head) => idClass.isSame(head.id, id));
  const head = await find();
  if (!head || !isUnfinished(head)) {
    return head;
  }
  await finish(setup, [head]);
  return find();
}

/** Whether another cluster has the new id, also one that was removed, or whether something is stored at its place. */
async function isTaken(setup: Setup, head: Head, place: ClusterRef, id: unknown): Promise<boolean> {
  const { id: idClass } = setup.definitions.get(head.cluster) as ClusterDefinition;
  const [there, others] = await Promise.all([
    setup.home.heads({ refs: [place] }),
    setup.home.heads({ cluster: head.cluster, ids: [id] }),
  ]);
  return there.length > 0 || others.some((other) => !idClass.isSame(other.id, head.id));
}

/**
 * Gives a cluster another id. The home comes last, so that the same call finishes an interrupted one.
 *
 * Nothing else may use the databases meanwhile.
 */
export async function changeId(
  setup: Setup,
  definition: ClusterDefinition,
  from: unknown,
  to: unknown,
): Promise<ResultData<Head>> {
  const { name } = definition;
  const sourceOf = (id: unknown) => ({ source: `${name}/${definition.id.format(id)}` });
  const key = getStorageKey(definition, to);
  if (!key) {
    throw Messages.error('common_badRequest', { source: name, path: ['to'] });
  }
  const head = await findFinished(setup, definition, from);
  if (!head) {
    return Messages.result('common_notFound', undefined, sourceOf(from));
  }
  // The id may have other keys, which stay.
  const id = { ...(head.id as object), ...(to as object) };
  const place: ClusterRef = { cluster: name, key };
  if (await isTaken(setup, head, place, id)) {
    return Messages.result('contentManagement_idUnavailable', undefined, sourceOf(to));
  }

  const { home } = setup;
  const modules = getModules(setup, name);
  const fixed = modules.filter(({ move }) => !move);
  const left = await Promise.all(fixed.map((module) => module.read([{ from: head, state: 'all', locales: [] }])));
  if (!home.moveHead || left.flat().length > 0) {
    return Messages.result('contentManagement_partNotSupported', undefined, sourceOf(from));
  }
  for (const module of modules) {
    await module.move?.(head, place);
  }
  if (!modules.includes(home)) {
    await home.move?.(head, place);
  }
  if (!(await home.moveHead(head, { key, id }))) {
    throw new Error('A cluster has changed while it got another id. Nothing else may use the databases meanwhile.');
  }
  const [moved] = await home.heads({ refs: [place] });
  return Messages.result('contentManagement_saved', moved, sourceOf(id));
}

const withProperties = (value: unknown, properties: unknown): unknown => ({ ...(value as object), properties });

/**
 * Passes every stored value of a field through a function, in all clusters of a kind, also drafts and old values. For
 * a link, these are its properties. Returns how many values have changed.
 */
export async function rewrite(
  setup: Setup,
  definition: ClusterDefinition,
  path: string,
  getNew: (value: unknown) => unknown,
): Promise<number> {
  const field = getFields(definition).find((entry) => entry.path === path)?.field;
  const isLink = field?.kind === 'link' && !field.reverse;
  if (!field || !(isLink || field.kind === 'content')) {
    throw Messages.error('contentManagement_partNotSupported', { source: definition.name, path: [path] });
  }
  const getChange = (element: Element): ElementChange[] => {
    const old = isLink ? (element.value as { properties?: unknown } | undefined)?.properties : element.value;
    if (old === undefined) {
      return [];
    }
    const value = getNew(old);
    // The function may return a copy. It isn't a change if nothing in it is different.
    if (JSON.stringify(value) === JSON.stringify(old)) {
      return [];
    }
    return [{ type: 'update', element, set: { value: isLink ? withProperties(element.value, value) : value } }];
  };

  const module = setup.moduleFor(field.kind);
  let count = 0;
  let after: ClusterRef | undefined;
  for (;;) {
    // Without conditions, the home lists all heads, also those of removed clusters.
    const heads = await setup.home.heads({
      find: { cluster: definition.name, where: [], view: 'recent', limit: pageSize, ...(after && { after }) },
    });
    if (heads.length > 0) {
      const queries = heads.map((from) => ({ from, fields: [path], state: 'all' }) as const);
      count += (await change(module, queries, (elements) => elements.flatMap(getChange))).length;
    }
    const last = heads.at(-1);
    if (!last || heads.length < pageSize) {
      return count;
    }
    after = { cluster: last.cluster, key: last.key };
  }
}
