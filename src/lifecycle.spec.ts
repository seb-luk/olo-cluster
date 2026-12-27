import { describe, expect, it } from 'vitest';
import type { Element, ElementChange, ElementState, Slot } from './element.js';
import { getRecent, isValidAt, plan } from './lifecycle.js';

const slot: Slot = { cluster: 'entity', key: ['lotr', 'sam'], field: 'contents', locale: 'de-DE' };
let id = 0;
const element = (state: ElementState, own: Slot = slot): Element => ({
  ...state,
  slot: own,
  id: `${++id}`,
  revision: 1,
});

const draft = (value: unknown = 'draft', more: Partial<ElementState> = {}) =>
  element({ stage: 'draft', base: [0, 1], complete: true, value, ...more } as ElementState);
const publicOne = (value: unknown = 'public', published = 100) => element({ stage: 'public', published, value });
const deprecated = (value: unknown = 'public', published = 100) =>
  element({ stage: 'deprecated', base: [0, 1], published, value });

/** Applies changes the way a module does. */
const apply = (elements: readonly Element[], changes: readonly ElementChange[]): Element[] => {
  const result = [...elements];
  for (const change of changes) {
    if (change.type === 'add') {
      result.push(element(change.element, change.element.slot));
      continue;
    }
    const index = result.findIndex((one) => one.id === change.element.id);
    const changed = change.type === 'update' ? [{ ...change.element, ...change.set } as Element] : [];
    result.splice(index, 1, ...changed);
  }
  return result;
};

const show = (elements: readonly Element[]) => elements.map(({ stage, value }) => `${stage}: ${value}`).sort();

const save = (value: unknown) => ({ type: 'save', slot, value, base: [0, 1], complete: true }) as const;
const remove = { type: 'remove', slot, base: [0, 1] } as const;
const discard = { type: 'discard' } as const;
const removeAll = { type: 'removeAll', time: 200 } as const;
const publish = { type: 'publish', version: [0, 2], time: 200 } as const;

