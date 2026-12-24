import {
  type Element,
  type ElementChange,
  type ElementState,
  type ElementUpdate,
  formatSlot,
  type Slot,
} from './element.js';
import { Version, type VersionData } from './version.js';

/** What happens to the values of a cluster. */
export type LifecycleAction =
  | {
      readonly type: 'save';
      readonly slot: Slot;
      readonly value: unknown;
      /** The current version, or `null` if nothing is published yet. */
      readonly base: VersionData | null;
      /** Whether the value can be published. */
      readonly complete: boolean;
      /** Whether two values are the same. By default their JSON is compared. */
      readonly isSame?: (a: unknown, b: unknown) => boolean;
    }
  | { readonly type: 'remove'; readonly slot: Slot; readonly base: VersionData | null }
  /** Sets or removes a value that has no versions. It applies at once. */
  | { readonly type: 'set'; readonly slot: Slot; readonly value: unknown }
  /** Drops all unpublished changes. */
  | { readonly type: 'discard' }
  /** Publishes all changes that are based on an earlier version. */
  | { readonly type: 'publish'; readonly version: VersionData; readonly time: number }
  /** Removes all values, because the whole cluster is going to be removed. They stay public until then. */
  | { readonly type: 'deprecateAll'; readonly base: VersionData | null }
  /** Ends all published values and drops all drafts, because the whole cluster is removed. */
  | { readonly type: 'removeAll'; readonly time: number };

/** Compares JSON values. The order of the keys of an object doesn't matter. */
const isSameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const [left, right] = [a, b].map((value) => Object.entries(value).filter(([, item]) => item !== undefined));
  return (
    left.length === right.length &&
    left.every(([key, item]) => Object.hasOwn(b, key) && isSameJson(item, (b as Record<string, unknown>)[key]))
  );
};

const isDraft = ({ stage }: Element): boolean => stage === 'draft';

/** Whether the element is `public` or `deprecated`. */
const isPublished = ({ stage }: Element): boolean => stage === 'public' || stage === 'deprecated';

/** The latest one comes first. */
const byTime = (a: ElementState, b: ElementState): number => (b.published ?? 0) - (a.published ?? 0);

const groupBySlot = (elements: readonly Element[]): Element[][] => [
  ...elements
    .reduce((slots, element) => {
      const slot = formatSlot(element.slot);
      return slots.set(slot, [...(slots.get(slot) ?? []), element]);
    }, new Map<string, Element[]>())
    .values(),
];

const update = (element: Element, set: ElementUpdate): ElementChange => ({ type: 'update', element, set });
const remove = (element: Element): ElementChange => ({ type: 'delete', element });

/** Ends a published value. It keeps the time from which it was public. One without a time was always public. */
const end = (element: Element, time: number): ElementChange =>
  update(element, { stage: 'removed', published: element.published ?? 0, removed: time, base: undefined });

/** Marks a public element as removed with the next version. */
const deprecate = (element: Element, base: VersionData | null): ElementChange[] =>
  element.stage === 'public' ? [update(element, { stage: 'deprecated', published: element.published, base })] : [];

/** Makes a deprecated element public again. */
const restore = (element: Element): ElementChange[] =>
  element.stage === 'deprecated'
    ? [update(element, { stage: 'public', published: element.published, base: undefined })]
    : [];

const planPublish = (elements: readonly Element[], version: VersionData, time: number): ElementChange[] => {
  const isEarlier = ({ base }: Element): boolean => !base || Version.compare(base, version) < 0;

  // If an earlier attempt stopped halfway, the draft may be public already, but not the old value removed. Another draft
  // was then saved too late for this version, by somebody who hadn't seen that it was coming. It waits for the next one.
  const isPublic = elements.some(({ published }) => published === time);
  const drafts = isPublic
    ? []
    : elements.filter((element) => isDraft(element) && isEarlier(element) && element.complete !== false);
  const isReplaced = isPublic || drafts.length > 0;
  const outdated = elements.filter(
    (element) =>
      isPublished(element) &&
      element.published !== time &&
      (isReplaced || (element.stage === 'deprecated' && isEarlier(element))),
  );
  return [
    ...drafts.map((element) =>
      update(element, { stage: 'public', published: time, base: undefined, complete: undefined }),
    ),
    ...outdated.map((element) => end(element, time)),
  ];
};

/**
 * Works out which elements an action changes. This is the only place that knows the rules of the lifecycle.
 *
 * It needs all elements of the slots concerned that aren't removed. The changes start from their current state,
 * so an action that was interrupted can be planned again, and one that is done gives no changes.
 */
export function plan(action: LifecycleAction, elements: readonly Element[]): ElementChange[] {
  if (action.type === 'publish') {
    return groupBySlot(elements).flatMap((slot) => planPublish(slot, action.version, action.time));
  }
  if (action.type === 'discard') {
    return elements.flatMap((element) => (isDraft(element) ? [remove(element)] : restore(element)));
  }

  if (action.type === 'deprecateAll') {
    // A value without a time has no versions, so it has no stages either. It ends with the cluster.
    return elements.flatMap((element) => {
      if (isDraft(element)) {
        return [remove(element)];
      }
      return element.published === undefined ? [] : deprecate(element, action.base);
    });
  }

  if (action.type === 'removeAll') {
    return elements.flatMap((element) => {
      if (isDraft(element)) {
        return [remove(element)];
      }
      return isPublished(element) ? [end(element, action.time)] : [];
    });
  }

  const slot = formatSlot(action.slot);
  const own = elements.filter((element) => formatSlot(element.slot) === slot);
  const drafts = own.filter(isDraft);
  const [published] = own.filter(isPublished).sort(byTime);

  if (action.type === 'set') {
    if (action.value === undefined) {
      return own.filter(({ stage }) => stage !== 'removed').map(remove);
    }
    if (!published) {
      return [
        ...drafts.map(remove),
        { type: 'add', element: { slot: action.slot, stage: 'public', value: action.value } },
      ];
    }
    return isSameJson(published.value, action.value) ? [] : [update(published, { value: action.value })];
  }

  if (action.type === 'remove') {
    return [...drafts.map(remove), ...(published ? deprecate(published, action.base) : [])];
  }

  const { value, base, complete, isSame = isSameJson } = action;
  if (published && isSame(published.value, value)) {
    return [...drafts.map(remove), ...restore(published)];
  }
  const [draft] = drafts;
  if (draft && draft.complete === complete && isSame(draft.value, value)) {
    return [];
  }
  return draft
    ? [update(draft, { value, base, complete })]
    : [{ type: 'add', element: { slot: action.slot, stage: 'draft', base, complete, value } }];
}

/** Whether a value was valid at a time. */
export function isValidAt({ stage, published, removed }: ElementState, time: number): boolean {
  if (stage === 'draft') {
    return false;
  }
  return (published === undefined || published <= time) && (removed === undefined || time < removed);
}

/** The elements that editors see: the newest of each slot, without those that are deprecated or removed. */
export function getRecent(elements: readonly Element[]): Element[] {
  return groupBySlot(elements).flatMap((slot) => {
    const newest = slot.find(isDraft) ?? slot.filter(isPublished).sort(byTime)[0];
    return newest && newest.stage !== 'deprecated' ? [newest] : [];
  });
}
