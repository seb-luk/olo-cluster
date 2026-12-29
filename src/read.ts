import { type ClusterDefinition, getFields } from './define-cluster.js';
import { type ClusterRef, type Element, formatRef } from './element.js';
import type { FieldKind, LinkField } from './fields.js';
import type { ElementQuery, Head } from './module.js';
import { getFollow, getLink, getSelected, getSteps, type RawSelection, type SelectedField } from './selection.js';
import type { Setup } from './setup.js';
import { createStamp } from './stamp.js';
import type { AvailableField, ClusterStamp, MissingField } from './types.js';
import { type ClusterState, getShown, getVisible, type View } from './view.js';

/** What the element of a link holds. */
export interface LinkValue {
  readonly properties?: unknown;
  /** The position in a list of links. */
  readonly order?: number;
}

/** A cluster to read, with everything found so far. */
interface Node {
  readonly head: Head;
  readonly view: View;
  readonly state: ClusterState;
  readonly selected: readonly SelectedField[];
  /** The links to follow further, for `$steps`. */
  readonly next?: NextStep;
  /** The clusters on the way here, so that a circle isn't followed forever. */
  readonly trail: ReadonlySet<string>;
  /** What the links lead to, by path. */
  readonly links: Map<string, Target[]>;
  nextTargets?: Target[];
  /** The stored links of the selected fields, for the stamp. */
  readonly ownLinks: Element[];
  /** There is nothing to read in the version of this cluster, so it has only its id. */
  readonly isEmpty?: true;
  /** Only if it was asked for. */
  available?: readonly AvailableField[];
}

interface NextStep {
  readonly paths: readonly string[];
  readonly selection: RawSelection;
  readonly steps: number;
}

interface Target {
  /** The link that led here, if there are several to follow. */
  readonly via?: string;
  readonly value: LinkValue;
  readonly head: Head;
  /** Only if fields of the target are selected. */
  readonly node?: Node;
}

/** One link of a node to follow. */
interface Step {
  readonly node: Node;
  readonly path: string;
  readonly field: LinkField;
  readonly selection: true | RawSelection;
  readonly steps: number;
  readonly add: (targets: Target[]) => void;
}

/** A cluster with its fields, before it gets its types. */
export interface ReadResult {
  readonly locale?: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly missing: readonly MissingField[];
  readonly available?: readonly AvailableField[];
  /** Only if the newest state was read. Linked clusters have one as well. */
  readonly stamp?: ClusterStamp;
}

/** What to read, for each cluster that was asked for. */
export interface ReadRequest {
  readonly head: Head;
  readonly view: View;
  readonly state: ClusterState;
}

/** Chooses another version for some clusters. */
export type VersionFor = (cluster: {
  readonly cluster: string;
  readonly id: Readonly<Record<string, unknown>>;
}) => 'current' | undefined;

/** The view for a cluster that a link leads to. */
const getOwnView = ({ cluster, id }: Head, view: View, versionFor: VersionFor | undefined): View =>
  versionFor?.({ cluster, id: id as Readonly<Record<string, unknown>> }) ?? view;

/** Whether a cluster has only drafts so far. */
const isUnpublished = (head: Head | undefined): boolean => head?.stage === 'draft' && !head.purging;

const isLink = (selected: SelectedField): selected is SelectedField & { readonly field: LinkField } =>
  selected.field.kind === 'link';

