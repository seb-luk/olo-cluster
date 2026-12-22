import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  type Stage,
  StageSchema,
  Version,
  type VersionData,
  VersionSchema,
  type VersionSelector,
  VersionSelectorSchema,
} from './index.js';

const invalid = [undefined, null, '', 'current', 'v2', '2.', '02.4', '2.4.1', '-1.2', 2.4, [], [1.5, 0], [-1, 2]];
const zero = ['0', '0.0', [0], [0, 0]];
const wrongShape = [['2', '4'], [1, 2, 3], [undefined], {}, [Number.MAX_SAFE_INTEGER + 1, 0]];

describe('Version', () => {
  it.each([
    ['2.4', [2, 4]],
    ['0.1', [0, 1]],
    ['3', [3, 0]],
    [[3], [3, 0]],
    [
      [2, 4],
      [2, 4],
    ],
    [new Version('2.4'), [2, 4]],
  ])('reads %j', (raw, data) => {
    expect(Version.from(raw)).toEqual(data);
    expect(VersionSchema.parse(raw)).toEqual(data);
    expect(new Version(raw).data).toEqual(data);
  });

  it.each([...invalid, ...zero, ...wrongShape].map((raw) => [raw]))('rejects %j', (raw) => {
    expect(Version.from(raw)).toBeUndefined();
    expect(VersionSchema.safeParse(raw).success).toBe(false);
    expect(() => new Version(raw)).toThrow();
  });

  it('formats with both numbers and reads the text again', () => {
    expect(Version.format([3, 0])).toBe('3.0');
    expect(Version.parse(Version.format([12, 30]))).toEqual([12, 30]);
  });

  it('sorts by number, not by text', () => {
    const versions: VersionData[] = [
      [2, 10],
      [10, 0],
      [2, 9],
      [0, 1],
    ];
    expect(versions.sort(Version.compare).map(Version.format)).toEqual(['0.1', '2.9', '2.10', '10.0']);
  });

  it('compares versions', () => {
    expect(Version.isSame([2, 4], [2, 4])).toBe(true);
    expect(Version.isSame([2, 4], [4, 2])).toBe(false);
  });

  it('gives the next version', () => {
    expect(Version.next()).toEqual([0, 1]);
    expect(Version.next(undefined, { major: true })).toEqual([1, 0]);
    expect(Version.next([2, 4])).toEqual([2, 5]);
    expect(Version.next([2, 4], { major: true })).toEqual([3, 0]);
  });

  it('has the same tools on an instance', () => {
    const version = new Version('2.4');
    expect(version.compare([3, 0])).toBeLessThan(0);
    expect(version.isSame([2, 4])).toBe(true);
    expect(version.next({ major: true })).toEqual([3, 0]);
    expect(`${version}`).toBe('2.4');
    expect(new Version(JSON.parse(JSON.stringify(version))).data).toEqual(version.data);
  });

  it("doesn't share its data with the input", () => {
    const raw = [2, 4];
    const { data } = new Version(raw);
    raw[1] = 5;
    expect(data).toEqual([2, 4]);
  });
});

describe('VersionSelectorSchema', () => {
  it.each([
    ['current', 'current'],
    ['recent', 'recent'],
    ['2.4', [2, 4]],
    [[3], [3, 0]],
    [{ at: '2026-12-22T10:00:00Z' }, { at: '2026-12-22T10:00:00Z' }],
    [{ at: '2026-12-22T10:00:00+01:00' }, { at: '2026-12-22T10:00:00+01:00' }],
  ])('reads %j', (raw, selector) => {
    expect(VersionSelectorSchema.parse(raw)).toEqual(selector);
  });

  it.each([['ALL'], ['0'], [{ at: 'yesterday' }], [{ at: '2026-12-22' }], [{}], [null]])('rejects %j', (raw) => {
    expect(VersionSelectorSchema.safeParse(raw).success).toBe(false);
  });

  it('gives a version selector', () => {
    expectTypeOf<z.output<typeof VersionSelectorSchema>>().toExtend<VersionSelector>();
  });
});

describe('StageSchema', () => {
  it('knows four stages', () => {
    expect(StageSchema.options).toEqual(['draft', 'public', 'deprecated', 'removed']);
    expect(StageSchema.safeParse('DRAFT').success).toBe(false);
    expectTypeOf<Stage>().toEqualTypeOf<'draft' | 'public' | 'deprecated' | 'removed'>();
  });
});
