import type { Stage } from './stage.js';
import type { VersionData } from './version.js';

/** Where a cluster is stored: the name of its definition and the values of its `storeBy` key. */
export interface ClusterRef {
  readonly cluster: string;
  readonly key: readonly string[];
}

/** What can have one value at a time: a field of a cluster, with its locale or its link target if it has one. */
export interface Slot extends ClusterRef {
  /** The path of the field, such as `metaData.text`. */
  readonly field: string;
  readonly locale?: string;
  readonly target?: ClusterRef;
}

/**
 * The stage of an element with its times, in milliseconds.
 *
 * A removed value always has both: from when to when it was public.
 */
type Period =
  | {
      readonly stage: Exclude<Stage, 'removed'>;
      /** Since when the value is valid. A public value without it is always valid. */
      readonly published?: number;
      readonly removed?: undefined;
    }
  | {
      readonly stage: 'removed';
      /** Since when the value was valid. */
      readonly published: number;
      /** Since when it isn't valid any more. */
      readonly removed: number;
    };

interface ElementContent {
  /**
   * The version that was current when a draft was saved or a value was removed, or `null` if there was none.
   * Publishing a version takes only changes that are based on an earlier one.
   */
  readonly base?: VersionData | null;
  /** `false` if a draft can't be published yet. */
  readonly complete?: boolean;
  readonly value: unknown;
}

/** The part of an element that its lifecycle changes. */
export type ElementState = ElementContent & Period;

/** New values for parts of an element. `undefined` removes one. */
export type ElementUpdate = Partial<ElementContent> & (Period | { readonly stage?: undefined });

/** A new element, before it is stored. */
export type NewElement = ElementState & { readonly slot: Slot };

/** One value of a slot, as a module returns it. */
export type Element = NewElement & {
  /** Names the element within its module. Only the module knows what it means. */
  readonly id: string;
  /** Changes with every change to the element. */
  readonly revision: number;
};

/** A change to one element. A module refuses it if the element has changed since it was read. */
export type ElementChange =
  | { readonly type: 'add'; readonly element: NewElement }
  /** Sets the given parts. `undefined` removes one. */
  | { readonly type: 'update'; readonly element: Element; readonly set: ElementUpdate }
  | { readonly type: 'delete'; readonly element: Element };

/** A text that is the same for two references to the same cluster. */
export const formatRef = ({ cluster, key }: ClusterRef): string => JSON.stringify([cluster, ...key]);

/** A text that is the same for two slots that are the same. */
export const formatSlot = (slot: Slot): string =>
  JSON.stringify([formatRef(slot), slot.field, slot.locale ?? null, slot.target ? formatRef(slot.target) : null]);
