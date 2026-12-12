/**
 * Pure Loss Reconciliation & Oscilloscope Power-Window Extraction Engine
 *
 * Zero DOM / React / localStorage dependencies.
 * Implements WAVE-Design-v1.1 Section 04 & Section 06 Rules #2, #3:
 * 1. Reconcile measured/extracted MOSFET loss against MOS Selector WCCA [Min, Typ, Max] envelope.
 * 2. Guard against double-counting Qrr/Eoss when measured Eon already includes reverse recovery.
 * 3. Extract Joule-conserving mission stage power from oscilloscope power channels over [X1, X2].
 */

import type {
  LossReconciliationMetricRow,
  LossReconciliationReport,
  MeasuredLossSnapshot,
  ReconciliationBandStatus,
  ScopePowerWindowExtraction,
  ThermalPowerStage,
  ThermalSourceId,
} from '../../../contracts/thermalContracts';
import type { MosfetDevice, OperatingConfig } from '../../mosSelector/types';
import { evaluateDevice } from '../../mosSelector/wccaEngine';
import { integratePowerWaveformWindow } from './powerTempModel';

function classifyAgainstBand(
  measured: number | null | undefined,
  minVal: number | null,
  maxVal: number | null,
): ReconciliationBandStatus {
  if (measured === null || measured === undefined || !Number.isFinite(measured)) {
    return 'not_available';
  }
  if (minVal === null || maxVal === null || !Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    return 'not_available';
  }
  const lo = Math.min(minVal, maxVal);
  const hi = Math.max(minVal, maxVal);
  const eps = Math.max(1e-6, Math.abs(hi - lo) * 1e-4);
  if (measured > hi + eps) return 'above_max';
  if (measured < lo - eps) return 'below_min';
  return 'within_envelope';
}

function pctDiff(measured: number | null | undefined, typVal: number | null): number | null {
  if (
    measured === null ||
    measured === undefined ||
    !Number.isFinite(measured) ||
    typVal === null ||
    !Number.isFinite(typVal) ||
    Math.abs(typVal) < 1e-9
  ) {
    return null;
  }
  return ((measured - typVal) / Math.abs(typVal)) * 100;
}

/**
 * Reconciles a MeasuredLossSnapshot (from Tab 4 breakdown, direct power wave, or scope window)
 * against the MOS Selector WCCA [Min, Typ, Max] envelope for a given device & operating config.
 */
