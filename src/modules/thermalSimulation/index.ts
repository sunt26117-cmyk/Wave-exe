/**
 * Public Entry Point for the Multi-Heat-Source Electro-Thermal Simulation Module
 */

export * from '../../contracts/thermalContracts';
export {
  evaluatePowerAtTemp,
  normalizePowerTempPoints,
  createPowerTempModel,
  integratePowerWaveformWindow,
  extractDirectPowerTempModel,
  generateDirectPowerTempSpiceLib,
  type PowerEvalResult,
  type DirectPowerWaveInputTrace,
} from './core/powerTempModel';
export {
  convertFosterToCauerPure,
  normalizePackageRcToCauer,
  createPackageRcModel,
  parsePackageRcText,
  DEFAULT_PACKAGE_RC_PRESETS,
  type NormalizedPackageCauer,
} from './core/packageRc';
export {
  validateThermalJob,
  solveThermalJob,
  alignSteadyMatrixBySourceId,
  parseSteadyMatrixText,
  createDefaultCoupledRcModel,
  createReference4MosMatrixModel,
} from './core/solver';
export { buildThermalResultScopeTab } from './core/waveAdapter';
export { buildPowerTempModelFromMosWcca, DEFAULT_WCCA_TEMP_GRID_C } from './mosWccaBridge';
export {
  buildOperatingPointSnapshotFromDyno,
  previewDynoOperatingPointForMosConfig,
  type DynoOperatingPointInput,
  type MosConfigPreviewDiffRow,
  type DynoToMosPreviewResult,
} from './core/dynoToMosBridge';
export {
  reconcileMeasuredLossWithWcca,
  extractMissionStageFromScopeChannels,
  type ScopePowerChannelLike,
} from './core/reconciliation';
export {
  runCandidateThermalComparison,
  lookupAllowablePowerScale,
  lookupAllowablePulseDuration,
  serializeThermalProject,
  parseThermalProject,
} from './core/advancedAnalysis';
export { thermalSimHub, type ThermalSimHubSnapshot } from './hub';
