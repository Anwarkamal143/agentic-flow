/**
 * A backup's files (ADR-0097), shared by the runtime, which makes backups, and
 * the CLI, which checks them with no runtime. Nothing here opens the
 * factory's own database.
 *
 *   factory.db      a copy of the database, redacted again and marked as a backup's
 *   config.json     the bootstrap configuration, redacted
 *   artifacts/      the contents of the Artifacts the database has
 *   git/<id>.bundle one Factory Clone's refs, and every commit the database needs
 *   manifest.json   written last: without it, the backup isn't complete
 */
export {
  BACKUP_FORMAT,
  MANIFEST_FILE,
  readManifest,
  sealManifest,
  type Manifest,
  type ManifestRepository,
} from './manifest.js';
export {
  ClaimedDirectory,
  DirectoryTaken,
  hashFile,
  isInside,
  realTarget,
  writeFileSynced,
} from './files.js';
export { neededCommits, type NeededCommits } from './needed-commits.js';
export { RestoreRefused, restoreBackup, type Restored } from './restore.js';
export { verifyBackup, type VerifyResult } from './verify.js';
