/**
 * Define content that is spread over several databases, with languages, lifecycle and versions.
 *
 * The design is in `architecture.md`.
 */

export {
  type Batch,
  type ClusterBatch,
  type ClusterStore,
  type Clusters,
  type ClustersOptions,
  type ClusterVersion,
  type CreateOptions,
  createClusters,
  type FindOptions,
  type HeadsOptions,
  type PublishOptions,
  type ReadOptions,
  type RemoveOptions,
  type SaveOptions,
  type UnpublishedChange,
  type WriteResult,
} from './create-clusters.js';
export {
  type ClusterDefinition,
  type ClusterFieldMap,
  type ClusterIdClass,
  defineCluster,
  type FieldEntry,
  getFields,
  getStorageKey,
  type KeyOf,
} from './define-cluster.js';
export type {
  ClusterRef,
  Element,
  ElementChange,
  ElementState,
  ElementUpdate,
  NewElement,
  Slot,
} from './element.js';
export {
  type AssetField,
  asset,
  type ClusterField,
  type ContentField,
  content,
  type DependentEnd,
  type FieldKind,
  type FindReferences,
  type GroupField,
  group,
  type Json,
  type LinkField,
  type LinkProperties,
  link,
  type PropertyField,
  type PropertyValue,
  property,
  type Together,
  type ValueField,
  type ValueFields,
} from './fields.js';
export { clusterMessages, clusterPhrases } from './messages.js';
export type {
  ClusterModule,
  ElementQuery,
  FindCondition,
  FindQuery,
  Head,
  HeadChange,
  HeadQuery,
  HeadState,
  HomeModule,
  NewHead,
  PublishedVersion,
  QueryState,
} from './module.js';
export type { VersionFor } from './read.js';
export { type Stage, StageSchema } from './stage.js';
export type {
  AssetData,
  AssetInput,
  AssetSource,
  AvailableField,
  ClusterContent,
  ClusterFields,
  ClusterFilter,
  ClusterHead,
  ClusterId,
  ClusterIdInput,
  ClusterInput,
  ClusterName,
  ClusterSelection,
  ClusterStamp,
  LinkedCluster,
  LinkTarget,
  MissingField,
} from './types.js';
export { Version, type VersionData, VersionSchema, type VersionSelector, VersionSelectorSchema } from './version.js';
export type { ClusterChange } from './write.js';
