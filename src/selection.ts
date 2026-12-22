import { type ClusterDefinition, getFields } from './define-cluster.js';
import type { LinkField, ValueField } from './fields.js';
import { Messages } from './messages.js';

/** A selection as it arrives, before it is checked. */
export type RawSelection = Readonly<Record<string, unknown>>;

/** One selected field with a value. */
export interface SelectedField {
  readonly path: string;
  readonly field: ValueField;
  /** What to read behind a link. `true` reads only ids. */
  readonly selection: true | RawSelection;
}

/** The key for the number of steps. A field can't have this name. */
const stepsKey = '$steps';

/** The key for the links to follow after the first step. */
const followKey = '$follow';

const isObject = (value: unknown): value is RawSelection =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasField = (definition: ClusterDefinition, name: string): boolean => Object.hasOwn(definition.fields, name);

/** How many steps to follow a link. */
export const getSteps = (selection: true | RawSelection): number =>
  selection === true ? 1 : ((selection[stepsKey] as number | undefined) ?? 1);

/** The paths of the links to follow after the first step, or `undefined` if it is always the same link. */
export const getFollow = (selection: true | RawSelection): readonly string[] | undefined =>
  selection === true ? undefined : (selection[followKey] as readonly string[] | undefined);

/** The link with this path, if this kind of cluster has it. */
export const getLink = (definition: ClusterDefinition, path: string): LinkField | undefined =>
  getFields(definition).flatMap((entry) =>
    entry.path === path && entry.field.kind === 'link' ? [entry.field] : [],
  )[0];

/** Whether each link can be reached from these kinds of clusters, by following only these links. */
const canFollow = (
  definitions: ReadonlyMap<string, ClusterDefinition>,
  names: readonly string[],
  paths: readonly unknown[],
): boolean => {
  const reached = new Set(names);
  const found = new Set<unknown>();
  // A set also visits what is added on the way.
  for (const name of reached) {
    const definition = definitions.get(name);
    for (const path of paths) {
      const link = definition && typeof path === 'string' ? getLink(definition, path) : undefined;
      if (link) {
        found.add(path);
        for (const target of link.to) {
          reached.add(target);
        }
      }
    }
  }
  return paths.length > 0 && found.size === paths.length;
};

/** The selected fields that this kind of cluster has. */
export function getSelected(definition: ClusterDefinition, selection: true | RawSelection): SelectedField[] {
  if (selection === true) {
    return [];
  }
  return Object.entries(selection).flatMap(([name, value]): SelectedField[] => {
    if (value === undefined || !hasField(definition, name)) {
      return [];
    }
    const field = definition.fields[name];
    if (field.kind !== 'group') {
      return [{ path: name, field, selection: value as true | RawSelection }];
    }
    return Object.entries(field.fields).flatMap(([inner, innerField]) => {
      const innerValue = value === true ? true : (value as RawSelection)[inner];
      return innerValue === undefined
        ? []
        : [{ path: `${name}.${inner}`, field: innerField, selection: innerValue as true | RawSelection }];
    });
  });
}

/** Checks a selection, because it may come from a request. Throws a `MessageError` that names the wrong part. */
export function checkSelection(
  definitions: ReadonlyMap<string, ClusterDefinition>,
  names: readonly string[],
  selection: unknown,
  path: readonly string[] = [],
): void {
  const fail = (at: readonly string[]): never => {
    throw Messages.error('contentManagement_partNotSupported', { path: ['select', ...at] });
  };
  const checkLink = (field: LinkField, value: unknown, at: readonly string[]): void => {
    if (value === true) {
      return;
    }
    const { [stepsKey]: steps, [followKey]: follow, ...rest } = isObject(value) ? value : fail(at);
    if (steps !== undefined && !(Number.isSafeInteger(steps) && (steps as number) > 0)) {
      fail([...at, stepsKey]);
    }
    // Without a number of steps there is only the first one, so the links would be ignored.
    if (
      follow !== undefined &&
      !(steps !== undefined && Array.isArray(follow) && canFollow(definitions, field.to, follow))
    ) {
      fail([...at, followKey]);
    }
    checkSelection(definitions, field.to, rest, at);
  };
  const checkValue = (field: ValueField, value: unknown, at: readonly string[]): void => {
    if (value === undefined) {
      return;
    }
    if (field.kind === 'link') {
      checkLink(field, value, at);
    } else if (value !== true) {
      fail(at);
    }
  };

  for (const [name, value] of Object.entries(isObject(selection) ? selection : fail(path))) {
    const at = [...path, name];
    // Behind a link with several kinds of targets, one of them has to know the field.
    const owners = names
      .flatMap((key) => definitions.get(key) ?? [])
      .filter((definition) => hasField(definition, name));
    if (owners.length === 0) {
      fail(at);
    }
    for (const { fields } of owners) {
      const field = fields[name];
      if (field.kind !== 'group') {
        checkValue(field, value, at);
      } else if (value !== true && value !== undefined) {
        for (const [inner, innerValue] of Object.entries(isObject(value) ? value : fail(at))) {
          const innerField = Object.hasOwn(field.fields, inner) ? field.fields[inner] : fail([...at, inner]);
          checkValue(innerField, innerValue, [...at, inner]);
        }
      }
    }
  }
}
