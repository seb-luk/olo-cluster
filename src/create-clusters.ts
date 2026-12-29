import type { LocaleClass } from 'olo-locale';
import { type Logger, silentLogger } from 'olo-logger';
import { Result, type ResultData } from 'olo-message';
import { changeId, rewrite } from './change-id.js';
import { type ClusterDefinition, getFields, getStorageKey } from './define-cluster.js';
import type { ClusterRef } from './element.js';
import { findClusters, parseFilter } from './find.js';
import { Messages } from './messages.js';
import type { ClusterModule, Head, PublishedVersion } from './module.js';
import { type ReadRequest, readClusters, type VersionFor } from './read.js';
import { checkSelection, type RawSelection } from './selection.js';
import { createSetup, isHome, type Setup } from './setup.js';
import type { Stage } from './stage.js';
import type {
  ClusterContent,
  ClusterFilter,
  ClusterHead,
  ClusterId,
  ClusterIdInput,
  ClusterInput,
  ClusterName,
  ClusterSelection,
  ClusterStamp,
} from './types.js';
import { type VersionData, type VersionSelector, VersionSelectorSchema } from './version.js';
import { getView, getVisible } from './view.js';
import { type ClusterChange, type Operation, repair, runOperations } from './write.js';

/** What `createClusters` needs. */
export interface ClustersOptions<Definitions extends readonly ClusterDefinition[], Tag extends string> {
  readonly definitions: Definitions;
  /** The class from `defineLocales` of `olo-locale`. */
  readonly locales: LocaleClass<Tag>;
  /**
   * The modules for the databases of the app. The home of all clusters is the one that holds links, otherwise the one
   * that holds contents.
   */
  readonly modules: readonly ClusterModule[];
  readonly logger?: Logger;
}

/** What to read, in which language and version. */
export interface ReadOptions<Tag extends string, Selection> {
  /** The fields to read. Without it, only the head is read. */
  readonly select?: Selection;
  /** A tag, or a request: a list of tags, best first. Without it, the default locale. */
  readonly locale?: Tag | readonly Tag[];
  /** The default is `current`. */
  readonly version?: VersionSelector;
  /**
   * Also lists which fields have a value and in which locales, for the cluster and for every linked cluster with a
   * selection of its own. Reverse links aren't listed, because they belong to the other clusters.
   */
  readonly available?: boolean;
  /**
   * Chooses the current version for some clusters, whatever `version` says, for example for those whose drafts the
   * reader may not see. It is asked for every cluster of the read. A link in a draft that leads to a cluster without
   * a current version stays, with empty fields.
   */
  readonly versionFor?: VersionFor;
}

/** What to read of the clusters that are found. */
export interface FindOptions<Tag extends string, Selection, Id>
  extends Omit<ReadOptions<Tag, Selection>, 'version' | 'versionFor'> {
  /** The default is `current`. The number of a version belongs to one cluster, so it can't be used here. */
  readonly version?: Exclude<VersionSelector, VersionData>;
  /** How many clusters to return at most. */
  readonly limit?: number;
  /** Starts behind this cluster, which is the last one of the results so far. */
  readonly after?: Id;
}

/** Which part of all heads to return. */
export interface HeadsOptions<Id> {
  /** How many heads to return at most. */
  readonly limit?: number;
  /** Starts behind this cluster, which is the last one of the results so far. */
  readonly after?: Id;
}

/** Options of a new cluster. */
export interface CreateOptions<Tag extends string> {
  /** The language of the localized fields. They can't be saved without it. */
  readonly locale?: Tag;
}

/** How to save fields. */
export interface SaveOptions<Tag extends string> extends CreateOptions<Tag> {
  /** The stamp of a `read` with the version `recent`. If one of the fields has changed since, nothing is saved. */
  readonly stamp?: ClusterStamp;
}

/** Who is responsible for a version. */
interface ByOptions {
  /**
   * Who publishes, as any text. It stays in the history, so it should be an id and not a name. Dependent clusters get
   * the same.
   */
  readonly by?: string;
}

/** How to publish. */
export interface PublishOptions extends ByOptions {
  /** Starts a new major version, also if nothing has changed. */
  readonly major?: boolean;
}

/** How to remove a cluster. */
export interface RemoveOptions extends ByOptions {
  /** Removes it at once, and not with the next publish. Only then, `by` is noted. */
  readonly publish?: boolean;
}

/** What a write has changed. Clusters that were published or removed because they depend on another are part of it. */
export type WriteResult = ResultData<readonly ClusterChange[]>;