export function reconcileMeasuredLossWithWcca(
  measured: MeasuredLossSnapshot,
  device: MosfetDevice,
  cfg: OperatingConfig,
): LossReconciliationReport {
  const warnings: string[] = [];

  // If measured snapshot includes an explicit test temperature, evaluate WCCA at that Tj
  // for Typ while keeping Min/Max temperature corners intact when not overridden, or pin Tj when requested.
  const evalCfg: OperatingConfig =
    measured.tempC !== undefined && Number.isFinite(measured.tempC)
      ? {
          ...cfg,
          tj: {
            ...cfg.tj,
            typ: measured.tempC,
            min: Math.min(cfg.tj.min, measured.tempC),
            max: Math.max(cfg.tj.max, measured.tempC),
          },
        }
      : cfg;

  const wcca = evaluateDevice(device, evalCfg);
  const vdsMaxV = device.meta.vds_max_V;
  const vdsDeratingLimitV = vdsMaxV * (cfg.vdsDeratingFactor || 0.8);

  if (wcca.error || !wcca.min || !wcca.typ || !wcca.max) {
    return {
      valid: false,
      devicePartNumber: device.meta.part_number,
      measuredLabel: measured.label,
      overallStatus: 'not_available',
      rows: [],
      vdsDeratingLimitV,
      vdsPeakOverDerating:
        measured.vdsPeakV !== undefined && Number.isFinite(measured.vdsPeakV)
          ? measured.vdsPeakV > vdsDeratingLimitV
          : null,
      qrrDoubleCountGuardNote: 'WCCA 评估未通过或参数缺失，无法完成对账。',
      warnings: [wcca.error || 'WCCA 计算结果不完整'],
    };
  }

  const pMin = wcca.min;
  const pTyp = wcca.typ;
  const pMax = wcca.max;

  const measuredSw =
    measured.pSwTotalW !== undefined && Number.isFinite(measured.pSwTotalW)
      ? measured.pSwTotalW
      : measured.pTurnOnW !== undefined || measured.pTurnOffW !== undefined
        ? (measured.pTurnOnW ?? 0) + (measured.pTurnOffW ?? 0)
        : null;

  // Rule #3 Qrr double-count guard:
  // If measured Eon/P_on already includes Qrr & Eoss (standard Vds*Ids waveform integral),
  // compare measured P_sw against WCCA (P_sw + P_rr + P_oss) instead of pure overlap P_sw alone!
  const eonIncludesQrr = measured.eonIncludesQrr !== false;
  const wccaSwMin = eonIncludesQrr ? pMin.parts.pSw + pMin.parts.pRr + pMin.parts.pOss : pMin.parts.pSw;
  const wccaSwTyp = eonIncludesQrr ? pTyp.parts.pSw + pTyp.parts.pRr + pTyp.parts.pOss : pTyp.parts.pSw;
  const wccaSwMax = eonIncludesQrr ? pMax.parts.pSw + pMax.parts.pRr + pMax.parts.pOss : pMax.parts.pSw;

  const qrrDoubleCountGuardNote = eonIncludesQrr
    ? '已启用防重复计入保护：波形积分 Eon 已包含反向恢复 Qrr 与输出电容 Eoss，开关损耗对账基准已自动对齐为 WCCA (P_sw + P_rr + P_oss)，不重复叠加 Qrr。'
    : '当前标记为纯开关交叠损耗（不含 Qrr/Eoss），开关损耗对账基准使用 WCCA 纯交叠 P_sw。';

  const rows: LossReconciliationMetricRow[] = [
    {
      key: 'pTotal',
      label: '单管总损耗 P_total',
      unit: 'W',
      measured: Number.isFinite(measured.pTotalW) ? measured.pTotalW : null,
      wccaMin: pMin.pPwmTotal,
      wccaTyp: pTyp.pPwmTotal,
      wccaMax: pMax.pPwmTotal,
      diffVsTypPct: pctDiff(measured.pTotalW, pTyp.pPwmTotal),
      status: classifyAgainstBand(measured.pTotalW, pMin.pPwmTotal, pMax.pPwmTotal),
    },
    {
      key: 'pCond',
      label: '导通损耗 P_cond',
      unit: 'W',
      measured: measured.pCondW !== undefined && Number.isFinite(measured.pCondW) ? measured.pCondW : null,
      wccaMin: pMin.parts.pCond,
      wccaTyp: pTyp.parts.pCond,
      wccaMax: pMax.parts.pCond,
      diffVsTypPct: pctDiff(measured.pCondW, pTyp.parts.pCond),
      status: classifyAgainstBand(measured.pCondW, pMin.parts.pCond, pMax.parts.pCond),
    },
    {
      key: 'pSw',
      label: eonIncludesQrr ? '开关总损耗 P_sw(含Qrr/Eoss)' : '开关交叠损耗 P_sw',
      unit: 'W',
      measured: measuredSw,
      wccaMin: wccaSwMin,
      wccaTyp: wccaSwTyp,
      wccaMax: wccaSwMax,
      diffVsTypPct: pctDiff(measuredSw, wccaSwTyp),
      status: classifyAgainstBand(measuredSw, wccaSwMin, wccaSwMax),
      note: eonIncludesQrr ? '对齐 WCCA P_sw+P_rr+P_oss' : '对齐 WCCA P_sw',
    },
    {
      key: 'pFreewheel',
      label: '死区/续流损耗 P_dead',
      unit: 'W',
      measured:
        measured.pFreewheelW !== undefined && Number.isFinite(measured.pFreewheelW)
          ? measured.pFreewheelW
          : null,
      wccaMin: pMin.parts.pDead,
      wccaTyp: pTyp.parts.pDead,
      wccaMax: pMax.parts.pDead,
      diffVsTypPct: pctDiff(measured.pFreewheelW, pTyp.parts.pDead),
      status: classifyAgainstBand(measured.pFreewheelW, pMin.parts.pDead, pMax.parts.pDead),
    },
  ];

  let vdsPeakOverDerating: boolean | null = null;
  if (measured.vdsPeakV !== undefined && Number.isFinite(measured.vdsPeakV)) {
    vdsPeakOverDerating = measured.vdsPeakV > vdsDeratingLimitV;
    rows.push({
      key: 'vdsPeak',
      label: '实测峰值电压 Vds_peak',
      unit: 'V',
      measured: measured.vdsPeakV,
      wccaMin: evalCfg.vbus.min,
      wccaTyp: evalCfg.vbus.typ,
      wccaMax: vdsDeratingLimitV,
      diffVsTypPct: pctDiff(measured.vdsPeakV, vdsDeratingLimitV),
      status: measured.vdsPeakV > vdsDeratingLimitV ? 'above_max' : 'within_envelope',
      note: `降额上限 = ${(cfg.vdsDeratingFactor * 100).toFixed(0)}% × ${vdsMaxV}V = ${vdsDeratingLimitV.toFixed(1)}V`,
    });
    if (vdsPeakOverDerating) {
      warnings.push(
        `实测 Vds_peak (${measured.vdsPeakV.toFixed(1)}V) 超过降额上限 (${vdsDeratingLimitV.toFixed(1)}V)，存在雪崩/过压风险！`,
      );
    }
  }

  const totalStatus = rows[0].status;
  if (totalStatus === 'above_max') {
    warnings.push(
      `实测总损耗 (${measured.pTotalW.toFixed(3)}W) 高于 WCCA Max 包络 (${pMax.pPwmTotal.toFixed(3)}W)，建议检查寄生电感、驱动电流降额、实测结温或电流采样标定。`,
    );
  } else if (totalStatus === 'below_min') {
    warnings.push(
      `实测总损耗 (${measured.pTotalW.toFixed(3)}W) 低于 WCCA Min 包络 (${pMin.pPwmTotal.toFixed(3)}W)，请核查工况电流/占空比或探头延时对齐。`,
    );
  }

  return {
    valid: true,
    devicePartNumber: device.meta.part_number,
    measuredLabel: measured.label,
    overallStatus: totalStatus,
    rows,
    vdsDeratingLimitV,
    vdsPeakOverDerating,
    qrrDoubleCountGuardNote,
    warnings,
  };
}

