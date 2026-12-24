import { mkdtempSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineId } from 'olo-id';
import { defineLocales, oloteoLocales } from 'olo-locale';
import { Result } from 'olo-message';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createClusters } from '../create-clusters.js';
import { type ClusterDefinition, defineCluster, getFields } from '../define-cluster.js';
import type { Element, Slot } from '../element.js';
import { asset, property } from '../fields.js';
import type { HeadChange, HomeModule } from '../module.js';
import { describeHome, describeModule } from '../module.shared.js';
import type { AssetData } from '../types.js';
import { diskModule } from './index.js';
import { Locks } from './lock.js';

const root = mkdtempSync(join(tmpdir(), 'olo-cluster-disk-'));
const createDirectory = () => mkdtempSync(join(root, 'data-'));
afterAll(() => rm(root, { recursive: true, force: true }));

// The specs of the engine run again here, with the disk for everything that it can hold.
vi.mock('../memory/index.js', async (importOriginal) => {
  const { memoryModule } = await importOriginal<typeof import('../memory/index.js')>();
  const createMixed = (): HomeModule => {
    const memory = memoryModule();
    const disk = diskModule({ directory: createDirectory() });
    const onDisk = new Set<string>();
    const isOnDisk = ({ cluster, field }: Slot): boolean => onDisk.has(`${cluster} ${field}`);
    // The specs limit what a module holds. One without assets isn't a disk.
    const usesDisk = ({ holds }: HomeModule): boolean => holds.includes('asset');
    return {
      ...memory,
      async setup(definitions: readonly ClusterDefinition[]) {
        await memory.setup(definitions);
        if (usesDisk(this)) {
          for (const definition of definitions) {
            for (const { path, field } of getFields(definition)) {
              if (field.kind === 'property' || field.kind === 'asset') {
                onDisk.add(`${definition.name} ${path}`);
              }
            }
          }
          await disk.setup(definitions);
        }
      },
      async read(queries) {
        const found = await memory.read(queries);
        return usesDisk(this) ? [...found, ...(await disk.read(queries))] : found;
      },
      async commit(changes) {
        const own = changes.filter(({ element }) => isOnDisk(element.slot));
        const others = changes.filter(({ element }) => !isOnDisk(element.slot));
        const refused = new Set([...(await disk.commit(own)), ...(await memory.commit(others))]);
        return changes.filter((change) => refused.has(change));
      },
      heads(query) {
        return (usesDisk(this) ? disk : memory).heads(query);
      },
      commitHeads(changes) {
        return (usesDisk(this) ? disk : memory).commitHeads(changes);
      },
    };
  };
  return { memoryModule: createMixed };
});

const create = async (): Promise<HomeModule> => diskModule({ directory: createDirectory() });
describeModule('diskModule', create, { kind: 'property' });
describeHome('diskModule', create);

class OloId extends defineId({ keys: [['id'], ['universe', 'name']] }) {}
class AppLocale extends defineLocales(oloteoLocales) {}

const EntityCluster = defineCluster({
  name: 'entity',
  id: OloId,
  storeBy: ['universe', 'name'],
  fields: {
    role: property(z.string(), { indexed: true }),
    image: asset({ types: ['image/png', 'image/jpeg'] }),
    sound: asset({ types: ['audio/mpeg'], localized: true }),
  },
});
const sam = 'lotr/sam';
const png = (text: string) => new Blob([text], { type: 'image/png' });
const jpg = (text: string) => new Blob([text], { type: 'image/jpeg' });
const toText = async (value: unknown) => new Response(await (value as AssetData).open()).text();

