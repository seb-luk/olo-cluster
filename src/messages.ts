import { defineMessages, oloteoMessages } from 'olo-message';

/** The messages that `olo-message` doesn't have. Add them to the messages of the app if it defines its own. */
export const clusterMessages = {
  /** Somebody else has changed the cluster since it was read. */
  cluster_conflict: { status: 409, flavor: 'error' },
  /** A draft has to be completed before it can be published. */
  cluster_incomplete: { status: 422, flavor: 'error' },
} as const;

/**
 * The texts of `clusterMessages`, in `en-GB` and `de-DE`, for the phrase store of the app.
 *
 * @example
 * createPhrases({ locales: AppLocale, catalogues: [...oloteoPhrases, ...clusterPhrases] });
 */
export const clusterPhrases = [
  {
    domain: 'cluster',
    locale: 'en-GB',
    phrases: {
      conflict: 'Somebody else has changed this content in the meantime. Please load it again.',
      incomplete: 'This content isn’t complete yet, so it can’t be published.',
    },
  },
  {
    domain: 'cluster',
    locale: 'de-DE',
    phrases: {
      conflict: 'Jemand anderes hat diesen Inhalt inzwischen geändert. Bitte lade ihn neu.',
      incomplete: 'Dieser Inhalt ist noch nicht vollständig und kann deshalb nicht veröffentlicht werden.',
    },
  },
] as const;

/** All messages that the package uses. */
export const Messages = /* @__PURE__ */ defineMessages({ ...oloteoMessages, ...clusterMessages });