/** A published version of a cluster. */
export interface ClusterVersion {
  readonly version: VersionData;
  /** An ISO time. */
  readonly published: string;
  /** Who published it, if the app has said so. */
  readonly by?: string;
  /** The cluster was removed with this version, so there is nothing to read. */
  readonly removed?: true;
}

/** A change that isn't published yet. */
export interface UnpublishedChange {
  /** The path of the field. */
  readonly field: string;
  readonly locale?: string;
  /** `draft` for a new value, `deprecated` for a removed one. */
  readonly stage: Extract<Stage, 'draft' | 'deprecated'>;
  /** Whether it can be published. */
  readonly complete: boolean;
}

/** The tools for one kind of cluster. */
export interface ClusterStore<
  Clusters extends ClusterDefinition,
  Name extends ClusterName<Clusters>,
  Tag extends string,
> {
  /**
   * Reads the selected fields of a cluster. Without content if there is no such cluster in this version.
   * Throws a `MessageError` if the id or the options can't be read.
   */
  read<const Selection extends ClusterSelection<Clusters, Name> = Record<never, never>>(
    id: ClusterIdInput<Clusters, Name>,
    options?: ReadOptions<Tag, Selection>,
  ): Promise<ResultData<ClusterContent<Clusters, Name, Selection>>>;

  /** Reads several clusters at once. The contents are in the order of the ids, with one message for each. */
  readMany<const Selection extends ClusterSelection<Clusters, Name> = Record<never, never>>(
    ids: readonly ClusterIdInput<Clusters, Name>[],
    options?: ReadOptions<Tag, Selection>,
  ): Promise<ResultData<(ClusterContent<Clusters, Name, Selection> | undefined)[]>>;

  /**
   * Finds clusters by indexed properties and by links. All conditions have to match, and `{}` finds all clusters of
   * this kind. They are in the order of their ids.
   */
  find<const Selection extends ClusterSelection<Clusters, Name> = Record<never, never>>(
    filter: ClusterFilter<Clusters, Name>,
    options?: FindOptions<Tag, Selection, ClusterIdInput<Clusters, Name>>,
  ): Promise<ResultData<readonly ClusterContent<Clusters, Name, Selection>[]>>;

  /** The head of a cluster, also if it isn't published or if it is removed. */
  head(id: ClusterIdInput<Clusters, Name>): Promise<ResultData<ClusterHead<ClusterId<Clusters, Name>>>>;

  /**
   * The heads of all clusters of this kind, also of those that aren't published or that are removed. They are in the
   * order of their ids. `find` returns only what a reader sees.
   */
  heads(
    options?: HeadsOptions<ClusterIdInput<Clusters, Name>>,
  ): Promise<ResultData<readonly ClusterHead<ClusterId<Clusters, Name>>[]>>;

  /** All published versions, the first one first. If the cluster is removed, the last one is its removal. */
  versions(id: ClusterIdInput<Clusters, Name>): Promise<ResultData<readonly ClusterVersion[]>>;

  /** The changes that aren't published yet. A list of links is one change. */
  changes(id: ClusterIdInput<Clusters, Name>): Promise<ResultData<readonly UnpublishedChange[]>>;

  /** Creates a cluster as a draft. The id needs a value for every key in `storeBy`. */
  create(
    id: ClusterIdInput<Clusters, Name>,
    fields: ClusterInput<Clusters, Name>,
    options?: CreateOptions<Tag>,
  ): Promise<WriteResult>;

  /** Saves the given fields as drafts. `null` removes a value, and fields that are left out stay as they are. */
  save(
    id: ClusterIdInput<Clusters, Name>,
    fields: ClusterInput<Clusters, Name>,
    options?: SaveOptions<Tag>,
  ): Promise<WriteResult>;

  /** Publishes all changes in all languages, also those of dependent clusters. */
  publish(id: ClusterIdInput<Clusters, Name>, options?: PublishOptions): Promise<WriteResult>;

  /**
   * Drops all changes that aren't published, also those of dependent clusters. If the cluster is going to be removed,
   * it is public again.
   */
  discard(id: ClusterIdInput<Clusters, Name>): Promise<WriteResult>;

  /**
   * Removes a cluster and those that depend on it with the next publish. Until then, visitors still see them, and
   * `discard` takes it back. Earlier versions can still be read after that, and the id stays taken.
   *
   * A cluster that was never published is deleted at once.
   */
  remove(id: ClusterIdInput<Clusters, Name>, options?: RemoveOptions): Promise<WriteResult>;

  /** Deletes a cluster and those that depend on it, with their history. This can't be undone. */
  purge(id: ClusterIdInput<Clusters, Name>): Promise<WriteResult>;

  /**
   * Gives a cluster another id. Its drafts, its versions with their times, and all links go along. Contents that name
   * the old id stay as they are, because only the app can read them: see `rewrite`.
   *
   * It is for maintenance: nothing else may use the databases meanwhile. If it is interrupted, call it again.
   *
   * It is refused if the new id is taken, also by a removed cluster. The home has to be a graph, and the cluster can't
   * have files on disk.
   */
  changeId(
    from: ClusterIdInput<Clusters, Name>,
    to: ClusterIdInput<Clusters, Name>,
  ): Promise<ResultData<ClusterHead<ClusterId<Clusters, Name>>>>;

  /**
   * Passes every stored value of a field through a function, in all clusters of this kind, and saves what is different
   * without a new version. These are also drafts, old values and those of removed clusters. The field is a content, or
   * a link, whose properties are passed. The function has to return the value if there is nothing to change.
   *
   * It is for maintenance: nothing else may use the databases meanwhile. The result isn't checked, and links that
   * follow a content aren't updated. Returns how many values have changed.
   */
  rewrite(field: string, change: (value: unknown) => unknown): Promise<number>;
}