describe('the files', () => {
  let directory: string;
  let module: HomeModule;
  const createStore = () => {
    module = diskModule({ directory });
    return createClusters({ definitions: [EntityCluster], locales: AppLocale, modules: [module] });
  };
  let clusters: ReturnType<typeof createStore>;
  const files = async (folder = 'entity/lotr/sam') => (await readdir(join(directory, folder))).sort();
  const image = async (version: 'current' | 'recent' = 'current') =>
    (await clusters.entity.read(sam, { select: { image: true }, version })).content?.fields.image;

  beforeEach(async () => {
    vi.useRealTimers();
    directory = createDirectory();
    clusters = createStore();
    await clusters.setup();
  });

  it('tell language, stage, version and times', async () => {
    vi.useFakeTimers({ now: 1000, toFake: ['Date'] });
    const sound = new Blob(['la'], { type: 'audio/mpeg' });
    await clusters.entity.create(sam, { role: 'cook', image: png('one'), sound }, { locale: 'de-DE' });
    expect(await files()).toEqual([
      'head~1.json',
      'image~draft-new~1.png',
      'role~draft-new~1.json',
      'sound@de-DE~draft-new~1.mp3',
    ]);
    await clusters.entity.publish(sam);
    vi.setSystemTime(2000);
    await clusters.entity.save(sam, { image: jpg('two'), role: null });
    expect(await files()).toEqual([
      'head~3.json',
      'image~1000~2.png',
      'image~draft-0.1~1.jpg',
      'role~1000~deprecated-0.1~3.json',
      'sound@de-DE~1000~2.mp3',
    ]);
    await clusters.entity.publish(sam);
    expect(await files()).toEqual([
      'head~5.json',
      'image~1000-2000~3.png',
      'image~2000~2.jpg',
      'role~1000-2000~4.json',
      'sound@de-DE~1000~2.mp3',
    ]);
    expect(await toText(await image())).toBe('two');
    const old = await clusters.entity.read(sam, { select: { image: true, role: true }, version: [0, 1] });
    expect(old.content?.fields.role).toBe('cook');
    expect(await toText(old.content?.fields.image)).toBe('one');

    // Nothing is left of it, not even the folders.
    await clusters.entity.purge(sam);
    expect(await readdir(directory)).toEqual(['.home', '.temporary']);
    expect(await files('.temporary')).toEqual([]);
  });

  it('keep ids of any text inside the directory', async () => {
    const ids = [
      { universe: '..', name: '..' },
      { universe: 'a/b', name: '%' },
      { universe: 'A', name: 'x' },
      { universe: 'a', name: 'x' },
      { universe: '.home', name: 'ä~@%' },
    ];
    for (const [index, id] of ids.entries()) {
      expect(Result.isSuccess(await clusters.entity.create(id, { role: `${index}` }))).toBe(true);
    }
    for (const [index, id] of ids.entries()) {
      const { content } = await clusters.entity.read(id, { select: { role: true }, version: 'recent' });
      expect(content).toMatchObject({ head: { id }, fields: { role: `${index}` } });
    }
    expect(await readdir(directory)).toEqual(['.home', '.temporary', 'entity']);
    expect((await clusters.entity.find({}, { version: 'recent' })).content).toHaveLength(ids.length);
    // It can't exist, so it isn't found, but it can't be created either.
    const long = { universe: 'lotr', name: 'x'.repeat(300) };
    expect((await clusters.entity.head(long)).content).toBeUndefined();
    await expect(clusters.entity.create(long, {})).rejects.toThrow('ENAMETOOLONG');
  });

  it('can be opened after a publish has renamed them, but not after they were replaced', async () => {
    await clusters.entity.create(sam, { image: png('one') });
    const draft = await image('recent');
    await clusters.entity.publish(sam);
    expect(await toText(draft)).toBe('one');
    const published = await image();
    await clusters.entity.save(sam, { image: png('two') });
    await clusters.entity.publish(sam);
    // It is an old value now.
    expect(await toText(published)).toBe('one');
    await clusters.entity.purge(sam);
    await expect(toText(published)).rejects.toThrow('was deleted or replaced');
  });

  it('refuse a change to a draft that was deleted and saved again', async () => {
    await clusters.entity.create(sam, {});
    const slot = { cluster: 'entity', key: ['lotr', 'sam'], field: 'role' };
    const add = (value: string) =>
      module.commit([{ type: 'add', element: { slot, stage: 'draft', base: null, complete: true, value } }]);
    const read = async () => (await module.read([{ from: slot, state: 'latest' }]))[0] as Element;
    await add('mine');
    const mine = await read();
    await module.commit([{ type: 'delete', element: mine }]);
    await add('yours');
    // Both files have the same name.
    expect((await files())[1]).toBe('role~draft-new~1.json');
    const late = { type: 'update', element: mine, set: { value: 'late' } } as const;
    expect(await module.commit([late])).toEqual([late]);
    expect((await read()).value).toBe('yours');
  });

  it('end an old value before a new one takes its place, in whatever order the changes come', async () => {
    await clusters.entity.create(sam, { role: 'cook' });
    await clusters.entity.publish(sam);
    await clusters.entity.save(sam, { role: 'mayor' });
    const slot = { cluster: 'entity', key: ['lotr', 'sam'] };
    const elements = await module.read([{ from: slot, state: 'latest' }]);
    const draft = elements.find(({ stage }) => stage === 'draft') as Element;
    const old = elements.find(({ stage }) => stage === 'public') as Element;
    const time = (old.published as number) + 1;
    expect(
      await module.commit([
        { type: 'update', element: draft, set: { stage: 'public', published: time, base: undefined } },
        { type: 'update', element: old, set: { stage: 'removed', published: time - 1, removed: time } },
      ]),
    ).toEqual([]);
  });

  it('survive a stop between the new file and the old one', async () => {
    await clusters.entity.create(sam, { image: png('one') });
    const folder = join(directory, 'entity/lotr/sam');
    // As if the process had stopped after it had moved the new file and the new head there.
    await writeFile(join(folder, 'image~draft-new~2.jpg'), 'two');
    const head = { id: { universe: 'lotr', name: 'sam' }, stage: 'draft', versions: [], purging: true };
    expect(await toText(await image('recent'))).toBe('two');
    await clusters.entity.publish(sam);
    expect(await files()).toEqual(['head~3.json', expect.stringMatching(/^image~\d+~3\.jpg$/)]);
    await writeFile(join(folder, 'head~4.json'), JSON.stringify(head));
    expect(await module.heads({ unfinished: true })).toMatchObject([{ revision: 4 }]);
    expect(await clusters.repair()).toBe(1);
    expect(await readdir(directory)).toEqual(['.home', '.temporary']);
  });

  it('leave nothing if an upload breaks', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1000));
        controller.error(new Error('gone'));
      },
    });
    await clusters.entity.create(sam, {});
    await expect(clusters.entity.save(sam, { image: { type: 'image/png', stream } })).rejects.toThrow('gone');
    expect(await files('.temporary')).toEqual([]);
    expect(await files()).toEqual(['head~1.json']);
  });

  it('are cleaned up by repair if they are temporary and old', async () => {
    const folder = join(directory, '.temporary');
    await mkdir(folder, { recursive: true });
    await Promise.all(['old', 'new'].map((name) => writeFile(join(folder, name), '')));
    const before = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(join(folder, 'old'), before, before);
    await clusters.repair();
    expect(await files('.temporary')).toEqual(['new']);
  });

  it('do not mind files and folders of others', async () => {
    await clusters.entity.create(sam, { role: 'cook' });
    await writeFile(join(directory, 'entity/lotr/sam/Thumbs.db'), '');
    await writeFile(join(directory, 'entity/notes.txt'), '');
    await mkdir(join(directory, 'entity/lotr/Not Ours'));
    expect((await clusters.entity.find({ role: 'cook' }, { version: 'recent' })).content).toHaveLength(1);
  });

  it('are found by another key of the id', async () => {
    const id = { id: 7, universe: 'lotr', name: 'sam' };
    await clusters.entity.create(id, { role: 'cook' });
    expect((await clusters.entity.head({ id: 7 })).content?.id).toEqual(id);
    expect((await clusters.entity.create({ ...id, name: 'frodo' }, {})).messages[0]?.id).toBe(
      'contentManagement_idUnavailable',
    );
  });

  it('change all heads or none', async () => {
    const add = (name: string): HeadChange => ({
      type: 'add',
      head: { cluster: 'entity', key: ['lotr', name], id: { universe: 'lotr', name }, stage: 'draft', versions: [] },
    });
    expect(await module.commitHeads([add('a'), add('b')])).toEqual([]);
    expect(await module.commitHeads([add('c'), add('b')])).toEqual([add('b')]);
    expect(await files('entity/lotr')).toEqual(['a', 'b']);
  });

  it.skipIf(process.getuid?.() === 0)('report a disk that refuses to write', async () => {
    await clusters.entity.create(sam, {});
    const folder = join(directory, 'entity/lotr/sam');
    await chmod(folder, 0o500);
    await expect(clusters.entity.save(sam, { role: 'cook' })).rejects.toThrow('EACCES');
    await chmod(folder, 0o700);
    expect(await files('.temporary')).toEqual([]);
  });
});

