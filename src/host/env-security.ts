// Stable environment-security API. Internal helpers are not public entry points.
export {
  MAX_ENV_PATH_LENGTH,
  MAX_COMFY_BASE_URL_LENGTH,
  EXECUTABLE_MANIFEST_VERSION,
  TRUSTED_EXECUTION_RECORDS_FILENAME,
  OFFICIAL_COMFY_RELEASE_VERSION,
  OFFICIAL_COMFY_RELEASE_SHA256,
  DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS,
  COMFY_DESKTOP_PUBLISHERS,
  type EnvSecurityErrorCode,
  EnvSecurityError,
  type AuthenticodeSignatureStatus,
  type AuthenticodeSignatureInfo,
  type VerifyWindowsAuthenticodeOptions,
  type AuthenticodeVerifier,
  type EntrypointTrustAnchorKind,
  type PythonTrustAnchorKind,
  type TrustRecordSourceKind,
  type EntrypointReleaseVerificationKind,
  type VerifiedInterpreterTrustRecord,
  type VerifiedEntrypointTrustRecord,
  type ExtensionTrustSourceKind,
  type VerifiedExtensionTrustRecord,
  type LegacyManagedInstallTrustRecord,
  type ManagedInstallTrustRecord,
  type ApprovedExtensionAuthorization,
  type ExecutionTrustContext,
} from './env-security/contracts.js';
export {
  isUncOrDevicePath,
  isWindowsStorePythonAlias,
  type ValidateLocalPathOptions,
  validateLocalFilesystemPath,
  validateLocalFilesystemPathSync,
  resolveSafeLocalRealDirSync,
  resolveSafeLocalRealFileSync,
  type PeBinaryInspection,
  inspectPeBinaryBuffer,
} from './env-security/local-paths.js';
export {
  formatUrlOriginFromParts,
  isBlockedComfyDestinationIp,
  isLoopbackIp,
  isLoopbackHostname,
  type ValidatedComfyBaseUrl,
  type ResolvedComfyDestination,
  validateComfyBaseUrl,
  resolveAndValidateComfyDestination,
} from './env-security/destination.js';
export {
  clearAuthenticodeCacheForTest,
  computeFileSha256Hex,
  isTrustedAuthenticodeSubject,
  verifyWindowsAuthenticodeSignature,
  loadManagedInstallTrustRecords,
  upsertManagedInstallTrustRecord,
  upsertVerifiedInterpreterTrustRecord,
  upsertVerifiedEntrypointTrustRecord,
  upsertVerifiedExtensionTrustRecord,
} from './env-security/trust-store.js';
export {
  type ExecutableSourceManifest,
  computeExecutableManifestSha256,
  collectExecutableSourceManifestForDirectory,
  collectComfyExecutableSourceManifest,
  computeExecutableSourceManifestFromZipBuffer,
  assertExecutableManifestExactMatch,
} from './env-security/manifest.js';
export {
  type ReleaseDependencyManifest,
  computeReleaseDependencyManifestFromZipBuffer,
  readVerifiedDependencyFiles,
  verifyAndStageTrustedReleaseDependencyFiles,
} from './env-security/dependencies.js';
export {
  buildVerifiedExtensionTrustRecord,
  enrollExistingExtensionsForComfyCodeDir,
} from './env-security/extensions.js';
export {
  type LegacyTrustMigrationReport,
  type MigrateLegacyTrustRecordsOptions,
  migrateLegacyTrustRecords,
} from './env-security/trust-validation.js';
export {
  collectCoreComfyFileDigests,
  buildVerifiedInterpreterTrustRecord,
  buildVerifiedEntrypointTrustRecord,
  type VerifiedComfyLayout,
  verifyTrustedComfyLayout,
} from './env-security/layout.js';
export {
  verifyTrustedBasePythonForBootstrap,
  verifyTrustedBootstrapVenvInterpreter,
  collectTrustedPythonDirectories,
  verifyTrustedPythonInterpreter,
  isPlausibleLocalPythonPathSync,
} from './env-security/interpreter.js';
export {
  annotateDistroCandidatesTrust,
  OperatorColdStartEnrollmentManager,
  type PreparedEnrollmentInput,
  type ConfirmedEnrollmentResult,
} from './env-security/operator-enroll.js';
