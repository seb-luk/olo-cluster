import type { Element } from './element.js';
import { getRecent, isValidAt } from './lifecycle.js';
import type { Head, PublishedVersion } from './module.js';
import { Version, type VersionData, type VersionSelector } from './version.js';

/** Which state of all clusters a read shows. */
export type View = 'current' | 'recent' | { readonly at: number };

/** Which elements of one cluster to show: the latest, or those valid at a time. */
export type ClusterState = 'latest' | { readonly at: number };

/** A cluster as it appears in a view. */
export interface VisibleCluster {
  readonly state: ClusterState;
  /** The version that is shown, or the current one with unpublished changes. */
  readonly version?: PublishedVersion;
}

const latestOf = (versions: readonly PublishedVersion[]): PublishedVersion | undefined => versions.at(-1);

/**
 * The view for a cluster that is asked for directly. A version belongs to one cluster, so for all others it becomes
 * the time at which it was published. `undefined` if the cluster has no such version.
 */
export function getView(head: Head, selector: VersionSelector): View | undefined {
  if (selector === 'current' || selector === 'recent') {
    return selector;
  }
  // Arrays have a method `at`, so its name alone doesn't tell a time from a version.
  if (typeof selector.at === 'string') {
    return { at: Date.parse(selector.at) };
  }
  const version = head.versions.find((one) => Version.isSame(one.version, selector as VersionData));
  return version && { at: version.published };
}

/** How a cluster appears in a view, or `undefined` if it doesn't. Only finished versions count. */
export function getVisible(head: Head, view: View): VisibleCluster | undefined {
  if (head.purging) {
    return undefined;
  }
  if (view === 'recent') {
    return head.stage === 'removed' || head.stage === 'deprecated'
      ? undefined
      : { state: 'latest', version: latestOf(head.versions) };
  }
  const version = latestOf(
    view === 'current' ? head.versions : head.versions.filter(({ published }) => published <= view.at),
  );
  // The last version of a removed cluster is its removal.
  const isGone = head.stage === 'removed' && version === latestOf(head.versions);
  return version && !isGone ? { state: { at: version.published }, version } : undefined;
}

/** The elements of a cluster that belong to its state. */
export const getShown = (elements: readonly Element[], state: ClusterState): Element[] =>
  state === 'latest' ? getRecent(elements) : elements.filter((element) => isValidAt(element, state.at));
