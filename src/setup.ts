import type { ClusterDefinition } from './define-cluster.js';
import { getFields } from './define-cluster.js';
import type { FieldKind, LinkField } from './fields.js';
import type { ClusterModule, HomeModule } from './module.js';

/** Where a link is stored: the kind of cluster it starts at, and the field there. */
export interface LinkSource {
  readonly cluster: string;
  readonly field: string;
}

/** The definitions and modules of an app, checked against each other. */
export interface Setup {
  readonly definitions: ReadonlyMap<string, ClusterDefinition>;
  readonly home: HomeModule;
  /** The module that holds a kind of field. */
  moduleFor(kind: FieldKind): ClusterModule;
  /** The fields that store the links which a reverse link shows. */
  sourcesOf(cluster: string, link: LinkField): readonly LinkSource[];
}

/** Names of the methods beside the clusters. */
const reservedNames = ['setup', 'write', 'repair'];

export const isHome = (module: ClusterModule): module is HomeModule => 'heads' in module && 'commitHeads' in module;

/**
 * Chooses the home and the module for each kind of field. Throws a `TypeError` if the definitions don't fit together,
 * or if no module can hold a field.
 */
export function createSetup(all: readonly ClusterDefinition[], modules: readonly ClusterModule[]): Setup {
  const definitions = new Map(all.map((definition) => [definition.name, definition]));
  if (definitions.size !== all.length) {
    throw new TypeError('Two cluster definitions have the same name.');
  }

  // A graph comes first, then a database for contents, whatever the order in which the app lists them.
  const homes = modules.filter(isHome);
  const home =
    homes.find(({ holds }) => holds.includes('link')) ??
    homes.find(({ holds }) => holds.includes('content')) ??
    homes[0];
  if (!home) {
    throw new TypeError('None of the modules can be the home of the clusters.');
  }

  const findModule = (kind: FieldKind): ClusterModule | undefined =>
    // Properties and links are always in the home, so that clusters can be found by them.
    [home, ...(kind === 'property' || kind === 'link' ? [] : modules)].find(({ holds }) => holds.includes(kind));

  const sourcesOf = (cluster: string, link: LinkField): readonly LinkSource[] =>
    link.to.map((target) => {
      const definition = definitions.get(target);
      const sources = (definition ? getFields(definition) : []).filter(
        ({ field }) =>
          field.kind === 'link' && !field.reverse && field.type === link.type && field.to.includes(cluster),
      );
      const [source] = sources;
      if (!source || sources.length > 1) {
        throw new TypeError(
          `The reverse link "${link.type}" of the cluster "${cluster}" needs exactly one link of this type in "${target}" that leads back, not ${sources.length}.`,
        );
      }
      return { cluster: target, field: source.path };
    });

  for (const definition of all) {
    if (reservedNames.includes(definition.name)) {
      throw new TypeError(`A cluster can't be named "${definition.name}", because a method has this name.`);
    }
    for (const { path, field } of getFields(definition)) {
      const name = `"${path}" of the cluster "${definition.name}"`;
      if (!findModule(field.kind)) {
        throw new TypeError(`No module can hold the ${field.kind} ${name}.`);
      }
      if (field.kind === 'link') {
        const unknown = field.to.find((target) => !definitions.has(target));
        if (unknown !== undefined) {
          throw new TypeError(`The link ${name} leads to "${unknown}", which isn't defined.`);
        }
        if (field.reverse) {
          sourcesOf(definition.name, field);
        }
      }
    }
  }

  return {
    definitions,
    home,
    sourcesOf,
    moduleFor(kind) {
      const module = findModule(kind);
      if (!module) {
        throw new TypeError(`No module can hold a ${kind}.`);
      }
      return module;
    },
  };
}