/** Collects what to write to one kind of cluster. */
export interface ClusterBatch<
  Clusters extends ClusterDefinition,
  Name extends ClusterName<Clusters>,
  Tag extends string,
> {
  /** Returns the plain id, for links to the new cluster. */
  create(
    id: ClusterIdInput<Clusters, Name>,
    fields: ClusterInput<Clusters, Name>,
    options?: CreateOptions<Tag>,
  ): ClusterId<Clusters, Name>;
  save(id: ClusterIdInput<Clusters, Name>, fields: ClusterInput<Clusters, Name>, options?: SaveOptions<Tag>): void;
  publish(id: ClusterIdInput<Clusters, Name>, options?: PublishOptions): void;
  discard(id: ClusterIdInput<Clusters, Name>): void;
  remove(id: ClusterIdInput<Clusters, Name>, options?: RemoveOptions): void;
  purge(id: ClusterIdInput<Clusters, Name>): void;
}

/** What `write` passes to its function: a batch for each kind of cluster, by its name. */
export type Batch<Definitions extends ClusterDefinition, Tag extends string> = {
  readonly [Name in ClusterName<Definitions>]: ClusterBatch<Definitions, Name, Tag>;
};

/** What `createClusters` returns: the tools for each kind of cluster, by its name. */
export type Clusters<Definitions extends ClusterDefinition, Tag extends string> = {
  readonly [Name in ClusterName<Definitions>]: ClusterStore<Definitions, Name, Tag>;
} & {
  /** Prepares all databases. Has to be called before anything else, and can be repeated. */
  setup(): Promise<void>;

  /**
   * Writes several clusters together: first everything is saved, and at the end everything is published or removed.
   * If a save fails, nothing is published.
   */
  write(collect: (batch: Batch<Definitions, Tag>) => void | Promise<void>): Promise<WriteResult>;

  /** Finishes what was interrupted. Returns the number of clusters concerned. */
  repair(): Promise<number>;
};

const toTime = (time: number): string => new Date(time).toISOString();

const toHead = ({ cluster, id, stage, versions }: Head, version?: PublishedVersion): ClusterHead => ({
  cluster,
  id,
  stage,
  ...(version && { version: version.version, published: toTime(version.published) }),
  // The last version of a removed cluster is its removal.
  ...(stage === 'removed' && { removed: toTime(versions.at(-1)?.published ?? 0) }),
});

