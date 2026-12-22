import { existsSync } from 'node:fs';
import * as path from 'node:path';
import dts from 'vite-plugin-dts';
import { defineConfig } from 'vitest/config';

const { NX_WORKSPACE_ROOT } = process.env;

// In the monorepo, use the source of the other olo packages. In the standalone repository, use the packages from npm.
const sources: Record<string, string> = {
  'olo-id': '../olo-id/src/index.ts',
  'olo-locale/grammar': '../olo-locale/src/grammar/index.ts',
  'olo-locale/word': '../olo-locale/src/word/index.ts',
  'olo-locale': '../olo-locale/src/index.ts',
  'olo-logger': '../olo-logger/src/index.ts',
  'olo-mongo-client': '../olo-mongo-client/src/index.ts',
  'olo-neo4j-client': '../olo-neo4j-client/src/index.ts',
  'olo-shutdown': '../olo-shutdown/src/index.ts',
  'olo-platform': '../olo-platform/src/index.ts',
  'olo-rich-text/dialect': '../olo-rich-text/src/dialect/index.ts',
  'olo-rich-text/html': '../olo-rich-text/src/html/index.ts',
  'olo-rich-text/plain': '../olo-rich-text/src/plain/index.ts',
  'olo-rich-text': '../olo-rich-text/src/index.ts',
  'olo-phrases': '../olo-phrases/src/index.ts',
  'olo-message': '../olo-message/src/index.ts',
};
const alias = Object.entries(sources)
  .map(([name, file]) => [name, path.join(import.meta.dirname, file)] as const)
  .filter(([, file]) => existsSync(file))
  // Exact matches, so that 'olo-rich-text' doesn't also replace the start of 'olo-rich-text/html'.
  .map(([name, file]) => ({ find: new RegExp(`^${name}$`), replacement: file }));
const olo = /^olo-(id|locale|logger|message|phrases|platform|rich-text)(\/.*)?$/;

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: NX_WORKSPACE_ROOT ? '../../node_modules/.vite/packages/olo-cluster' : './node_modules/.vite',
  resolve: { alias },
  plugins: [
    // In the monorepo, tsconfig.build.json reads the built declarations of the other packages, which Nx builds first.
    // Their source would end up outside rootDir. pathsToAliases and the aliases above would turn them into relative paths.
    dts({
      tsconfigPath: path.join(import.meta.dirname, 'tsconfig.build.json'),
      exclude: ['src/**/*.spec.ts', 'src/**/*.shared.ts'],
      pathsToAliases: false,
      aliasesExclude: [olo],
    }),
  ],
  build: {
    outDir: NX_WORKSPACE_ROOT ? '../../dist/packages/olo-cluster' : './dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
    lib: {
      entry: {
        index: 'src/index.ts',
        cypher: 'src/cypher/index.ts',
        disk: 'src/disk/index.ts',
        memory: 'src/memory/index.ts',
        mongodb: 'src/mongodb/index.ts',
      },
      formats: ['es'],
    },
    rolldownOptions: {
      // Zod is a peer dependency, so the app's single instance is used.
      external: [olo, 'zod', /^zod\//, /^node:/],
    },
  },
  test: {
    name: 'olo-cluster',
    watch: false,
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    coverage: {
      reportsDirectory: NX_WORKSPACE_ROOT ? '../../coverage/packages/olo-cluster' : './coverage',
      provider: 'v8',
    },
  },
});
