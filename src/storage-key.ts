import type { ClusterRef } from './element.js';

/** Joins texts so that other texts never give the same result. */
export const joinKey = (parts: readonly string[]): string =>
  parts.map((part) => part.replaceAll('%', '%25').replaceAll('/', '%2F')).join('/');

/** The key of a cluster among all kinds: `entity/lotr/sam`. */
export const toKey = ({ cluster, key }: ClusterRef): string => joinKey([cluster, ...key]);

/** The cluster of a key. */
export const fromKey = (text: string): ClusterRef => {
  const [cluster, ...key] = text
    .split('/')
    .map((part) => part.replace(/%2F|%25/g, (code) => (code === '%25' ? '%' : '/')));
  return { cluster: cluster as string, key };
};