it('refuses names that differ only in case', async () => {
  const define = (name: string, fields: Record<string, ReturnType<typeof property>>) =>
    defineCluster({ name, id: OloId, storeBy: ['universe', 'name'], fields: fields as never });
  const label = property(z.string());
  const module = diskModule({ directory: createDirectory() });
  await expect(module.setup([define('aB', { label }), define('ab', { label })])).rejects.toThrow('differ only in case');
  await expect(module.setup([define('a', { label, laBel: label })])).rejects.toThrow('"label" and "laBel"');
});

describe('locks', () => {
  const times = { dead: 100, unknown: 400, timeout: 1500 };
  const prepare = async (content: string) => {
    const directory = createDirectory();
    const folder = join(directory, 'a/b');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, '.lock'), content);
    return { directory, folder, locks: new Locks(directory, times) };
  };
  const measure = async (work: () => Promise<unknown>) => {
    const start = performance.now();
    await work();
    return performance.now() - start;
  };
  // No system has a process with this number.
  const dead = 2 ** 31 - 2;

  it.each([
    ['soon if its process has ended', `x ${dead} ${hostname()}`, 100, 390],
    ['soon if it is from an earlier process with the same number', `x ${process.pid} ${hostname()}`, 100, 390],
    ['later if its process may be on another computer', `x ${dead} elsewhere`, 400, 1400],
    ['soon if its process stopped before it wrote its name', '', 100, 390],
    ['later if its process still runs', `x ${process.ppid} ${hostname()}`, 400, 1400],
  ])('break an old lock %s', async (_, content, least, most) => {
    vi.useRealTimers();
    const { directory, folder, locks } = await prepare(content);
    const time = await measure(() => locks.run(folder, async () => undefined));
    expect(time).toBeGreaterThan(least);
    expect(time).toBeLessThan(most);
    expect(await readdir(directory)).toEqual([]);
  });

  it('give up if others always hold the lock', async () => {
    const { folder, locks } = await prepare('0 1 elsewhere');
    let isDone = false;
    const others = (async () => {
      for (let count = 0; !isDone; count += 1) {
        await writeFile(join(folder, 'next'), `${count} 1 elsewhere`);
        await rename(join(folder, 'next'), join(folder, '.lock'));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    await expect(locks.run(folder, async () => undefined)).rejects.toThrow('locked by another process');
    isDone = true;
    await others;
  });

  it('let one after the other work in a process, also after a failure', async () => {
    const directory = createDirectory();
    const locks = [new Locks(directory), new Locks(directory)];
    let active = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        (locks[index % 2] as Locks).run(join(directory, 'a'), async () => {
          active += 1;
          expect(active).toBe(1);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active -= 1;
          if (index === 3) {
            throw new Error('failed');
          }
        }),
      ),
    );
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(await readdir(directory)).toEqual([]);
  });
});

// Each in a group of its own, so that the hooks of one don't run for the others.
describe('the engine: read', () => import('../read.spec.js').then(() => undefined));
describe('the engine: find', () => import('../find.spec.js').then(() => undefined));
describe('the engine: write', () => import('../write.spec.js').then(() => undefined));
describe('the engine: stages', () => import('../stages.spec.js').then(() => undefined));
describe('the engine: versions', () => import('../versioned.spec.js').then(() => undefined));