/** Turns the calls for one kind of cluster into operations. */
const createOperations = (definition: ClusterDefinition, locales: LocaleClass<string>) => {
  const { name } = definition;

  const toId = (raw: unknown): unknown => {
    const id = definition.id.from(raw);
    if (id === undefined) {
      throw Messages.error('common_badRequest', { source: name, path: ['id'] });
    }
    return id;
  };

  const toLocale = (raw: string | undefined): { locale?: string } => {
    if (raw === undefined) {
      return {};
    }
    const locale = locales.from(raw);
    if (locale === undefined) {
      throw Messages.error('contentManagement_languageNotAvailable', { source: name, path: ['locale'] });
    }
    return { locale };
  };

  const toBy = (by: unknown): { by?: string } => {
    if (by === undefined) {
      return {};
    }
    if (typeof by !== 'string' || by === '') {
      throw Messages.error('common_badRequest', { source: name, path: ['by'] });
    }
    return { by };
  };

  return {
    create: (id: unknown, fields: unknown, { locale }: CreateOptions<string> = {}): Operation => ({
      type: 'create',
      cluster: name,
      id: toId(id),
      fields,
      ...toLocale(locale),
    }),
    save: (id: unknown, fields: unknown, { locale, stamp }: SaveOptions<string> = {}): Operation => ({
      type: 'save',
      cluster: name,
      id: toId(id),
      fields,
      ...toLocale(locale),
      ...(stamp && { stamp }),
    }),
    publish: (id: unknown, { major, by }: PublishOptions = {}): Operation => ({
      type: 'publish',
      cluster: name,
      id: toId(id),
      ...(major !== undefined && { major }),
      ...toBy(by),
    }),
    discard: (id: unknown): Operation => ({ type: 'discard', cluster: name, id: toId(id) }),
    remove: (id: unknown, { publish, by }: RemoveOptions = {}): Operation => ({
      type: publish ? 'remove' : 'deprecate',
      cluster: name,
      id: toId(id),
      ...toBy(by),
    }),
    purge: (id: unknown): Operation => ({ type: 'purge', cluster: name, id: toId(id) }),
  };
};

const mapValues = <T, R>(values: Readonly<Record<string, T>>, map: (value: T) => R): Record<string, R> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, map(value)]));

