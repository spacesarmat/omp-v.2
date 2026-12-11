export { torrentEngineSchema } from './generated/torrent-engine.schema.js';
export {
  validateAddTorrentRequest,
  validateTorrentStatus,
  validateEngineError,
  validateEngineEvent,
  validateEngineStatus,
  validateEngineManagerConfig,
  validateEngineCapabilities,
  validateEngineHealth,
} from './validate.js';
export type { ValidationResult } from './validate.js';
export type * from './generated/torrent-engine.js';