import { type ClusterDefinition, getFields, sharesKey } from '../define-cluster.js';
import { type ClusterRef, type Element, type ElementChange, formatRef, formatSlot, type Slot } from '../element.js';
import { isValidAt } from '../lifecycle.js';
import type { ElementQuery, Head, HeadChange, HeadQuery, HomeModule, QueryState } from '../module.js';
import type { AssetData, AssetSource } from '../types.js';

const isInState = (state: QueryState, element: Element): boolean => {
  if (state === 'all') {
    return true;
  }
  return state === 'latest' ? element.stage !== 'removed' : isValidAt(element, state.at);
};

const matches = (query: ElementQuery, element: Element): boolean => {
  const { slot } = element;
  if (!isInState(query.state, element)) {
    return false;
  }
  if ('to' in query) {
    return (
      slot.cluster === query.cluster &&
      slot.field === query.field &&
      slot.target !== undefined &&
      formatRef(slot.target) === formatRef(query.to)
    );
  }
  return formatRef(slot) === formatRef(query.from) && (!query.fields || query.fields.includes(slot.field));
};

/** Whether a query asks for the value, and not only for the fact that there is one. */
const needsValue = (query: ElementQuery, { slot }: Element): boolean =>
  'to' in query || !query.locales || slot.locale === undefined || query.locales.includes(slot.locale);

/** Leaves out what is `undefined`, as a database does. */
const compact = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

const readAsset = async (source: AssetSource): Promise<AssetData> => {
  const reader = source.open().getReader();
  const parts: Uint8Array[] = [];
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    parts.push(part.value as Uint8Array);
  }
  const blob = new Blob(parts as Uint8Array<ArrayBuffer>[], { type: source.type });
  return { type: source.type, size: blob.size, open: async () => blob.stream() };
};

/**
 * Keeps clusters in memory, for specs. It holds every kind of field and can be the home.
 *
 * It is the reference for the other modules: they pass the same specs.
 *
 * @example
 * const module = memoryModule();
 */