/** The untyped tools for one kind of cluster. `ClusterStore` gives them their types. */
const createStore = (setup: Setup, definition: ClusterDefinition, locales: LocaleClass<string>, logger: Logger) => {
  const { name } = definition;

  const toId = (raw: unknown, path: readonly (string | number)[]): unknown => {
    const id = definition.id.from(raw);
    if (id === undefined) {
      throw Messages.error('common_badRequest', { source: name, path: [...path] });
    }
    return id;
  };

  const toLocales = (locale: string | readonly string[] | undefined): readonly string[] => {
    if (typeof locale !== 'string') {
      return locale ?? locales.request();
    }
    const tag = locales.from(locale);
    if (tag === undefined) {
      throw Messages.error('contentManagement_languageNotAvailable', { source: name, path: ['locale'] });
    }
    return locales.request([tag]);
  };

  const toVersion = (version: unknown): VersionSelector => {
    const parsed = VersionSelectorSchema.safeParse(version ?? 'current');
    if (!parsed.success) {
      throw Messages.error('common_badRequest', { source: name, path: ['version'] });
    }
    return parsed.data;
  };

  /** The heads for the ids, in their order. */
  const findHeads = async (ids: readonly unknown[]): Promise<(Head | undefined)[]> => {
    const heads = ids.length > 0 ? await setup.home.heads({ cluster: name, ids }) : [];
    return ids.map((id) => heads.find((head) => definition.id.isSame(head.id, id)));
  };

  const toResult = <T>(id: unknown, content: T | undefined): ResultData<T> =>
    Messages.result(content === undefined ? 'common_notFound' : 'contentManagement_found', content, {
      source: `${name}/${definition.id.format(id)}`,
    });

  const readMany = async (
    rawIds: readonly unknown[],
    options: ReadOptions<string, RawSelection> = {},
    path: (index: number) => readonly (string | number)[] = (index) => ['ids', index],
  ): Promise<ResultData<unknown>[]> => {
    const ids = rawIds.map((id, index) => toId(id, path(index)));
    const selection = options.select ?? {};
    checkSelection(setup.definitions, [name], selection);
    const request = toLocales(options.locale);
    const selector = toVersion(options.version);

    const found = (await findHeads(ids)).map((head) => {
      const view =
        head &&
        (options.versionFor?.({ cluster: name, id: head.id as Record<string, unknown> }) ?? getView(head, selector));
      const visible = view && getVisible(head, view);
      return visible && { head, view, ...visible };
    });
    const requests = found.filter((one) => one !== undefined);
    const results = await readClusters(setup, requests satisfies ReadRequest[], selection, request, options);
    return ids.map((id, index) => {
      const one = found[index];
      return toResult(id, one && { head: toHead(one.head, one.version), ...results[requests.indexOf(one)] });
    });
  };

  /** Runs `read` with the head of a cluster, whatever its stage. */
  const withHead = async <T>(
    operation: string,
    raw: unknown,
    read: (head: Head) => T | Promise<T>,
  ): Promise<ResultData<T>> =>
    logger.run(`cluster.${operation}`, { attributes: { cluster: name } }, async () => {
      const id = toId(raw, ['id']);
      const [head] = await findHeads([id]);
      return toResult(id, head && !head.purging ? await read(head) : undefined);
    });

  const checkLimit = (limit: number | undefined): void => {
    if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
      throw Messages.error('common_badRequest', { source: name, path: ['limit'] });
    }
  };

  const listHeads = async ({ limit, after }: HeadsOptions<unknown> = {}): Promise<ResultData<ClusterHead[]>> => {
    checkLimit(limit);
    const found: Head[] = [];
    let start = after === undefined ? undefined : await toPlace(toId(after, ['after']));
    for (;;) {
      const heads = await setup.home.heads({
        find: {
          cluster: name,
          // Without conditions, the home lists all heads, also those of removed clusters.
          where: [],
          view: 'recent',
          ...(start && { after: start }),
          ...(limit !== undefined && { limit }),
        },
      });
      // For a reader, one that is being purged is gone already.
      found.push(...heads.filter(({ purging }) => !purging));
      const last = heads.at(-1);
      if (limit === undefined || !last || heads.length < limit || found.length >= limit) break;
      start = { cluster: last.cluster, key: last.key };
    }
    const contents = found.slice(0, limit).map((head) => toHead(head, head.versions.at(-1)));
    return Messages.result('contentManagement_found', contents, { source: name });
  };

  const find = async (
    filter: unknown,
    options: FindOptions<string, RawSelection, unknown> = {},
  ): Promise<ResultData<unknown>> => {
    const conditions = parseFilter(setup.definitions, definition, filter);
    const selection = options.select ?? {};
    checkSelection(setup.definitions, [name], selection);
    const request = toLocales(options.locale);
    const version = toVersion(options.version);
    const { limit } = options;
    // Arrays have a method `at`, so its name alone doesn't tell a time from a version.
    const view =
      typeof version === 'string'
        ? version
        : typeof version.at === 'string'
          ? { at: Date.parse(version.at) }
          : undefined;
    if (!view) {
      throw Messages.error('common_badRequest', { source: name, path: ['version'] });
    }
    checkLimit(limit);
    const after = options.after === undefined ? undefined : toId(options.after, ['after']);
    const found = await findClusters(setup, definition, conditions, {
      view,
      ...(after !== undefined && { after: await toPlace(after) }),
      ...(limit !== undefined && { limit }),
    });
    const results = await readClusters(setup, found, selection, request, { available: options.available ?? false });
    const contents = found.map(({ head, version: own }, index) => ({ head: toHead(head, own), ...results[index] }));
    return Messages.result('contentManagement_found', contents, { source: name });
  };

  /** Where a cluster is stored. Its head knows it if the id doesn't. */
  const toPlace = async (id: unknown): Promise<ClusterRef> => {
    const key = getStorageKey(definition, id) ?? (await findHeads([id]))[0]?.key;
    if (!key) {
      throw Messages.error('common_badRequest', { source: name, path: ['after'] });
    }
    return { cluster: name, key };
  };

  return {
    find: (filter: unknown, options?: FindOptions<string, RawSelection, unknown>) =>
      logger.run('cluster.find', { attributes: { cluster: name } }, () => find(filter, options)),

    read: (id: unknown, options?: ReadOptions<string, RawSelection>) =>
      logger.run('cluster.read', { attributes: { cluster: name } }, async () => {
        const [result] = await readMany([id], options, () => ['id']);
        return result;
      }),

    readMany: (ids: readonly unknown[], options?: ReadOptions<string, RawSelection>) =>
      logger.run('cluster.readMany', { attributes: { cluster: name, count: ids.length } }, async () =>
        Result.all(await readMany(ids, options)),
      ),

    head: (id: unknown) => withHead('head', id, (head) => toHead(head, head.versions.at(-1))),

    heads: (options?: HeadsOptions<unknown>) =>
      logger.run('cluster.heads', { attributes: { cluster: name } }, () => listHeads(options)),

    versions: (id: unknown) =>
      withHead('versions', id, ({ stage, versions }) =>
        versions.map(
          ({ version, published, by }, index): ClusterVersion => ({
            version,
            published: toTime(published),
            ...(by !== undefined && { by }),
            ...(stage === 'removed' && index === versions.length - 1 && { removed: true }),
          }),
        ),
      ),

    changes: (id: unknown) =>
      withHead('changes', id, async (head) => {
        const kinds = ['property', 'link', 'content', 'asset'] as const;
        const used = kinds.filter((kind) => getFields(definition).some(({ field }) => field.kind === kind));
        const modules = new Set(used.map(setup.moduleFor));
        const elements = await Promise.all(
          [...modules].map((module) => module.read([{ from: head, state: 'latest', locales: [] }])),
        );
        const changes = new Map<string, UnpublishedChange>();
        for (const { slot, stage, complete } of elements.flat()) {
          if (stage === 'draft' || stage === 'deprecated') {
            const { field, locale } = slot;
            const key = JSON.stringify([field, locale ?? null]);
            const other = changes.get(key);
            changes.set(key, {
              field,
              ...(locale !== undefined && { locale }),
              stage: other?.stage === 'draft' ? 'draft' : stage,
              complete: complete !== false && other?.complete !== false,
            });
          }
        }
        return [...changes.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, change]) => change);
      }),

    changeId: (from: unknown, to: unknown) =>
      logger.run('cluster.changeId', { attributes: { cluster: name } }, async () => {
        const { content, ...result } = await changeId(setup, definition, toId(from, ['from']), toId(to, ['to']));
        return { ...result, ...(content && { content: toHead(content, content.versions.at(-1)) }) };
      }),

    rewrite: (field: string, change: (value: unknown) => unknown) =>
      logger.run('cluster.rewrite', { attributes: { cluster: name, field } }, () =>
        rewrite(setup, definition, field, change),
      ),
  };
};

