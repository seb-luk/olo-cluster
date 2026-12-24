import { type ClusterDefinition, getFields } from './define-cluster.js';
import { type ClusterRef, type Element, type ElementChange, formatRef, type Slot } from './element.js';
import type { ContentField, LinkField } from './fields.js';
import { type FieldInput, findReferences, type LinkInput } from './input.js';
import { getRecent, plan } from './lifecycle.js';
import { Messages } from './messages.js';
import type { ClusterModule, ElementQuery, Head } from './module.js';
import type { LinkValue } from './read.js';
import type { Setup } from './setup.js';
import { hasChanged } from './stamp.js';
import { change, getCurrent } from './transition.js';
import type { ClusterStamp } from './types.js';
import type { VersionData } from './version.js';

/** A target of a link that exists. */
interface LinkTo {
  readonly ref: ClusterRef;
  readonly properties?: unknown;
}

/** Finds the place where the target of a link is stored. */
export type FindTarget = (target: LinkInput) => ClusterRef | undefined;

/** Looks up all targets at once. `created` are clusters that will exist by the time the links are saved. */
export async function findTargets(
  setup: Setup,
  targets: readonly LinkInput[],
  created: readonly { readonly ref: ClusterRef; readonly id: unknown }[] = [],
): Promise<FindTarget> {
  const found = new Map<string, readonly { readonly ref: ClusterRef; readonly id: unknown }[]>();
  await Promise.all(
    [...new Set(targets.map(({ cluster }) => cluster))].map(async (cluster) => {
      const ids = targets.filter((target) => target.cluster === cluster).map(({ id }) => id);
      const heads = (await setup.home.heads({ cluster, ids })).filter(
        ({ stage, publishing, purging }) => stage !== 'removed' && !(stage === 'deprecated' && publishing) && !purging,
      );
      found.set(cluster, [
        ...heads.map(({ key, id }) => ({ ref: { cluster, key }, id })),
        ...created.filter(({ ref }) => ref.cluster === cluster),
      ]);
    }),
  );
  return ({ cluster, id }) =>
    found.get(cluster)?.find((one) => setup.definitions.get(cluster)?.id.isSame(one.id, id))?.ref;
}

/** Throws a `MessageError` if a target doesn't exist. */
export function checkTargets(definition: ClusterDefinition, targets: readonly LinkInput[], find: FindTarget): void {
  const unknown = targets.find((target) => !find(target));
  if (unknown) {
    throw Messages.error('contentManagement_referencedContentNotFound', {
      source: definition.name,
      path: ['fields', ...unknown.path],
    });
  }
}

/** All targets that saving these fields needs. */
export const getTargets = (setup: Setup, definition: ClusterDefinition, fields: readonly FieldInput[]): LinkInput[] =>
  fields.flatMap((input) => {
    if (input.kind === 'links') {
      return [...input.add];
    }
    return input.field.kind === 'content'
      ? [
          ...findReferences(
            setup.definitions,
            definition,
            { path: input.path, field: input.field },
            input.value,
          ).values(),
        ].flat()
      : [];
  });