describe('plan', () => {
  // The table in "Lifecycle and versions" of architecture.md, with both columns for a slot that has a draft and a published value.
  it.each([
    ['save', 'nothing', [], save('new'), ['draft: new']],
    ['save', 'a draft', [draft()], save('new'), ['draft: new']],
    ['save', 'a public value', [publicOne()], save('new'), ['draft: new', 'public: public']],
    ['save', 'a deprecated value', [deprecated()], save('new'), ['deprecated: public', 'draft: new']],
    ['save', 'a draft and a public value', [draft(), publicOne()], save('new'), ['draft: new', 'public: public']],
    ['save the public value', 'a public value', [publicOne()], save('public'), ['public: public']],
    ['save the public value', 'a draft and a public value', [draft(), publicOne()], save('public'), ['public: public']],
    ['save the public value', 'a deprecated value', [deprecated()], save('public'), ['public: public']],
    ['remove', 'nothing', [], remove, []],
    ['remove', 'a draft', [draft()], remove, []],
    ['remove', 'a public value', [publicOne()], remove, ['deprecated: public']],
    ['remove', 'a draft and a public value', [draft(), publicOne()], remove, ['deprecated: public']],
    ['remove', 'a deprecated value', [deprecated()], remove, ['deprecated: public']],
    ['discard', 'a draft', [draft()], discard, []],
    ['discard', 'a public value', [publicOne()], discard, ['public: public']],
    ['discard', 'a deprecated value', [deprecated()], discard, ['public: public']],
    ['discard', 'a draft and a deprecated value', [draft(), deprecated()], discard, ['public: public']],
    ['publish', 'a draft', [draft()], publish, ['public: draft']],
    ['publish', 'a public value', [publicOne()], publish, ['public: public']],
    ['publish', 'a draft and a public value', [draft(), publicOne()], publish, ['public: draft', 'removed: public']],
    ['publish', 'a deprecated value', [deprecated()], publish, ['removed: public']],
    [
      'publish',
      'a draft and a deprecated value',
      [draft(), deprecated()],
      publish,
      ['public: draft', 'removed: public'],
    ],
    ['remove the cluster', 'a draft', [draft()], removeAll, []],
    ['remove the cluster', 'a public value', [publicOne()], removeAll, ['removed: public']],
    ['remove the cluster', 'a draft and a deprecated value', [draft(), deprecated()], removeAll, ['removed: public']],
  ])('%s, if there is %s', (_action, _state, elements, action, expected) => {
    const result = apply(elements, plan(action, elements));
    expect(show(result)).toEqual(expected);
    // An action that is done has nothing left to do.
    expect(plan(action, result)).toEqual([]);
  });

  it('gives the new value the time at which the old one ends', () => {
    const elements = [draft(), publicOne()];
    const [fresh, old] = apply(elements, plan(publish, elements));
    expect(fresh).toMatchObject({ published: 200, base: undefined, complete: undefined });
    expect(old).toMatchObject({ published: 100, removed: 200 });
  });

  it.each([
    ['published', publish, [draft(), publicOne()]],
    ['published without a new value', publish, [deprecated()]],
    ['removed as a whole', removeAll, [publicOne(), draft()]],
  ])('notes from when to when an old value was public, if the cluster is %s', (_name, action, elements) => {
    const old = apply(elements, plan(action, elements)).filter(({ stage }) => stage === 'removed');
    expect(old).toMatchObject([{ published: 100, removed: 200 }]);
  });

  it('notes both times even if the value had none', () => {
    const elements = [draft(), element({ stage: 'public', value: 'always' })];
    const [, old] = apply(elements, plan(publish, elements));
    expect(old).toMatchObject({ stage: 'removed', published: 0, removed: 200 });
  });

  it('never changes the times of an old value again', () => {
    const old = element({ stage: 'removed', published: 1, removed: 100, value: 'old' });
    for (const action of [publish, removeAll, discard, remove, save('new')]) {
      const changes = plan(action, [old, publicOne()]);
      expect(changes.filter((change) => change.type !== 'add' && change.element.id === old.id)).toEqual([]);
    }
  });

  it("can't remove a value without its times", () => {
    // @ts-expect-error Both times are missing.
    element({ stage: 'removed', value: 'old' });
    // @ts-expect-error The start is missing.
    const change: ElementChange = { type: 'update', element: publicOne(), set: { stage: 'removed', removed: 200 } };
    expect(change.type).toBe('update');
  });

  it('keeps slots apart', () => {
    const english = { ...slot, locale: 'en-US' };
    const other = element({ stage: 'public', published: 100, value: 'english' }, english);
    const elements = [draft(), publicOne(), other];
    expect(show(apply(elements, plan(publish, elements)))).toEqual([
      'public: draft',
      'public: english',
      'removed: public',
    ]);
    expect(plan(remove, [other])).toEqual([]);

    const target = (name: string) => ({ ...slot, target: { cluster: 'entity', key: ['lotr', name] } });
    const link = element({ stage: 'public', published: 100, value: null }, target('frodo'));
    expect(plan({ ...remove, slot: target('gollum') }, [link])).toEqual([]);
    expect(plan({ ...remove, slot: target('frodo') }, [link])).toHaveLength(1);
  });

  it('compares values by content', () => {
    const elements = [publicOne({ a: 1, b: [{ c: null }] })];
    expect(plan(save({ b: [{ c: null }], a: 1, d: undefined }), elements)).toEqual([]);
    for (const value of [{ a: 1, b: [{ c: 0 }] }, { a: 1 }, { a: 1, b: { 0: { c: null } } }, null]) {
      expect(plan(save(value), elements)).toHaveLength(1);
    }
    expect(plan({ ...save('x'), isSame: () => true }, elements)).toEqual([]);
  });

  it('changes a value without versions at once', () => {
    const set = (value: unknown) => ({ type: 'set', slot, value }) as const;
    const added = apply([], plan(set('red'), []));
    expect(added).toMatchObject([{ stage: 'public', value: 'red' }]);
    expect(isValidAt(added[0] as Element, 0)).toBe(true);
    const changed = apply(added, plan(set('blue'), added));
    expect(show(changed)).toEqual(['public: blue']);
    expect(plan(set('blue'), changed)).toEqual([]);
    // Publishing doesn't touch it.
    expect(plan(publish, changed)).toEqual([]);
    expect(apply(changed, plan(set(undefined), changed))).toEqual([]);
  });

  describe('publish', () => {
    it("doesn't take a draft that was saved after the version", () => {
      const late = draft('late', { base: [0, 2] });
      expect(plan(publish, [late, publicOne()])).toEqual([]);
      const lateRemoval = element({ stage: 'deprecated', base: [0, 2], published: 100, value: 'public' });
      expect(plan(publish, [lateRemoval])).toEqual([]);
    });

    it('takes a draft of a cluster that has no version yet', () => {
      expect(plan({ ...publish, version: [0, 1] }, [draft('first', { base: null })])).toHaveLength(1);
    });

    it("doesn't take an incomplete draft, and keeps the old value", () => {
      expect(plan(publish, [draft('half', { complete: false }), publicOne()])).toEqual([]);
    });

    it("doesn't take a second draft that was saved while the version was being published", () => {
      const elements = [publicOne('first', 200), draft('late'), publicOne('old', 100)];
      const after = apply(elements, plan(publish, elements));
      expect(show(after)).toEqual(['draft: late', 'public: first', 'removed: old']);
      expect(plan(publish, after)).toEqual([]);
      expect(show(apply(after, plan({ ...publish, version: [0, 3], time: 300 }, after)))).toEqual([
        'public: late',
        'removed: first',
        'removed: old',
      ]);
    });

    it('finishes what an earlier attempt left', () => {
      const elements = [draft(), publicOne()];
      const half = apply(elements, plan(publish, elements).slice(0, 1));
      expect(show(half)).toEqual(['public: draft', 'public: public']);
      const done = apply(half, plan(publish, half));
      expect(show(done)).toEqual(['public: draft', 'removed: public']);
    });
  });
});

