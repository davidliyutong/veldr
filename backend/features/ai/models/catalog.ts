// Re-exports the canonical local AI model catalog from #shared/artifacts so
// both features/ai and features/deps share one model catalog schema & list.
export {
  MODEL_CATALOG,
  RUNTIME_ABI_VERSION,
  catalogFileSchema,
  catalogModelSchema,
  catalogModelsSchema,
  modelById,
  validateCatalogModels,
  type CatalogFile,
  type CatalogModel,
  type ModelCatalogEntry,
  type ModelId,
  type ModelRole,
} from '#shared/artifacts/model-catalog.ts';