/** The changes that turn the links of a field into the new ones. */
const planLinks = (
  head: Head,
  { path, field }: { readonly path: string; readonly field: LinkField },
  elements: readonly Element[],
  base: VersionData | null,
  { add, isRemoved }: { readonly add: readonly LinkTo[]; readonly isRemoved: (ref: ClusterRef) => boolean },
  replace: boolean,
): ElementChange[] => {
  const own = elements.filter(({ slot }) => slot.field === path);
  const recent = getRecent(own);
  const orders = new Map(
    recent.map(({ slot, value }) => [formatRef(slot.target as ClusterRef), (value as LinkValue).order ?? 0]),
  );
  let last = Math.max(-1, ...orders.values());
  const toSlot = (target: ClusterRef): Slot => ({
    cluster: head.cluster,
    key: head.key,
    field: path,
    target: { cluster: target.cluster, key: target.key },
  });

  // If a target is given twice, the last one counts.
  const targets = new Map(add.map((target) => [formatRef(target.ref), target]));
  const saved = [...targets.values()].flatMap(({ ref, properties }, index) => {
    const known = orders.get(formatRef(ref));
    const order = replace ? index : (known ?? ++last);
    const value: LinkValue = {
      ...(properties !== undefined && { properties }),
      ...(field.many && field.sorted !== false && { order }),
    };
    const slot = toSlot(ref);
    return field.versioned
      ? plan({ type: 'save', slot, value, base, complete: true }, own)
      : plan({ type: 'set', slot, value }, own);
  });
  const removed = recent.flatMap(({ slot }) => {
    const target = slot.target as ClusterRef;
    const isGone = !targets.has(formatRef(target)) && (replace || isRemoved(target));
    if (!isGone) {
      return [];
    }
    const gone = toSlot(target);
    return plan(
      field.versioned ? { type: 'remove', slot: gone, base } : { type: 'set', slot: gone, value: undefined },
      own,
    );
  });
  return [...removed, ...saved];
};

/** Thrown if somebody else has changed a field since it was read. */
export class ConflictError extends Error {
  override readonly name = 'ConflictError';
}

/** A field that was saved. */
export interface SavedField {
  readonly field: string;
  readonly locale?: string;
}

/** What a save has done. If `error` is set, only the listed fields are saved. */
export interface SaveResult {
  readonly saved: readonly SavedField[];
  readonly error?: unknown;
}

/** One store and what to do there. */
interface Work {
  readonly module: ClusterModule;
  readonly fields: readonly FieldInput[];
}

/** The fields by store. The home comes last, so that links lead from contents that are saved already. */
const getWork = (setup: Setup, fields: readonly FieldInput[]): Work[] => {
  const modules = new Map<ClusterModule, FieldInput[]>();
  for (const input of fields) {
    const module = setup.moduleFor(input.field.kind);
    modules.set(module, [...(modules.get(module) ?? []), input]);
  }
  return [...modules]
    .map(([module, own]) => ({ module, fields: own }))
    .sort((a, b) => Number(a.module === setup.home) - Number(b.module === setup.home));
};

const getLocale = (input: FieldInput): string | undefined => (input.kind === 'value' ? input.locale : undefined);

const toSaved = (input: FieldInput): SavedField => {
  const locale = getLocale(input);
  return { field: input.path, ...(locale !== undefined && { locale }) };
};

const planField = (head: Head, input: FieldInput, elements: readonly Element[], find: FindTarget): ElementChange[] => {
  const base = getCurrent(head);
  if (input.kind === 'links') {
    const toRefs = (targets: readonly LinkInput[]): LinkTo[] =>
      targets.flatMap((target) => {
        const ref = find(target);
        return ref ? [{ ref, properties: target.properties }] : [];
      });
    // A target may be gone by now, so links to remove are also recognised by their id.
    const gone = new Set(toRefs(input.remove).map(({ ref }) => formatRef(ref)));
    const change = { add: toRefs(input.add), isRemoved: (ref: ClusterRef) => gone.has(formatRef(ref)) };
    return planLinks(head, input, elements, base, change, input.replace);
  }
  const { path, field, locale, value, complete } = input;
  const slot: Slot = { cluster: head.cluster, key: head.key, field: path, ...(locale !== undefined && { locale }) };
  if (field.kind === 'property' && !field.versioned) {
    return plan({ type: 'set', slot, value }, elements);
  }
  if (value === undefined) {
    return plan({ type: 'remove', slot, base }, elements);
  }
  // Files aren't compared, because that would mean to read both.
  const isSame = field.kind === 'asset' ? () => false : undefined;
  return plan({ type: 'save', slot, value, base, complete, isSame }, elements);
};

