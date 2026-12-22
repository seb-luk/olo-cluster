import { defineId } from 'olo-id';
import { z } from 'zod';
import { defineCluster } from '../define-cluster.js';
import type { Element, ElementChange } from '../element.js';
import { asset, property } from '../fields.js';
import { diskModule } from './index.js';

/** What the processes of `processes.spec.ts` do. */

export class WorkerId extends defineId({ keys: [['slug'], ['number']] }) {}
export const WorkerCluster = defineCluster({
  name: 'thing',
  id: WorkerId,
  storeBy: ['slug'],
  fields: { count: property(z.number()), image: asset({ types: ['image/png', 'image/jpeg'] }) },
});
export const place = { cluster: 'thing', key: ['Shared'] };

const [, , directory, task, name] = process.argv;

const run = async (folder: string): Promise<void> => {
  const module = diskModule({ directory: folder });
  await module.setup([WorkerCluster]);
  const change = async (field: string, getChange: (element: Element | undefined) => ElementChange): Promise<void> => {
    for (;;) {
      const [element] = await module.read([{ from: place, fields: [field], state: 'latest' }]);
      if ((await module.commit([getChange(element)])).length === 0) {
        return;
      }
    }
  };

  if (task === 'count') {
    for (let round = 0; round < 40; round += 1) {
      await change('count', (element) =>
        element
          ? { type: 'update', element, set: { value: (element.value as number) + 1 } }
          : {
              type: 'add',
              element: { slot: { ...place, field: 'count' }, stage: 'draft', base: null, complete: true, value: 1 },
            },
      );
      // The names of these files differ, so nothing but the lock keeps two of them apart.
      const type = name === '0' ? 'image/png' : 'image/jpeg';
      const value = { type, open: () => new Blob([`${name}-${round}`]).stream() };
      await change('image', (element) => {
        if (!element) {
          return { type: 'add', element: { slot: { ...place, field: 'image' }, stage: 'draft', base: null, value } };
        }
        return round % 4 === 3 ? { type: 'delete', element } : { type: 'update', element, set: { value } };
      });
    }
  }
  if (task === 'create') {
    const refused: number[] = [];
    for (let number = 0; number < 10; number += 1) {
      const id = { slug: `${name}-${number}`, number };
      const head = { cluster: 'thing', key: [id.slug], id, stage: 'draft', versions: [] } as const;
      refused.push((await module.commitHeads([{ type: 'add', head }])).length);
    }
    process.stdout.write(JSON.stringify(refused));
  }
};

if (directory && task) {
  await run(directory);
}
