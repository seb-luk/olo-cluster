/**
 * The global APIs the package uses beyond standard JavaScript. Browsers and server runtimes all have them.
 *
 * `tsconfig.lib.json` checks the package without DOM and Node types, so a global that is missing here can't be used
 * by accident. With DOM or Node types, the real declarations are used instead.
 */

interface ReadableStream<R = unknown> {
  getReader(): { read(): Promise<{ done: boolean; value?: R }> };
}

interface Blob {
  readonly size: number;
  readonly type: string;
  stream(): ReadableStream<Uint8Array>;
}

declare const crypto: { randomUUID(): string };

declare const Blob: new (parts?: readonly Uint8Array[], options?: { readonly type?: string }) => Blob;