export interface ScopePowerChannelLike {
  name: string;
  unit?: string;
  t: ArrayLike<number>;
  v: ArrayLike<number>;
}

function isLikelyPowerChannel(ch: ScopePowerChannelLike): boolean {
  const unit = (ch.unit || '').trim().toLowerCase();
  if (unit === 'w' || unit === 'watt' || unit === 'watts' || unit === 'kw' || unit === 'mw') {
    return true;
  }
  const name = ch.name.toLowerCase();
  return (
    /(^|[\s_\-(])p([_\-\s]|$)/.test(name) ||
    name.includes('power') ||
    name.includes('loss') ||
    name.includes('功率') ||
    name.includes('损耗') ||
    /^p(q[1-4]|[abc][hl]|_mos|_tot|_all)/i.test(ch.name.trim())
  );
}

function unitScaleToWatts(unit?: string): number {
  const u = (unit || '').trim().toLowerCase();
  if (u === 'kw') return 1000;
  if (u === 'mw') return 1e-3;
  return 1;
}

/**
 * Extracts a Joule-conserving ThermalPowerStage from oscilloscope waveform channel(s)
 * over the selected time window [windowStartSec, windowEndSec].
 *
 * Matching rules:
 * 1. If power channels explicitly match source IDs (e.g. `P_Q1`, `Power_AH`, `AL_loss`), map each directly.
 * 2. Otherwise, if a single power channel (or total/primary power channel) is found, apply its average
 *    power cleanly across all target sourceIds and emit an informational note.
 */
export function extractMissionStageFromScopeChannels(params: {
  channels: ScopePowerChannelLike[];
  windowStartSec: number;
  windowEndSec: number;
  sourceIds: readonly ThermalSourceId[];
  stageLabel?: string;
  explicitChannelName?: string;
}): ScopePowerWindowExtraction {
  const { channels, windowStartSec, windowEndSec, sourceIds, stageLabel, explicitChannelName } = params;
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!channels || channels.length === 0) {
    return {
      valid: false,
      windowStartSec,
      windowEndSec,
      durationSec: 0,
      stage: null,
      perSourceEnergyJ: {},
      perSourceAvgPowerW: {},
      matchedChannels: [],
      totalEnergyJ: 0,
      warnings,
      errors: ['当前示波器标签页没有可用通道。'],
    };
  }

  const t0 = Math.min(windowStartSec, windowEndSec);
  const t1 = Math.max(windowStartSec, windowEndSec);
  if (!(t1 > t0)) {
    return {
      valid: false,
      windowStartSec: t0,
      windowEndSec: t1,
      durationSec: 0,
      stage: null,
      perSourceEnergyJ: {},
      perSourceAvgPowerW: {},
      matchedChannels: [],
      totalEnergyJ: 0,
      warnings,
      errors: ['选区时间宽度必须大于 0（请拖动 X1/X2 游标或确保波形时长 > 0）。'],
    };
  }

  const candidatePowerChannels = explicitChannelName
    ? channels.filter((c) => c.name === explicitChannelName)
    : channels.filter(isLikelyPowerChannel);

  if (candidatePowerChannels.length === 0) {
    return {
      valid: false,
      windowStartSec: t0,
      windowEndSec: t1,
      durationSec: t1 - t0,
      stage: null,
      perSourceEnergyJ: {},
      perSourceAvgPowerW: {},
      matchedChannels: [],
      totalEnergyJ: 0,
      warnings,
      errors: ['未在当前示波器标签页中识别到功率通道（单位 W 或名称含 P / Power / 功率 / 损耗）。可先用数学通道计算 Vds×Ids。'],
    };
  }

  // Try matching per-source channels first
  const matchedBySource = new Map<ThermalSourceId, ScopePowerChannelLike>();
  for (const sid of sourceIds) {
    const rx = new RegExp(`(?:^|[^a-z0-9])p?_?${sid.toLowerCase()}(?:[^a-z0-9]|$)`, 'i');
    const found = candidatePowerChannels.find((ch) => rx.test(ch.name));
    if (found) {
      matchedBySource.set(sid, found);
    }
  }

  const fixedPowerW: Partial<Record<ThermalSourceId, number>> = {};
  const perSourceEnergyJ: Partial<Record<ThermalSourceId, number>> = {};
  const perSourceAvgPowerW: Partial<Record<ThermalSourceId, number>> = {};
  const matchedChannels: Array<{
    sourceId: ThermalSourceId;
    channelName: string;
    avgPowerW: number;
    energyJ: number;
  }> = [];

  let effectiveDuration = t1 - t0;
  let totalEnergyJ = 0;

  const toFloat64 = (arr: ArrayLike<number>): Float64Array =>
    arr instanceof Float64Array ? arr : Float64Array.from(arr);

  if (matchedBySource.size > 0) {
    for (const sid of sourceIds) {
      const ch = matchedBySource.get(sid);
      if (!ch) {
        fixedPowerW[sid] = 0;
        perSourceEnergyJ[sid] = 0;
        perSourceAvgPowerW[sid] = 0;
        continue;
      }
      const scale = unitScaleToWatts(ch.unit);
      const stats = integratePowerWaveformWindow(toFloat64(ch.t), toFloat64(ch.v), t0, t1);
      if (!stats.valid || stats.sampleCount < 2 || stats.durationSec <= 0) {
        warnings.push(`通道 ${ch.name} 在 [${t0.toExponential(2)}, ${t1.toExponential(2)}] s 内采样点不足，已按 0 W 计。`);
        fixedPowerW[sid] = 0;
        perSourceEnergyJ[sid] = 0;
        perSourceAvgPowerW[sid] = 0;
        continue;
      }
      const avgW = Math.max(0, stats.avgPowerW * scale);
      const eJ = Math.max(0, stats.energyJ * scale);
      effectiveDuration = stats.durationSec;
      fixedPowerW[sid] = avgW;
      perSourceAvgPowerW[sid] = avgW;
      perSourceEnergyJ[sid] = eJ;
      totalEnergyJ += eJ;
      matchedChannels.push({
        sourceId: sid,
        channelName: ch.name,
        avgPowerW: avgW,
        energyJ: eJ,
      });
    }
    if (matchedBySource.size < sourceIds.length) {
      warnings.push(
        `仅匹配到 ${matchedBySource.size}/${sourceIds.length} 路分立功率通道，其余管子已置 0 W（可在任务剖面表格中手动补全）。`,
      );
    }
  } else {
    // Broadcast first recognized power channel to all sources
    const primary = candidatePowerChannels[0];
    const scale = unitScaleToWatts(primary.unit);
    const stats = integratePowerWaveformWindow(toFloat64(primary.t), toFloat64(primary.v), t0, t1);
    if (!stats.valid || stats.sampleCount < 2 || stats.durationSec <= 0) {
      return {
        valid: false,
        windowStartSec: t0,
        windowEndSec: t1,
        durationSec: t1 - t0,
        stage: null,
        perSourceEnergyJ: {},
        perSourceAvgPowerW: {},
        matchedChannels: [],
        totalEnergyJ: 0,
        warnings,
        errors: [`功率通道 ${primary.name} 在选定时间窗口内有效点数不足。`],
      };
    }
    const avgW = Math.max(0, stats.avgPowerW * scale);
    const eJ = Math.max(0, stats.energyJ * scale);
    effectiveDuration = stats.durationSec;
    for (const sid of sourceIds) {
      fixedPowerW[sid] = avgW;
      perSourceAvgPowerW[sid] = avgW;
      perSourceEnergyJ[sid] = eJ;
      totalEnergyJ += eJ;
      matchedChannels.push({
        sourceId: sid,
        channelName: primary.name,
        avgPowerW: avgW,
        energyJ: eJ,
      });
    }
    warnings.push(
      `已提取单路功率通道「${primary.name}」均功 ${avgW.toFixed(3)} W（单管能量 ${eJ.toFixed(4)} J）并均分赋给全部 ${sourceIds.length} 颗 MOS（如仅单管发热请在任务表修改）。`,
    );
  }

  const stage: ThermalPowerStage = {
    id: `scope_stg_${Date.now().toString(36)}`,
    label: stageLabel || `示波器选区 (${effectiveDuration >= 1 ? `${effectiveDuration.toFixed(2)}s` : `${(effectiveDuration * 1e3).toFixed(2)}ms`})`,
    durationSec: effectiveDuration,
    fixedPowerW,
    modelScale: Object.fromEntries(sourceIds.map((sid) => [sid, 1])),
  };

  return {
    valid: true,
    windowStartSec: t0,
    windowEndSec: t1,
    durationSec: effectiveDuration,
    stage,
    perSourceEnergyJ,
    perSourceAvgPowerW,
    matchedChannels,
    totalEnergyJ,
    warnings,
    errors,
  };
}
