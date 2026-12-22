import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, loadConfigFromFile } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AssetData } from '../types.js';
import { diskModule } from './index.js';
import { place, WorkerCluster } from './worker.shared.js';

describe('several processes', () => {
  let root: string;
  let worker: string;
  let directory: string;

  // Node can't run the TypeScript of this package directly.
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'olo-cluster-processes-'));
    const packageFolder = join(import.meta.dirname, '../..');
    const loaded = await loadConfigFromFile({ command: 'build', mode: 'test' }, join(packageFolder, 'vite.config.mts'));
    await build({
      root: packageFolder,
      configFile: false,
      logLevel: 'error',
      ...(loaded?.config.resolve && { resolve: loaded.config.resolve }),
      ssr: { noExternal: true },
      build: {
        ssr: join(import.meta.dirname, 'worker.shared.ts'),
        outDir: join(root, 'worker'),
        rolldownOptions: { output: { entryFileNames: 'worker.mjs' } },
      },
    });
    worker = join(root, 'worker/worker.mjs');
  }, 60_000);
  afterAll(() => rm(root, { recursive: true, force: true }));
  beforeEach(async () => {
    directory = await mkdtemp(join(root, 'data-'));
  });

  const start = (task: string, name: number): { child: ChildProcess; done: Promise<string> } => {
    const child = spawn(process.execPath, [worker, directory, task, String(name)], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout?.on('data', (data) => {
      output += data;
    });
    const done = new Promise<string>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 ? resolve(output) : reject(new Error(`The process ended with ${code}.`)),
      );
    });
    return { child, done };
  };

  it('lose no change, and never show a slot twice or without its value', async () => {
    const module = diskModule({ directory });
    await module.setup([WorkerCluster]);
    let isDone = false;
    const all = Promise.all([0, 1, 2].map((name) => start('count', name).done)).finally(() => {
      isDone = true;
    });
    let last = 0;
    let reads = 0;
    while (!isDone) {
      const elements = await module.read([{ from: place, state: 'latest' }]);
      const values = elements.filter(({ slot }) => slot.field === 'count').map(({ value }) => value as number);
      expect(values.length).toBeLessThanOrEqual(1);
      const [value = 0] = values;
      expect(value).toBeGreaterThanOrEqual(last);
      last = value;
      reads += 1;
      const images = elements.filter(({ slot }) => slot.field === 'image');
      expect(images.length).toBeLessThanOrEqual(1);
    }
    await all;
    expect(reads).toBeGreaterThan(10);
    const elements = await module.read([{ from: place, fields: ['count'], state: 'all' }]);
    expect(elements).toMatchObject([{ value: 120, revision: 120 }]);
    // Neither locks nor temporary files are left.
    expect(await readdir(join(directory, '.temporary'))).toEqual([]);
    expect((await readdir(join(directory, 'thing/+shared'))).filter((name) => name.startsWith('.'))).toEqual([]);
  }, 60_000);

  it('give a key of an id only once', async () => {
    const outputs = await Promise.all([0, 1, 2].map((name) => start('create', name).done));
    const refused = outputs.map((output) => JSON.parse(output) as number[]);
    for (let number = 0; number < 10; number += 1) {
      expect(refused.map((one) => one[number]).sort()).toEqual([0, 1, 1]);
    }
  }, 60_000);

  it('go on after one of them was killed', async () => {
    const module = diskModule({ directory });
    await module.setup([WorkerCluster]);
    for (let round = 0; round < 8; round += 1) {
      const { child, done } = start('count', 0);
      while ((await module.read([{ from: place, fields: ['count'], state: 'latest' }])).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, round * 7));
      child.kill('SIGKILL');
      await done.catch(() => undefined);
      const elements = await module.read([{ from: place, state: 'latest' }]);
      expect(new Set(elements.map(({ slot }) => slot.field)).size).toBe(elements.length);
      for (const { slot, value } of elements) {
        // Every file is complete.
        const text = slot.field === 'image' ? await new Response(await (value as AssetData).open()).text() : value;
        expect(slot.field === 'image' ? text : typeof text).toEqual(
          slot.field === 'image' ? expect.stringMatching(/^0-\d+$/) : 'number',
        );
      }
      const removals = elements.map((element) => ({ type: 'delete', element }) as const);
      expect(await module.commit(removals)).toEqual([]);
      expect(await module.read([{ from: place, state: 'all' }])).toEqual([]);
    }
  }, 120_000);
});
