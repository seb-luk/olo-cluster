import { z } from 'zod';

const isNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The first version is 0.1, so 0.0 isn't one. */
const isVersion = (value: unknown): value is VersionData =>
  Array.isArray(value) && value.length === 2 && value.every(isNumber) && value[0] + value[1] > 0;

const parse = (text: string): VersionData | undefined => {
  const match = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.exec(text);
  return match ? toPair([Number(match[1]), Number(match[2] ?? 0)]) : undefined;
};

const toPair = (value: readonly unknown[]): VersionData | undefined => {
  const pair = value.length === 1 ? [value[0], 0] : [...value];
  return isVersion(pair) ? pair : undefined;
};

const from = (raw: unknown): VersionData | undefined => {
  if (raw instanceof Version) {
    return raw.data;
  }
  if (typeof raw === 'string') {
    return parse(raw);
  }
  return Array.isArray(raw) ? toPair(raw) : undefined;
};

/** The number of a published state: major and minor. */
export type VersionData = readonly [major: number, minor: number];

/** The schema of a version. It also reads the text form, such as `2.4`, and a major version alone, such as `[3]`. */
export const VersionSchema = z.preprocess(from, z.custom<VersionData>(isVersion, 'Expected a version such as "2.4"'));

/**
 * The number of a published state, such as 2.4. Every publish raises it.
 *
 * The static methods work on plain versions, the instance methods on the version of the instance.
 *
 * @example
 * Version.next([2, 4]); // [2, 5]
 * new Version('2.4').isSame([2, 4]); // true
 */
export class Version {
  /** The plain version from a pair, a major version alone, a string or an instance, or `undefined` if it isn't one. */
  static from(raw: unknown): VersionData | undefined {
    return from(raw);
  }

  /** The plain version from its text form, such as `2.4` or `3`, or `undefined` if the text isn't a version. */
  static parse(text: string): VersionData | undefined {
    return parse(text);
  }

  /** The text form, always with both numbers: `3.0`. */
  static format(version: VersionData): string {
    return version.join('.');
  }

  /** Below 0 if `a` is the earlier version, above 0 if it is the later one, and 0 if they are the same. */
  static compare(a: VersionData, b: VersionData): number {
    return a[0] - b[0] || a[1] - b[1];
  }

  /** Whether two versions are the same. */
  static isSame(a: VersionData, b: VersionData): boolean {
    return Version.compare(a, b) === 0;
  }

  /** The version after this one, or the first one if there is none yet. `major` raises the first number. */
  static next(version?: VersionData, options: { readonly major?: boolean } = {}): VersionData {
    const [major, minor] = version ?? [0, 0];
    return options.major ? [major + 1, 0] : [major, minor + 1];
  }

  /** The plain version. */
  readonly data: VersionData;

  constructor(raw: unknown) {
    this.data = VersionSchema.parse(raw);
  }

  /** Below 0 if this is the earlier version, above 0 if it is the later one, and 0 if they are the same. */
  compare(other: VersionData): number {
    return Version.compare(this.data, other);
  }

  /** Whether this is the same version. */
  isSame(other: VersionData): boolean {
    return Version.isSame(this.data, other);
  }

  /** The version after this one. */
  next(options?: { readonly major?: boolean }): VersionData {
    return Version.next(this.data, options);
  }

  /** The text form. */
  toString(): string {
    return Version.format(this.data);
  }

  /** The plain version. */
  toJSON(): VersionData {
    return this.data;
  }
}

/** The schema of what a read can ask for. */
export const VersionSelectorSchema = z.union([
  z.enum(['current', 'recent']),
  z.strictObject({ at: z.iso.datetime({ offset: true }) }),
  VersionSchema,
]);

/**
 * Which state a read shows.
 *
 * - `current`: the last published version, which visitors see
 * - `recent`: with all unpublished changes, which editors see
 * - a version, such as `[2, 4]`
 * - `{ at }`: the version that was current at this ISO time
 */
export type VersionSelector = 'current' | 'recent' | VersionData | { readonly at: string };
