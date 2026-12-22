import type { ClusterRef, ElementState, Slot } from '../element.js';
import { Version, type VersionData } from '../version.js';

/**
 * How clusters look on disk:
 *
 * ```text
 * entity/lotr/sam/
 *   head~7.json                               the head, if disk is the home
 *   image~draft-2.4~1.jpg                     a draft, based on version 2.4
 *   image~1766400000000~2.jpg                 public since this time
 *   image~1766400000000~deprecated-2.4~3.jpg  public until the next publish
 *   image~1750000000000-1766400000000~4.jpg   valid between these times
 *   caption@de-DE~1766400000000~2.mp3         with a locale
 * ```
 *
 * The number before the ending is the revision.
 */

// Ids as folders

const toHex = (character: string): string =>
  [...new TextEncoder().encode(character)].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');

/**
 * A text as the name of a folder. It contains no path, and texts that differ only in case get different names even if
 * the file system ignores it: `Sam` becomes `+sam`.
 */
export function encodeName(text: string): string {
  // Two such halves of characters would get the same bytes.
  if (/\p{Surrogate}/u.test(text)) {
    throw new TypeError("An id with an incomplete character can't be stored on disk.");
  }
  if (text === '') {
    return '%';
  }
  return text.replace(/[^a-z\d_-]/gu, (character, index: number) => {
    if (/[A-Z]/.test(character)) {
      return `+${character.toLowerCase()}`;
    }
    // A name can't be `..`, hidden, or end with a dot, which Windows drops.
    return character === '.' && index > 0 && index < text.length - 1 ? character : toHex(character);
  });
}

/** The text of a folder name, or `undefined` if `encodeName` didn't make it. */
export function decodeName(name: string): string | undefined {
  try {
    const text =
      name === '%'
        ? ''
        : name.replace(/\+([a-z])|(?:%[\da-f]{2})+/g, (code, letter?: string) =>
            letter ? letter.toUpperCase() : decodeURIComponent(code),
          );
    return encodeName(text) === name ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The folders of a cluster, below the directory of the module. */
export const toFolders = ({ cluster, key }: ClusterRef): readonly string[] => [cluster, ...key.map(encodeName)];

// Media types as endings

const endings = new Map([
  ['application/json', 'json'],
  ['application/pdf', 'pdf'],
  ['application/zip', 'zip'],
  ['audio/flac', 'flac'],
  ['audio/mp4', 'm4a'],
  ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['image/avif', 'avif'],
  ['image/gif', 'gif'],
  ['image/heic', 'heic'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/svg+xml', 'svg'],
  ['image/tiff', 'tiff'],
  ['image/webp', 'webp'],
  ['text/csv', 'csv'],
  ['text/html', 'html'],
  ['text/markdown', 'md'],
  ['text/plain', 'txt'],
  ['text/vtt', 'vtt'],
  ['video/mp4', 'mp4'],
  ['video/quicktime', 'mov'],
  ['video/webm', 'webm'],
]);
const types = new Map([...endings].map(([type, ending]) => [ending, type]));

/** The ending of a file. A media type without a usual one is written out: `model%2fgltf-binary`. */
export const toEnding = (type: string): string => endings.get(type) ?? encodeName(type);

/** The media type of an ending. */
export const fromEnding = (ending: string): string | undefined => types.get(ending) ?? decodeName(ending);

// Elements as file names

/** What the name of a file tells about an element. */
export interface FileEntry {
  readonly field: string;
  readonly locale?: string;
  readonly state: Omit<ElementState, 'value'>;
  readonly revision: number;
  readonly ending: string;
}

const formatBase = (base: VersionData | null | undefined): string =>
  base === undefined ? '' : `-${base === null ? 'new' : Version.format(base)}`;

const formatState = ({ stage, published, removed, base, complete }: FileEntry['state']): string => {
  if (stage === 'draft') {
    return `draft${formatBase(base)}${complete === false ? '-incomplete' : ''}`;
  }
  if (stage === 'removed') {
    return `${published}-${removed}`;
  }
  return `${published ?? 'public'}${stage === 'deprecated' ? `~deprecated${formatBase(base)}` : ''}`;
};

export const formatFile = ({ field, locale, state, revision, ending }: FileEntry): string =>
  `${field}${locale === undefined ? '' : `@${locale}`}~${formatState(state)}~${revision}.${ending}`;

const number = '\\d{1,16}';
const base = '(?:-(new|\\d+\\.\\d+))?';
const filePattern = new RegExp(
  `^([A-Za-z\\d.]+)(?:@([A-Za-z\\d-]+))?~(?:(draft)${base}(-incomplete)?|(${number})-(${number})|(${number}|public)(?:~(deprecated)${base})?)~(${number})\\.([^~]+)$`,
);

const parseBase = (text: string | undefined): { base?: VersionData | null } =>
  text === undefined ? {} : { base: text === 'new' ? null : (Version.parse(text) as VersionData) };

/** What a file name tells, or `undefined` if the module didn't make it. */
export function parseFile(name: string): FileEntry | undefined {
  const match = filePattern.exec(name);
  if (!match) {
    return undefined;
  }
  const [, field, locale, draft, draftBase, incomplete, from, to, since, deprecated, endBase, revision, ending] = match;
  let state: FileEntry['state'];
  if (draft) {
    state = { stage: 'draft', ...parseBase(draftBase), complete: !incomplete };
  } else if (from) {
    state = { stage: 'removed', published: Number(from), removed: Number(to) };
  } else {
    const published = since === 'public' ? {} : { published: Number(since) };
    state = deprecated
      ? { stage: 'deprecated', ...published, ...parseBase(endBase) }
      : { stage: 'public', ...published };
  }
  return {
    field: field as string,
    ...(locale !== undefined && { locale }),
    state,
    revision: Number(revision),
    ending: ending as string,
  };
}

/** The slot of a file in the folder of a cluster. */
export const toSlot = ({ cluster, key }: ClusterRef, { field, locale }: Pick<FileEntry, 'field' | 'locale'>): Slot => ({
  cluster,
  key,
  field,
  ...(locale !== undefined && { locale }),
});

/** A head has only a revision: `head~7.json`. The name of an element has more parts, even for a field named `head`. */
export const formatHead = (revision: number): string => `head~${revision}.json`;

export const parseHead = (name: string): number | undefined => {
  const match = /^head~(\d{1,16})\.json$/.exec(name);
  return match ? Number(match[1]) : undefined;
};