export function memoryModule(): HomeModule {
  const elements = new Map<string, Element>();
  let heads = new Map<string, Head>();
  let definitions = new Map<string, ClusterDefinition>();
  let lastId = 0;

  const getDefinition = (cluster: string): ClusterDefinition => {
    const definition = definitions.get(cluster);
    if (!definition) {
      throw new Error(`There is no definition for the cluster "${cluster}". Was setup called?`);
    }
    return definition;
  };

  const isSameId = (cluster: string, a: unknown, b: unknown): boolean => getDefinition(cluster).id.isSame(a, b);

  const apply = (change: ElementChange): boolean => {
    if (change.type === 'add') {
      const slot = formatSlot(change.element.slot);
      const isTaken = [...elements.values()].some(
        ({ stage, ...other }) => stage === change.element.stage && formatSlot(other.slot) === slot,
      );
      if (change.element.stage !== 'removed' && isTaken) {
        return false;
      }
      lastId += 1;
      elements.set(`${lastId}`, compact({ ...change.element, id: `${lastId}`, revision: 1 }));
      return true;
    }

    const { id, revision } = change.element;
    const stored = elements.get(id);
    if (stored?.revision !== revision) {
      return false;
    }
    if (change.type === 'delete') {
      elements.delete(id);
    } else {
      // A change that sets the stage also sets its times, but TypeScript can't follow that through the spread.
      elements.set(id, compact({ ...stored, ...change.set, revision: revision + 1 } as Element));
    }
    return true;
  };

  const isAsset = ({ cluster, field }: Slot): boolean =>
    getFields(getDefinition(cluster)).some((entry) => entry.path === field && entry.field.kind === 'asset');

  /** Replaces the source of a file by its content. */
  const loadAsset = async (change: ElementChange): Promise<ElementChange> => {
    const { value } = change.type === 'add' ? change.element : change.type === 'update' ? change.set : {};
    if (value === undefined || !isAsset(change.element.slot)) {
      return change;
    }
    const asset = await readAsset(value as AssetSource);
    return change.type === 'add'
      ? { ...change, element: { ...change.element, value: asset } }
      : ({ ...change, set: { ...(change as { set: object }).set, value: asset } } as ElementChange);
  };

  const applyHead = (change: HeadChange): boolean => {
    const { head } = change;
    const ref = formatRef(head);
    if (change.type === 'add') {
      const isTaken = [...heads.values()].some(
        (other) => other.cluster === head.cluster && sharesKey(getDefinition(head.cluster), other.id, head.id),
      );
      if (heads.has(ref) || isTaken) {
        return false;
      }
      heads.set(ref, compact({ ...change.head, revision: 1 }));
      return true;
    }

    const stored = heads.get(ref);
    if (stored?.revision !== change.head.revision) {
      return false;
    }
    if (change.type === 'delete') {
      heads.delete(ref);
    } else {
      heads.set(ref, compact({ ...stored, ...change.set, revision: stored.revision + 1 }));
    }
    return true;
  };

  const isAt = (ref: ClusterRef, place: ClusterRef): boolean => formatRef(ref) === formatRef(place);

  return {
    holds: ['property', 'link', 'content', 'asset'],

    async setup(all) {
      definitions = new Map(all.map((definition) => [definition.name, definition]));
    },

    async read(queries) {
      return [...elements.values()].flatMap((element) => {
        const matching = queries.filter((query) => matches(query, element));
        if (matching.length === 0) {
          return [];
        }
        return matching.some((query) => needsValue(query, element)) ? [element] : [{ ...element, value: undefined }];
      });
    },

    async commit(changes) {
      // Files are read before the first change, so that the changes themselves can't be interrupted.
      const loaded = await Promise.all(changes.map(loadAsset));
      return changes.filter((_, index) => !apply(loaded[index] as ElementChange));
    },

    async heads(query: HeadQuery) {
      if ('find' in query) {
        // The engine checks the conditions.
        const { cluster, after, limit } = query.find;
        const own = [...heads].filter(([ref, head]) => head.cluster === cluster && (!after || ref > formatRef(after)));
        return own
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, limit)
          .map(([, head]) => head);
      }
      return [...heads.values()].filter((head) => {
        if ('unfinished' in query) {
          return head.publishing !== undefined || head.purging === true;
        }
        if ('any' in query) {
          return head === heads.values().next().value;
        }
        if ('refs' in query) {
          return query.refs.some((ref) => formatRef(ref) === formatRef(head));
        }
        return head.cluster === query.cluster && query.ids.some((id) => isSameId(head.cluster, head.id, id));
      });
    },

    async commitHeads(changes) {
      const before = new Map(heads);
      const refused = changes.filter((change) => !applyHead(change));
      if (refused.length > 0) {
        heads = before;
      }
      return refused;
    },

    async move(from, { cluster, key }) {
      for (const [id, element] of elements) {
        const { slot, revision } = element;
        const isOwn = isAt(slot, from);
        const isTarget = slot.target !== undefined && isAt(slot.target, from);
        if (isOwn || isTarget) {
          const moved = { ...slot, ...(isOwn && { cluster, key }), ...(isTarget && { target: { cluster, key } }) };
          elements.set(id, { ...element, slot: moved, revision: revision + 1 });
        }
      }
    },

    async moveHead(head, { key, id }) {
      const place = { cluster: head.cluster, key };
      const isTaken = [...heads.values()].some(
        (other) =>
          isAt(other, place) ||
          (other.cluster === head.cluster &&
            !isAt(other, head) &&
            sharesKey(getDefinition(head.cluster), other.id, id)),
      );
      const stored = heads.get(formatRef(head));
      if (isTaken || stored?.revision !== head.revision) {
        return false;
      }
      heads.delete(formatRef(head));
      heads.set(formatRef(place), { ...stored, key, id, revision: stored.revision + 1 });
      return true;
    },
  };
}