/** Brings the link fields up to date that follow the ids in contents. */
async function saveReferences(
  setup: Setup,
  definition: ClusterDefinition,
  head: Head,
  fields: readonly FieldInput[],
): Promise<SavedField[]> {
  const changed = new Set(
    fields.flatMap(({ field }) => (field.kind === 'content' ? Object.keys(field.references) : [])),
  );
  if (changed.size === 0) {
    return [];
  }
  // A link stays as long as the content refers to its target in any language.
  const contents = getFields(definition).filter(
    (entry): entry is { path: string; field: ContentField } =>
      entry.field.kind === 'content' && Object.keys(entry.field.references).some((link) => changed.has(link)),
  );
  const elements = getRecent(
    await setup.moduleFor('content').read([{ from: head, fields: contents.map(({ path }) => path), state: 'latest' }]),
  );
  const targets = new Map([...changed].map((link) => [link, [] as LinkInput[]]));
  for (const content of contents) {
    for (const { value } of elements.filter(({ slot }) => slot.field === content.path)) {
      for (const [link, found] of findReferences(setup.definitions, definition, content, value)) {
        targets.get(link)?.push(...found);
      }
    }
  }
  const find = await findTargets(setup, [...targets.values()].flat());
  const links = getFields(definition).filter(({ path }) => changed.has(path));
  await change(setup.home, [{ from: head, fields: links.map(({ path }) => path), state: 'latest' }], (latest) =>
    links.flatMap(({ path, field }) =>
      planField(
        head,
        { kind: 'links', path, field: field as LinkField, replace: true, add: targets.get(path) ?? [], remove: [] },
        latest,
        find,
      ),
    ),
  );
  return links.map(({ path }) => ({ field: path }));
}

const toQueries = (head: Head, fields: readonly FieldInput[], locales?: readonly string[]): ElementQuery[] => [
  { from: head, fields: fields.map(({ path }) => path), state: 'latest', ...(locales && { locales }) },
];

const isOutdated = (stamp: ClusterStamp, fields: readonly FieldInput[], elements: readonly Element[]): boolean =>
  fields.some((input) => hasChanged(stamp, { field: input.path, locale: getLocale(input) }, elements));

/** Whether one of the fields has changed in any store since the stamp was made. */
export async function hasConflict(
  setup: Setup,
  head: Head,
  fields: readonly FieldInput[],
  stamp: ClusterStamp,
): Promise<boolean> {
  const results = await Promise.all(
    getWork(setup, fields).map(async ({ module, fields: own }) =>
      isOutdated(stamp, own, await module.read(toQueries(head, own, []))),
    ),
  );
  return results.includes(true);
}

/**
 * Saves fields as drafts, one store after the other. A conflict in a later store leaves the changes in the earlier
 * ones behind, so {@link hasConflict} has to look at all of them first.
 *
 * Throws if nothing could be saved: a `ConflictError` if a field has changed since the stamp was made, and otherwise
 * what the store has thrown.
 */
export async function saveFields(
  setup: Setup,
  definition: ClusterDefinition,
  head: Head,
  fields: readonly FieldInput[],
  find: FindTarget,
  stamp?: ClusterStamp,
): Promise<SaveResult> {
  const work = getWork(setup, fields);
  const saved: SavedField[] = [];
  try {
    for (const { module, fields: own } of work) {
      const locales = own.flatMap((input) => getLocale(input) ?? []);
      let planned = new Set<string>();
      await change(module, toQueries(head, own, locales), (elements, attempt) => {
        if (attempt === 0) {
          if (stamp && isOutdated(stamp, own, elements)) {
            throw new ConflictError('The cluster has changed since it was read.');
          }
        } else if (stamp && own.some(({ path }) => Object.hasOwn(stamp, path) && planned.has(path))) {
          // Somebody was faster between reading and saving.
          throw new ConflictError('The cluster has changed while it was saved.');
        }
        const changes = own.flatMap((input) => planField(head, input, elements, find));
        planned = new Set(changes.map(({ element }) => element.slot.field));
        return changes;
      });
      saved.push(...own.map(toSaved));
    }
    saved.push(...(await saveReferences(setup, definition, head, fields)));
  } catch (error) {
    if (saved.length === 0) {
      throw error;
    }
    return { saved, error };
  }
  return { saved };
}