export const groupBy = <T>(items: readonly T[], getKey: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = getKey(item);
    const group = groups.get(key);
    if (group) {
      group.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  return groups;
};

const formatField = (ref: ClusterRef, field: string): string => JSON.stringify([formatRef(ref), field]);

const getDefinition = ({ definitions }: Setup, name: string): ClusterDefinition => {
  const definition = definitions.get(name);
  if (!definition) {
    throw new Error(`The cluster "${name}" isn't defined.`);
  }
  return definition;
};

/** The links to follow from a node: the selected ones, and the one that goes on. */
const getLinkSteps = (setup: Setup, node: Node): Step[] => {
  const own = node.selected.filter(isLink).map(
    ({ path, field, selection }): Step => ({
      node,
      path,
      field,
      selection,
      steps: getSteps(selection),
      add: (targets) => node.links.set(path, targets),
    }),
  );
  const { next } = node;
  // Another kind of cluster may not have the link. Then the way ends there.
  const further = (next?.paths ?? []).flatMap((path): Step[] => {
    const field = getLink(getDefinition(setup, node.head.cluster), path);
    if (!next || !field) {
      return [];
    }
    const add = (targets: Target[]): void => {
      const isNamed = getFollow(next.selection) !== undefined;
      node.nextTargets = [
        ...(node.nextTargets ?? []),
        ...targets.map((target) => (isNamed ? { ...target, via: path } : target)),
      ];
    };
    return [{ node, path, field, selection: next.selection, steps: next.steps, add }];
  });
  return [...own, ...further];
};

/** Reads one level of links: first the links, then the heads they lead to. Returns the clusters to go on with. */
async function readLinks(setup: Setup, steps: readonly Step[], versionFor?: VersionFor): Promise<Node[]> {
  const queries = steps.flatMap(({ node, path, field }): ElementQuery[] =>
    field.reverse
      ? setup
          .sourcesOf(node.head.cluster, field)
          // Each of these clusters has its own current version, which isn't known before its head.
          .map((source) => ({ to: node.head, ...source, state: 'all' }))
      : [{ from: node.head, fields: [path], state: node.state }],
  );
  const elements = queries.length > 0 ? await setup.home.read(queries) : [];
  const outgoing = groupBy(elements, ({ slot }) => formatField(slot, slot.field));
  const incoming = groupBy(
    elements.filter(({ slot }) => slot.target),
    ({ slot }) => JSON.stringify([formatRef(slot.target as ClusterRef), slot.cluster, slot.field]),
  );

  // For a reverse link, the link belongs to the other cluster.
  const found = steps.map(({ node, path, field }) => {
    if (!field.reverse) {
      const stored = outgoing.get(formatField(node.head, path)) ?? [];
      node.ownLinks.push(...stored);
      const own = getShown(stored, node.state);
      return own.flatMap((element) => (element.slot.target ? [{ ref: element.slot.target, elements: [element] }] : []));
    }
    const links = setup
      .sourcesOf(node.head.cluster, field)
      .flatMap((source) => incoming.get(JSON.stringify([formatRef(node.head), source.cluster, source.field])) ?? []);
    return [...groupBy(links, ({ slot }) => formatRef(slot)).values()].map((group) => ({
      ref: (group[0] as Element).slot,
      elements: group,
    }));
  });

  const refs = new Map(found.flat().map(({ ref }) => [formatRef(ref), { cluster: ref.cluster, key: ref.key }]));
  const heads = new Map(
    (refs.size > 0 ? await setup.home.heads({ refs: [...refs.values()] }) : []).map((head) => [formatRef(head), head]),
  );

  return steps.flatMap(({ node, path, field, selection, steps: count, add }, index) => {
    const targets = (found[index] ?? []).flatMap(({ ref, elements: links }): Target[] => {
      const head = heads.get(formatRef(ref));
      const view = head && getOwnView(head, node.view, versionFor);
      const found = head && view && getVisible(head, view);
      // Without it, the next save of the list would lose a link to a draft of somebody else.
      const isEmpty = !found && !field.reverse && node.state === 'latest' && isUnpublished(head) && view === 'current';
      const visible = found ?? (isEmpty ? { state: node.state } : undefined);
      const [link] = visible ? (field.reverse ? getShown(links, visible.state) : links) : [];
      if (!head || !view || !visible || !link) {
        return [];
      }
      const value = (link.value ?? {}) as LinkValue;
      if (selection === true) {
        return [{ value, head }];
      }
      const isCircle = node.trail.has(formatRef(head));
      return [
        {
          value,
          head,
          node: {
            head,
            view,
            state: visible.state,
            ...(isEmpty && { isEmpty }),
            selected: getSelected(getDefinition(setup, head.cluster), selection),
            ...(count > 1 &&
              !isCircle && { next: { paths: getFollow(selection) ?? [path], selection, steps: count - 1 } }),
            trail: new Set([...node.trail, formatRef(head)]),
            links: new Map(),
            ownLinks: [],
          },
        },
      ];
    });
    // A reverse link has the position that the target has in its own list, so it doesn't count.
    const position = (target: Target) => (field.reverse || field.sorted === false ? 0 : (target.value.order ?? 0));
    targets.sort((a, b) => position(a) - position(b) || (formatRef(a.head) < formatRef(b.head) ? -1 : 1));
    add(targets);
    return targets.flatMap(({ node: next }) => (next && !next.isEmpty ? [next] : []));
  });
}

/** Reads the values of all fields that aren't links, with one query to each module. */
async function readValues(
  setup: Setup,
  nodes: readonly Node[],
  locales: readonly string[],
): Promise<ReadonlyMap<string, Element[]>> {
  const kinds = ['property', 'content', 'asset'] as const satisfies readonly FieldKind[];
  const queries = new Map<ReturnType<Setup['moduleFor']>, ElementQuery[]>();
  for (const kind of kinds) {
    for (const node of nodes) {
      const fields = node.selected.filter(({ field }) => field.kind === kind).map(({ path }) => path);
      if (fields.length > 0) {
        const module = setup.moduleFor(kind);
        const query: ElementQuery = { from: node.head, fields, state: node.state, locales };
        queries.set(module, [...(queries.get(module) ?? []), query]);
      }
    }
  }
  const elements = await Promise.all([...queries].map(([module, own]) => module.read(own)));
  return groupBy(elements.flat(), ({ slot }) => formatField(slot, slot.field));
}

/**
 * Finds out which fields of the nodes have a value, with one query to each module and one for the heads that links
 * lead to. A link counts only if its target is visible, as in the fields of a result.
 */
async function readAvailable(setup: Setup, nodes: readonly Node[], versionFor?: VersionFor): Promise<void> {
  const own = nodes.map((node) => ({
    node,
    // A reverse link belongs to other clusters, and there can be any number of them.
    fields: getFields(getDefinition(setup, node.head.cluster)).filter(
      ({ field }) => field.kind !== 'link' || !field.reverse,
    ),
  }));
  const queries = new Map<ReturnType<Setup['moduleFor']>, ElementQuery[]>();
  for (const { node, fields } of own) {
    for (const module of new Set(fields.map(({ field }) => setup.moduleFor(field.kind)))) {
      const paths = fields.filter(({ field }) => setup.moduleFor(field.kind) === module).map(({ path }) => path);
      // No locale is needed, so that values with a language aren't loaded.
      const query: ElementQuery = { from: node.head, fields: paths, state: node.state, locales: [] };
      queries.set(module, [...(queries.get(module) ?? []), query]);
    }
  }
  const elements = (await Promise.all([...queries].map(([module, list]) => module.read(list)))).flat();
  const targets = new Map(elements.flatMap(({ slot: { target } }) => (target ? [[formatRef(target), target]] : [])));
  const heads = targets.size > 0 ? await setup.home.heads({ refs: [...targets.values()] }) : [];
  const headOf = new Map(heads.map((head) => [formatRef(head), head]));
  const byField = groupBy(elements, ({ slot }) => formatField(slot, slot.field));

  for (const { node, fields } of own) {
    const isShown = ({ slot: { target } }: Element): boolean => {
      const head = target && headOf.get(formatRef(target));
      return (
        target === undefined ||
        (head !== undefined && getVisible(head, getOwnView(head, node.view, versionFor)) !== undefined)
      );
    };
    node.available = fields.flatMap(({ path }): AvailableField[] => {
      const shown = getShown(byField.get(formatField(node.head, path)) ?? [], node.state).filter(isShown);
      const locales = shown.flatMap(({ slot }) => slot.locale ?? []).sort();
      return shown.length === 0 ? [] : [{ field: path, ...(locales.length > 0 && { locales }) }];
    });
  }
}

const setField = (fields: Record<string, unknown>, path: string, value: unknown): void => {
  const [name, inner] = path.split('.') as [string, string | undefined];
  if (inner === undefined) {
    fields[name] = value;
  } else {
    fields[name] = { ...(fields[name] as object | undefined), [inner]: value };
  }
};

const buildTarget = (
  { value, head, node, via }: Target,
  values: ReadonlyMap<string, Element[]>,
  locales: readonly string[],
): unknown => ({
  cluster: head.cluster,
  id: head.id,
  ...(via !== undefined && { via }),
  ...(value.properties !== undefined && { properties: value.properties }),
  ...(node && buildNode(node, values, locales)),
  ...(node?.nextTargets && { next: node.nextTargets.map((target) => buildTarget(target, values, locales)) }),
});

/** Reverse links can't be saved from the node, so they aren't part of its stamp. */
const stampOf = (node: Node, values: ReadonlyMap<string, Element[]>): ClusterStamp => {
  const paths = node.selected.filter(({ field }) => field.kind !== 'link' || !field.reverse).map(({ path }) => path);
  const elements = paths.flatMap((path) => values.get(formatField(node.head, path)) ?? []);
  return createStamp(paths, [...elements, ...node.ownLinks]);
};

/** Puts a cluster together: chooses its locale, and fills in the fields. */
const buildNode = (node: Node, values: ReadonlyMap<string, Element[]>, locales: readonly string[]): ReadResult => {
  const shown = new Map(
    node.selected
      .filter((selected) => !isLink(selected))
      .map(({ path }) => [path, getShown(values.get(formatField(node.head, path)) ?? [], node.state)]),
  );
  const available = new Set([...shown.values()].flat().map(({ slot }) => slot.locale));
  const locale = locales.find((one) => available.has(one));

  const fields: Record<string, unknown> = {};
  const missing: MissingField[] = [];
  for (const { path, field } of node.selected) {
    if (field.kind === 'link') {
      const targets = (node.links.get(path) ?? []).map((target) => buildTarget(target, values, locales));
      if (field.many || targets.length > 0) {
        setField(fields, path, field.many ? targets : targets[0]);
      }
      continue;
    }
    const elements = shown.get(path) ?? [];
    const element = elements.find(({ slot }) => slot.locale === undefined || slot.locale === locale);
    if (element) {
      setField(fields, path, element.value);
    } else if (elements.length > 0) {
      missing.push({ field: path, locales: elements.flatMap(({ slot }) => slot.locale ?? []).sort() });
    }
  }
  return {
    ...(locale !== undefined && { locale }),
    fields,
    missing,
    ...(node.available && { available: node.available }),
    ...(node.state === 'latest' && !node.isEmpty && { stamp: stampOf(node, values) }),
  };
};

/**
 * Reads the selected fields of clusters whose heads are known.
 *
 * Links are followed level by level, with one query for the links and one for the heads of each level. The values of
 * all levels come last, with one query to each module, and at the same time what is available.
 */
export async function readClusters(
  setup: Setup,
  requests: readonly ReadRequest[],
  selection: RawSelection,
  locales: readonly string[],
  { available = false, versionFor }: { readonly available?: boolean; readonly versionFor?: VersionFor } = {},
): Promise<ReadResult[]> {
  const roots = requests.map(
    ({ head, view, state }): Node => ({
      head,
      view,
      state,
      selected: getSelected(getDefinition(setup, head.cluster), selection),
      trail: new Set([formatRef(head)]),
      links: new Map(),
      ownLinks: [],
    }),
  );

  const nodes = [...roots];
  let level: readonly Node[] = roots;
  while (level.length > 0) {
    const steps = level.flatMap((node) => getLinkSteps(setup, node));
    level = steps.length > 0 ? await readLinks(setup, steps, versionFor) : [];
    nodes.push(...level);
  }

  const [values] = await Promise.all([
    readValues(setup, nodes, locales),
    available ? readAvailable(setup, nodes, versionFor) : undefined,
  ]);
  return roots.map((node) => buildNode(node, values, locales));
}