describe('reading', () => {
  it('shows one complete version at every step of a publish', () => {
    const inEnglish = { ...slot, locale: 'en-US' };
    let elements = [
      draft('new'),
      publicOne('old'),
      element({ stage: 'deprecated', base: [0, 1], published: 100, value: 'gone' }, inEnglish),
    ];
    const at = (time: number) =>
      elements
        .filter((one) => isValidAt(one, time))
        .map(({ value }) => value)
        .sort();
    const changes = plan(publish, elements);
    expect(changes).toHaveLength(3);
    for (const change of changes) {
      elements = apply(elements, [change]);
      expect(at(199)).toEqual(['gone', 'old']);
      expect(getRecent(elements).map(({ value }) => value)).toEqual(['new']);
    }
    expect(at(200)).toEqual(['new']);
  });

  it('always shows a value without a time, but never a draft', () => {
    expect(isValidAt({ stage: 'public', value: 1 }, 0)).toBe(true);
    expect(isValidAt({ stage: 'draft', value: 1 }, 1000)).toBe(false);
  });

  it('shows editors the newest value', () => {
    expect(show(getRecent([publicOne(), draft()]))).toEqual(['draft: draft']);
    expect(show(getRecent([deprecated(), draft()]))).toEqual(['draft: draft']);
    expect(show(getRecent([publicOne()]))).toEqual(['public: public']);
    expect(getRecent([deprecated()])).toEqual([]);
    expect(getRecent([element({ stage: 'removed', published: 1, removed: 2, value: 'old' })])).toEqual([]);
  });
});
