import { cacheOperations, type CacheWorkerData } from './cache.ts';
export function operations({ base }: CacheWorkerData) {
  return cacheOperations(base);
}
