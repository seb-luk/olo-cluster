import type { Element, Slot } from './element.js';
import type { ClusterStamp } from './types.js';

/** The key of a slot in a stamp. All targets of a link field share one. */
const toKey = ({ field, locale }: Pick<Slot, 'field' | 'locale'>): string =>
  locale === undefined ? field : `${field}@${locale}`;

/** The state of the elements of some fields. A field without elements is part of it as well. */
export function createStamp(fields: readonly string[], elements: readonly Element[]): ClusterStamp {
  const tokens = new Map(fields.map((field) => [field, [] as string[]]));
  for (const { slot, stage, id, revision } of elements) {
    if (stage !== 'removed' && fields.includes(slot.field)) {
      const key = toKey(slot);
      tokens.set(key, [...(tokens.get(key) ?? []), `${id}:${revision}`]);
    }
  }
  return Object.fromEntries([...tokens].map(([key, parts]) => [key, parts.sort().join()]));
}

/** Whether a field has changed since the stamp was made. Fields that weren't read then don't count. */
export function hasChanged(
  stamp: ClusterStamp,
  slot: Pick<Slot, 'field' | 'locale'>,
  elements: readonly Element[],
): boolean {
  if (!Object.hasOwn(stamp, slot.field)) {
    return false;
  }
  const key = toKey(slot);
  return (stamp[key] ?? '') !== (createStamp([slot.field], elements)[key] ?? '');
}
