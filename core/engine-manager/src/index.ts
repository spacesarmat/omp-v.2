export { deriveHealth, isValidEngineId } from './types.js';
export { EngineManager, EngineManagerError } from './engine-manager.js';
export { createEventBridge, type EventBridgeDeps } from './event-bridge.js';
export type {
  AddTorrentRequest,
  EngineCapabilities,
  EngineConfigTs,
  EngineError,
  EngineEvent,
  EngineFallbackPolicy,
  EngineHealth,
  EngineHealthStatus,
  EngineKind,
  EngineManagerConfig,
  EngineStatus,
  TorrentEngineAdapter,
  TorrentStatus,
} from './types.js';