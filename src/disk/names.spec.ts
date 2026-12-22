import { describe, expect, it } from 'vitest';
import type { ElementState } from '../element.js';
import {
  decodeName,
  encodeName,
  type FileEntry,
  formatFile,
  fromEnding,
  parseFile,
  parseHead,
  toEnding,
} from './names.js';

describe('ids as folders', () => {
  it.each([
    ['sam', 'sam'],
    ['Sam', '+sam'],
    ['v1.2', 'v1.2'],
    ['..', '%2e%2e'],
    ['.lock', '%2elock'],
    ['end.', 'end%2e'],
    ['', '%'],
    ['a/b\\c', 'a%2fb%5cc'],
    ['a+b%2f~@', 'a%2bb%252f%7e%40'],
    ['ä\u{1F600}\0', '%c3%a4%f0%9f%98%80%00'],
  ])('writes %j as %s', (text, name) => {
    expect(encodeName(text)).toBe(name);
    expect(decodeName(name)).toBe(text);
  });

  it('tells texts apart that a disk may take for the same', () => {
    // The last two look the same, but have different characters.
    const texts = ['sam', 'Sam', 'SAM', '+sam', '%53am', 'é', 'e\u0301'];
    expect(new Set(texts.map((text) => encodeName(text).toLowerCase().normalize())).size).toBe(texts.length);
  });

  it('ignores folders that it did not make', () => {
    expect(['Sam', '%zz', '%ff', 'a%', '%41', 'a b'].map(decodeName)).toEqual(Array(6).fill(undefined));
    expect(() => encodeName('a\ud800')).toThrow('incomplete character');
  });
});

describe('elements as file names', () => {
  const entry = (name: string, state: Omit<ElementState, 'value'>, more: Partial<FileEntry> = {}) =>
    [name, { field: 'image', state, revision: 3, ending: 'jpg', ...more }] as const;
  it.each([
    entry('image~draft-new~3.jpg', { stage: 'draft', base: null, complete: true }),
    entry('image~draft-2.4~3.jpg', { stage: 'draft', base: [2, 4], complete: true }),
    entry('image~draft-2.4-incomplete~3.jpg', { stage: 'draft', base: [2, 4], complete: false }),
    entry('image~draft~3.jpg', { stage: 'draft', complete: true }),
    entry('image~public~3.jpg', { stage: 'public' }),
    entry('image~1766400000000~3.jpg', { stage: 'public', published: 1766400000000 }),
    entry('image~5~deprecated-2.4~3.jpg', { stage: 'deprecated', published: 5, base: [2, 4] }),
    entry('image~5-7~3.jpg', { stage: 'removed', published: 5, removed: 7 }),
    entry(
      'metaData.sound@de-DE~5~3.mp3',
      { stage: 'public', published: 5 },
      {
        field: 'metaData.sound',
        locale: 'de-DE',
        ending: 'mp3',
      },
    ),
    entry('image~5~3.model%2fgltf-binary', { stage: 'public', published: 5 }, { ending: 'model%2fgltf-binary' }),
  ])('%s', (name, file) => {
    expect(formatFile(file)).toBe(name);
    expect(parseFile(name)).toEqual(file);
  });

  it('ignores other files', () => {
    const names = ['Thumbs.db', 'head~7.json', 'image.jpg', 'image~5.jpg', 'image~x~1.jpg', 'image~5~1', 'a~5~1~2.b'];
    expect(names.map(parseFile)).toEqual(names.map(() => undefined));
    expect(['head~7.json', 'head~5~7.json', 'head~7.json.bak'].map(parseHead)).toEqual([7, undefined, undefined]);
  });

  it.each(['image/jpeg', 'image/svg+xml', 'model/gltf-binary', 'text/plain; charset=UTF-8', 'x/jpg'])(
    'keeps the media type %s',
    (type) => {
      expect(fromEnding(toEnding(type))).toBe(type);
    },
  );
});
