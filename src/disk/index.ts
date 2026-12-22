/** Stores assets as files on disk, and also properties if there is no database. Node only. */

import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { type ClusterDefinition, getFields } from '../define-cluster.js';
import type { HomeModule } from '../module.js';
import { commitElements, readElements } from './elements.js';
import { TemporaryFiles } from './files.js';
import { commitHeads, type HeadDisk, readHeads } from './heads.js';
import { Locks } from './lock.js';
import { toFolders } from './names.js';

/** Options for `diskModule`. */
export interface DiskModuleOptions {
  /** The folder for all clusters. It is created if it doesn't exist. Nothing else should be in it. */
  readonly directory: string;
}

/** Throws a `TypeError` if two names would meet on a file system that ignores case. */
const checkNames = (names: readonly string[], what: string): void => {
  const known = new Map<string, string>();
  for (const name of names) {
    const other = known.get(name.toLowerCase());
    if (other !== undefined) {
      throw new TypeError(`${what} "${other}" and "${name}" differ only in case, which some disks ignore.`);
    }
    known.set(name.toLowerCase(), name);
  }
};

/**
 * Keeps assets as files on disk. Without a database, it also keeps properties and the heads of clusters, which suits
 * only small amounts.
 *
 * Several processes can use the same folder. Language, stage, version and times are part of the file names.
 *
 * @example
 * const clusters = createClusters({ definitions, locales, modules: [cypherModule(neo4j), diskModule({ directory: 'data' })] });
 */
export function diskModule(options: DiskModuleOptions): HomeModule {
  const directory = resolve(options.directory);
  let definitions: ReadonlyMap<string, ClusterDefinition> = new Map();
  let assets: ReadonlySet<string> = new Set();

  const disk: HeadDisk = {
    directory,
    locks: new Locks(directory),
    temporary: new TemporaryFiles(directory),
    get definitions() {
      return definitions;
    },
    findDefinition(cluster) {
      const definition = definitions.get(cluster);
      if (!definition) {
        throw new Error(`There is no definition for the cluster "${cluster}". Was setup called?`);
      }
      return definition;
    },
    toFolder(ref) {
      // Only names from definitions and encoded ids become part of a path.
      disk.findDefinition(ref.cluster);
      return join(directory, ...toFolders(ref));
    },
    isAsset: (cluster, field) => assets.has(`${cluster} ${field}`),
  };

  return {
    holds: ['property', 'asset'],

    async setup(all) {
      checkNames(
        all.map(({ name }) => name),
        'The clusters',
      );
      for (const definition of all) {
        const fields = getFields(definition).filter(({ field }) => field.kind === 'property' || field.kind === 'asset');
        checkNames(
          fields.map(({ path }) => path),
          `The fields of "${definition.name}"`,
        );
      }
      await mkdir(directory, { recursive: true });
      definitions = new Map(all.map((definition) => [definition.name, definition]));
      assets = new Set(
        all.flatMap((definition) =>
          getFields(definition).flatMap(({ path, field }) =>
            field.kind === 'asset' ? [`${definition.name} ${path}`] : [],
          ),
        ),
      );
    },

    read: (queries) => readElements(disk, queries),
    commit: (changes) => commitElements(disk, changes),
    heads: (query) => readHeads(disk, query),
    commitHeads: (changes) => commitHeads(disk, changes),
    repair: () => disk.temporary.clean(),
  };
}
