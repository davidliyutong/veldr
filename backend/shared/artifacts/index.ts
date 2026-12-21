export {
  MANIFEST_CHANNELS,
  MANAGED_DEP_IDS,
  PINNED_MANIFEST_PUBKEYS,
  isSafeFilename,
  isValidVersionTag,
  type ManifestChannel,
  type ManagedDepId,
  type ManifestPublicKey,
  type SubscriptionGatePin,
  type DepsManifestV1,
} from './manifest.ts';

export { type NpmTarball } from './pins/index.ts';

export {
  COMPILED_SUBSCRIPTION_GATES,
  DEPENDENCY_DESCRIPTORS,
  DEPENDENCY_DESCRIPTOR_MAP,
  compiledModelCatalogVersion,
  summarizeSubscriptionGates,
  type CachedMachineCliStatus,
  type CachedMachineSdkStatus,
  type DepHealthStatus,
  type DepOverrideRecord,
  type DepOverrideSnapshot,
  type DependencyResolveContext,
  type DepsResolver,
  type EffectiveAiRuntimePin,
  type EffectiveCodeServerPin,
  type EffectiveDepStatusMap,
  type EffectiveModelCatalogPin,
  type EffectivePin,
  type ManagedDepDoctorItem,
  type ManagedDepPinMap,
  type PinSource,
  type SetOverrideInput,
} from './descriptors.ts';

export { catalogModelsSchema, validateCatalogModels, type CatalogModel } from './model-catalog.ts';

export { DEFAULT_RETENTION_MS, ArtifactStore, type ManifestCacheState } from './store.ts';