/**
 * Creates the tools to read and write clusters in the databases of an app.
 *
 * Throws a `TypeError` if the definitions don't fit together, or if no module can hold one of their fields.
 *
 * @example
 * const clusters = createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [memoryModule()] });
 * await clusters.setup();
 * const { content } = await clusters.entity.read('lotr/sam', { select: { metaData: true }, locale: 'de-DE' });
 */
export function createClusters<const Definitions extends readonly ClusterDefinition[], Tag extends string>(
  options: ClustersOptions<Definitions, Tag>,
): Clusters<Definitions[number], Tag> {
  const { definitions, modules, logger = silentLogger } = options;
  const setup = createSetup(definitions, modules);
  // The tools work with any tag. The types of `ClusterStore` allow only those of the app.
  const locales = options.locales as unknown as LocaleClass<string>;

  const operations = definitions.map((definition) => [definition.name, createOperations(definition, locales)] as const);

  type Create = (...input: [id: unknown, fields?: unknown, options?: object]) => Operation;
  const run = (name: string, attributes: Record<string, string | number>, collect: () => Promise<Operation[]>) =>
    logger.run(`cluster.${name}`, { attributes }, async () => runOperations(setup, await collect(), Date.now, logger));

  return Object.freeze({
    ...Object.fromEntries(
      definitions.map((definition, index) => {
        const creators = operations[index]?.[1] as unknown as Record<string, Create>;
        const writers = Object.entries(creators).map(([method, create]) => [
          method,
          (...input: Parameters<Create>) => run(method, { cluster: definition.name }, async () => [create(...input)]),
        ]);
        const store = createStore(setup, definition, locales, logger);
        return [definition.name, Object.freeze({ ...store, ...Object.fromEntries(writers) })];
      }),
    ),
    write: (collect: (batch: unknown) => void | Promise<void>) =>
      run('write', {}, async () => {
        const all: Operation[] = [];
        const batch = mapValues(Object.fromEntries(operations), (creators) =>
          mapValues(creators as unknown as Record<string, Create>, (create) => (...input: Parameters<Create>) => {
            const operation = create(...input);
            all.push(operation);
            return operation.type === 'create' ? operation.id : undefined;
          }),
        );
        await collect(batch);
        return all;
      }),
    repair: () =>
      logger.run('cluster.repair', async () => {
        await Promise.all([...new Set(modules)].map((module) => module.repair?.()));
        return repair(setup);
      }),
    setup: () =>
      logger.run('cluster.setup', async () => {
        await Promise.all([...new Set(modules)].map((module) => module.setup(definitions)));
        for (const module of new Set(modules)) {
          if (module !== setup.home && isHome(module) && (await module.heads({ any: true })).length > 0) {
            throw new Error('Another module than the home holds heads of clusters. They have to be moved to the home.');
          }
        }
      }),
  }) as unknown as Clusters<Definitions[number], Tag>;
}
