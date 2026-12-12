/**
 * MOSFET WCCA -> WAVE-Test Pro Oscilloscope Switching Waveform Synthesizer & Bridge
 * Synthesizes physically consistent piecewise-linear Vgs(t), Vds(t), Ids(t), P_loss(t),
 * and PWM_Cmd(t) traces directly from evaluated WCCA channel timing/drive/loss parameters
 * and packages them into a lossless in-memory TabState for immediate Oscilloscope inspection.
 */

import type { TabState, WaveformChannel } from '../../types/models';
import { analyzeSamplingQuality } from '../qualityCheck';
import { getRawPaletteColor, getSavedThemeId } from '../themeManager';
import type {
  ChannelResult,
  EvalChannel,
  EvaluationResult,
  MosfetDevice,
  OperatingConfig,
} from './types';

export interface MosWccaPushOptions {
  channel: EvalChannel;
  cycles?: number;
  includeMillerBounce?: boolean;
  includePwmCmd?: boolean;
}

export interface MosWccaPushBuildResult {
  tab: TabState;
  summary: {
    partNumber: string;
    cornerLabel: string;
    sampleCount: number;
    fsHz: number;
    durationUs: number;
    fswKhz: number;
    vbusV: number;
    iPeakA: number;
    pAvgEstW: number;
  };
}

function makeScopeChannel(
  id: string,
  name: string,
  unit: string,
  color: string,
  t: Float64Array,
  v: Float32Array,
  fs: number,
  dt: number,
  meta: ReturnType<typeof analyzeSamplingQuality>,
  options?: {
    isMath?: boolean;
    badgeText?: string;
    expr?: string;
  }
): WaveformChannel {
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < v.length; i++) {
    const val = v[i];
    if (!Number.isFinite(val)) continue;
    if (val < mn) mn = val;
    if (val > mx) mx = val;
  }
  if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
    mn = -1;
    mx = 1;
  } else if (Math.abs(mx - mn) < 1e-6) {
    mn -= 0.5;
    mx += 0.5;
  } else {
    const pad = (mx - mn) * 0.12;
    mn -= pad;
    mx += pad;
  }

  return {
    id,
    name,
    unit,
    color,
    t,
    v,
    visible: true,
    vMin: mn,
    vMax: mx,
    coupling: 'DC',
    inverted: false,
    isMath: options?.isMath ?? false,
    channelKind: options?.isMath ? 'computed' : 'raw',
    derivedKind: options?.isMath ? 'math' : undefined,
    derivedBadge: options?.badgeText,
    mathExpression: options?.expr,
    sourceChannelIds: [],
    fs,
    dt,
    metadata: {
      ...meta,
      gapIndices: [...meta.gapIndices],
      signalNanCount: 0,
      dataProvenance: 'simulated_switching',
      sourceModel: 'mos_wcca_piecewise_switching_v1',
    },
  };
}

function safePositive(v: number, fallback: number): number {
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function lerp(a: number, b: number, u: number): number {
  const c = u < 0 ? 0 : u > 1 ? 1 : u;
  return a + (b - a) * c;
}

/**
 * Evaluates a single switching cycle at local phase time `tau` in [0, periodSec).
 * Models:
 * - Turn-on: td_on (0 -> Vth), t_ri (Ids 0 -> I_mos, Vgs Vth -> Vpl),
 *            t_fv (Vds Vbus -> Vds_on, Vgs held at Miller plateau Vpl + optional Qrr spike),
 *            post-Miller gate overdrive Vpl -> Vgs_eff
 * - ON conduction: Vgs = Vgs_eff, Vds = I_mos * Rds(on), Ids = I_mos
 * - Turn-off: td_off (Vgs_eff -> Vpl), t_rv (Vds Vds_on -> Vbus, Vgs held at Vpl),
 *             t_fi (Ids I_mos -> 0, Vgs Vpl -> Vth), tail discharge (Vth -> 0)
 * - Dead-time body diode conduction (for sync bridge / SVPWM freewheeling)
 * - Optional complementary-switch dv/dt Miller bounce peaking at `vMiller`
 */
function sampleSwitchingInstant(
  tau: number,
  periodSec: number,
  ch: ChannelResult,
  cfg: OperatingConfig,
  res: EvaluationResult,
  includeMillerBounce: boolean
): { vgs: number; vds: number; ids: number; pwmCmd: number } {
  const vbus = safePositive(ch.vbus, 12);
  const iMos = Math.max(0, Number.isFinite(ch.iPerMosLoad) ? ch.iPerMosLoad : 0);
  const rdsOhm = Math.max(1e-5, Number.isFinite(ch.rdsOhm) ? ch.rdsOhm : 0.005);
  const vdsOn = iMos * rdsOhm;
  const vsd = safePositive(ch.vsdTj, 0.85);
  const vgsEff = safePositive(ch.gd.vgsEff, 10);
  const vth = Math.min(vgsEff * 0.65, safePositive(ch.gd.vthEff, 2.5));
  const vpl = Math.min(vgsEff * 0.92, Math.max(vth + 0.15, safePositive(ch.gd.vplEff, 4.5)));

  // Static switch or 0% / 100% duty without PWM edges: synthesize a clean startup transient + steady state
  const isStatic =
    cfg.topology === 'STATIC_SWITCH' ||
    !ch.hasPwmEdges ||
    !(cfg.fswKhz > 0);

  if (isStatic) {
    const tdOn = safePositive(ch.tDelayOnNs, 25) * 1e-9;
    const tRi = safePositive(ch.tRiNs, 40) * 1e-9;
    const tFv = safePositive(ch.tFvNs, 60) * 1e-9;
    const tOver = Math.max(tdOn * 0.8, 25e-9);
    const tStart = periodSec * 0.12;
    const dutyOn = ch.dutyEffPct > 1 || cfg.topology === 'STATIC_SWITCH';

    if (!dutyOn) {
      return { vgs: 0, vds: vbus, ids: 0, pwmCmd: 0 };
    }
    if (tau < tStart) {
      return { vgs: 0, vds: vbus, ids: 0, pwmCmd: 0 };
    }
    const dt = tau - tStart;
    if (dt < tdOn) {
      return { vgs: lerp(0, vth, dt / tdOn), vds: vbus, ids: 0, pwmCmd: vgsEff };
    }
    if (dt < tdOn + tRi) {
      const u = (dt - tdOn) / tRi;
      return {
        vgs: lerp(vth, vpl, u),
        vds: vbus,
        ids: lerp(0, iMos, u),
        pwmCmd: vgsEff,
      };
    }
    if (dt < tdOn + tRi + tFv) {
      const u = (dt - tdOn - tRi) / tFv;
      return {
        vgs: vpl,
        vds: lerp(vbus, vdsOn, u),
        ids: iMos,
        pwmCmd: vgsEff,
      };
    }
    if (dt < tdOn + tRi + tFv + tOver) {
      const u = (dt - tdOn - tRi - tFv) / tOver;
      return { vgs: lerp(vpl, vgsEff, u), vds: vdsOn, ids: iMos, pwmCmd: vgsEff };
    }
    return { vgs: vgsEff, vds: vdsOn, ids: iMos, pwmCmd: vgsEff };
  }

  const tdOn = safePositive(ch.tDelayOnNs, 15) * 1e-9;
  const tRi = safePositive(ch.tRiNs, 15) * 1e-9;
  const tFv = safePositive(ch.tFvNs, 25) * 1e-9;
  const tdOff = safePositive(ch.tDelayOffNs, 25) * 1e-9;
  const tRv = safePositive(ch.tRvNs, 25) * 1e-9;
  const tFi = safePositive(ch.tFiNs, 15) * 1e-9;
  const tOverOn = Math.max(tdOn * 0.9, 12e-9);
  const tTailOff = Math.max(tFi * 0.9, 12e-9);

  const isResistive =
    cfg.topology === 'SINGLE_SWITCH' && cfg.singleSwitchLoadType === 'RESISTIVE';
  const hasFreewheelBodyDiode =
    (cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'LOW_SIDE') ||
    cfg.topology === 'THREE_PHASE_SVPWM';
  const tDead = Math.max(0, (Number.isFinite(ch.tdeadUsedNs) ? ch.tdeadUsedNs : 0) * 1e-9);

  const dutyFrac = Math.max(0.02, Math.min(0.98, ch.dutyEffPct / 100));
  const cmdLeadMargin = Math.max(periodSec * 0.08, tDead + 40e-9);
  const tCmdOn = Math.min(cmdLeadMargin, periodSec * 0.2);
  const rawOnDur = periodSec * dutyFrac;
  const minOnDur = tdOn + tRi + tFv + 5e-9;
  const maxOnDur = Math.max(minOnDur, periodSec - tCmdOn - tdOff - tRv - tFi - tTailOff - 5e-9);
  const onDur = Math.max(minOnDur, Math.min(maxOnDur, rawOnDur));
  const tCmdOff = tCmdOn + onDur;

  // Estimate reverse recovery current spike amplitude from WCCA P_rr (when applicable)
  const hasQrr =
    ch.parts.pRr > 1e-6 &&
    !(cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'LOW_SIDE') &&
    !isResistive;
  const fswHz = Math.max(1, cfg.fswKhz * 1e3);
  const qrrApproxC = hasQrr ? ch.parts.pRr / (vbus * fswHz) : 0;
  const tRrDur = Math.max(tFv * 0.45, Math.min(tFv * 0.95, 35e-9));
  const iRrPeak = hasQrr && tRrDur > 0 ? Math.min(iMos * 1.4, (2 * qrrApproxC) / tRrDur) : 0;

  const pwmCmd = tau >= tCmdOn && tau < tCmdOff ? vgsEff : 0;

  // 1) Pre-command OFF interval (with optional dead-time body diode freewheeling right before turn-on)
  if (tau < tCmdOn) {
    const inPreDead = hasFreewheelBodyDiode && tDead > 0 && tau >= tCmdOn - tDead;
    if (inPreDead) {
      return { vgs: 0, vds: -vsd, ids: -iMos, pwmCmd };
    }
    return { vgs: 0, vds: vbus, ids: 0, pwmCmd };
  }

  // 2) Turn-on delay: 0 -> Vth
  const dtOn = tau - tCmdOn;
  if (dtOn < tdOn) {
    const inPreDead = hasFreewheelBodyDiode && tDead > 0 && dtOn < tDead * 0.2;
    return {
      vgs: lerp(0, vth, dtOn / tdOn),
      vds: inPreDead ? -vsd : vbus,
      ids: inPreDead ? -iMos : 0,
      pwmCmd,
    };
  }

  // 3) Current rise (t_ri) + Voltage fall (t_fv)
  if (isResistive) {
    const tSwOn = Math.max(tRi + tFv, 1e-9);
    if (dtOn < tdOn + tSwOn) {
      const u = (dtOn - tdOn) / tSwOn;
      return {
        vgs: u < 0.35 ? lerp(vth, vpl, u / 0.35) : vpl,
        vds: lerp(vbus, vdsOn, u),
        ids: lerp(0, iMos, u),
        pwmCmd,
      };
    }
  } else {
    if (dtOn < tdOn + tRi) {
      const u = (dtOn - tdOn) / tRi;
      return {
        vgs: lerp(vth, vpl, u),
        vds: vbus,
        ids: lerp(0, iMos, u),
        pwmCmd,
      };
    }
    if (dtOn < tdOn + tRi + tFv) {
      const dtFv = dtOn - tdOn - tRi;
      const u = dtFv / tFv;
      let rrBump = 0;
      if (iRrPeak > 0 && dtFv < tRrDur) {
        const rrPhase = dtFv / tRrDur;
        rrBump = rrPhase < 0.35 ? iRrPeak * (rrPhase / 0.35) : iRrPeak * ((1 - rrPhase) / 0.65);
      }
      return {
        vgs: vpl,
        vds: lerp(vbus, vdsOn, u),
        ids: iMos + rrBump,
        pwmCmd,
      };
    }
  }

  // 4) Post-Miller overdrive & Steady ON conduction
  if (tau < tCmdOff) {
    const dtOver = dtOn - (tdOn + tRi + tFv);
    const vgs = dtOver < tOverOn ? lerp(vpl, vgsEff, dtOver / tOverOn) : vgsEff;
    return { vgs, vds: vdsOn, ids: iMos, pwmCmd };
  }

  // 5) Turn-off delay: Vgs_eff -> Vpl
  const dtOff = tau - tCmdOff;
  if (dtOff < tdOff) {
    return {
      vgs: lerp(vgsEff, vpl, dtOff / tdOff),
      vds: vdsOn,
      ids: iMos,
      pwmCmd,
    };
  }

  // 6) Voltage rise (t_rv) + Current fall (t_fi)
  if (isResistive) {
    const tSwOff = Math.max(tRv + tFi, 1e-9);
    if (dtOff < tdOff + tSwOff) {
      const u = (dtOff - tdOff) / tSwOff;
      return {
        vgs: u < 0.65 ? vpl : lerp(vpl, vth, (u - 0.65) / 0.35),
        vds: lerp(vdsOn, vbus, u),
        ids: lerp(iMos, 0, u),
        pwmCmd,
      };
    }
  } else {
    if (dtOff < tdOff + tRv) {
      const u = (dtOff - tdOff) / tRv;
      return {
        vgs: vpl,
        vds: lerp(vdsOn, vbus, u),
        ids: iMos,
        pwmCmd,
      };
    }
    if (dtOff < tdOff + tRv + tFi) {
      const u = (dtOff - tdOff - tRv) / tFi;
      return {
        vgs: lerp(vpl, vth, u),
        vds: vbus,
        ids: lerp(iMos, 0, u),
        pwmCmd,
      };
    }
  }

  // 7) Gate tail discharge (Vth -> 0)
  const tAfterFi = dtOff - (tdOff + tRv + tFi);
  if (tAfterFi < tTailOff) {
    return {
      vgs: lerp(vth, 0, tAfterFi / tTailOff),
      vds: vbus,
      ids: 0,
      pwmCmd,
    };
  }

  // 8) Post-turn-off dead time & parasitic Miller dv/dt bump when complementary switch turns on
  const inPostDead = hasFreewheelBodyDiode && tDead > 0 && tAfterFi < tTailOff + tDead;
  if (inPostDead) {
    return { vgs: 0, vds: -vsd, ids: -iMos, pwmCmd };
  }

  let vgsOff = 0;
  if (
    includeMillerBounce &&
    res.st &&
    res.st.applicable &&
    Number.isFinite(res.st.vMiller) &&
    res.st.vMiller > 0.02
  ) {
    const tCompOn = tTailOff + Math.max(tDead, 30e-9);
    const bumpWidth = Math.max(safePositive(res.st.tVfMinNs, 15) * 1e-9 * 2.5, 25e-9);
    if (tAfterFi >= tCompOn && tAfterFi < tCompOn + bumpWidth) {
      const u = (tAfterFi - tCompOn) / bumpWidth;
      vgsOff = u < 0.3 ? res.st.vMiller * (u / 0.3) : res.st.vMiller * ((1 - u) / 0.7);
    }
  }

  return { vgs: vgsOff, vds: vbus, ids: 0, pwmCmd };
}

/**
 * Builds a complete, lossless WAVE-Test Pro `TabState` containing synchronized MOSFET switching
 * waveforms (`Vgs`, `Vds`, `Ids`, `P_loss`, and optional `PWM_Cmd`) from a WCCA evaluation result.
 */
export function buildMosWccaSwitchingTab(
  mos: MosfetDevice,
  cfg: OperatingConfig,
  res: EvaluationResult,
  options: MosWccaPushOptions
): MosWccaPushBuildResult | null {
  const ch =
    options.channel === 'min'
      ? res.min
      : options.channel === 'typ'
        ? res.typ
        : res.max;
  if (!ch || res.error) return null;

  const isStatic = cfg.topology === 'STATIC_SWITCH' || !ch.hasPwmEdges || !(cfg.fswKhz > 0);
  const cycles = isStatic ? 1 : Math.max(1, Math.min(8, Math.round(options.cycles ?? 3)));
  const fswKhz = isStatic ? 0 : Math.max(0.1, cfg.fswKhz);
  const periodSec = isStatic
    ? Math.max(
        5e-6,
        (safePositive(ch.tDelayOnNs, 25) + safePositive(ch.tRiNs, 40) + safePositive(ch.tFvNs, 60)) *
          1e-9 *
          12
      )
    : 1 / (fswKhz * 1e3);

  const totalDurationSec = periodSec * cycles;

  // Choose uniform sampling step `dt` so the sharpest switching edge has crisp multi-point resolution
  // while keeping total sample count strictly within [2000, 60000] for instant WebGL2/FFT responsiveness.
  const fastestEdgeSec = Math.min(
    safePositive(ch.tRiNs, 20) * 1e-9,
    safePositive(ch.tFvNs, 25) * 1e-9,
    safePositive(ch.tRvNs, 25) * 1e-9,
    safePositive(ch.tFiNs, 20) * 1e-9
  );
  const idealDt = Math.max(fastestEdgeSec / 6, 0.5e-9);
  const rawCount = Math.round(totalDurationSec / idealDt);
  const n = Math.max(2400, Math.min(60000, rawCount));
  const dt = totalDurationSec / (n - 1);
  const fs = 1 / dt;

  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);
  const pLoss = new Float32Array(n);
  const includePwmCmd = options.includePwmCmd ?? true;
  const pwmCmd = includePwmCmd ? new Float32Array(n) : null;
  const includeMillerBounce = options.includeMillerBounce ?? true;

  let pSum = 0;
  let iPeakA = 0;
  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    const tau = isStatic ? ti : ti % periodSec;
    const sample = sampleSwitchingInstant(tau, periodSec, ch, cfg, res, includeMillerBounce);
    vgs[i] = sample.vgs;
    vds[i] = sample.vds;
    ids[i] = sample.ids;
    const pInst = Math.max(0, sample.vds * sample.ids);
    pLoss[i] = pInst;
    pSum += pInst;
    if (Math.abs(sample.ids) > iPeakA) iPeakA = Math.abs(sample.ids);
    if (pwmCmd) pwmCmd[i] = sample.pwmCmd;
  }

  const meta = analyzeSamplingQuality(t);
  const themeId = getSavedThemeId();
  const cVgs = getRawPaletteColor(themeId, 0);
  const cVds = getRawPaletteColor(themeId, 1);
  const cIds = getRawPaletteColor(themeId, 2);
  const cPloss = getRawPaletteColor(themeId, 3);
  const cCmd = getRawPaletteColor(themeId, 4);

  const cornerTag = options.channel.toUpperCase();
  const cornerLabel =
    options.channel === 'max' ? 'Max 最劣' : options.channel === 'typ' ? 'Typ 典型' : 'Min 最小';
  const part = mos.meta.part_number || 'MOSFET';

  const chVgs = makeScopeChannel('ch_vgs', `Vgs (${part})`, 'V', cVgs, t, vgs, fs, dt, meta);
  const chVds = makeScopeChannel('ch_vds', `Vds (${part})`, 'V', cVds, t, vds, fs, dt, meta);
  const chIds = makeScopeChannel('ch_ids', `Ids (${part})`, 'A', cIds, t, ids, fs, dt, meta);
  const chPloss = makeScopeChannel('ch_ploss', `P_loss (${part})`, 'W', cPloss, t, pLoss, fs, dt, meta, {
    isMath: true,
    badgeText: 'WCCA',
    expr: 'Vds(t) * Ids(t)',
  });

  const channels: Record<string, WaveformChannel> = {
    ch_vgs: chVgs,
    ch_vds: chVds,
    ch_ids: chIds,
    ch_ploss: chPloss,
  };
  const drawOrder = ['ch_vgs', 'ch_vds', 'ch_ids', 'ch_ploss'];

  if (pwmCmd) {
    channels['ch_pwm_cmd'] = makeScopeChannel(
      'ch_pwm_cmd',
      `PWM_Cmd (${cornerTag})`,
      'V',
      cCmd,
      t,
      pwmCmd,
      fs,
      dt,
      meta
    );
    drawOrder.push('ch_pwm_cmd');
  }

  const freqLabel = isStatic ? 'DC' : `${cfg.fswKhz}kHz`;
  const fileName = `WCCA_${part}_${cornerTag}_${freqLabel}_${ch.tj.toFixed(0)}C.wcca`;

  const tab: TabState = {
    id: `mos_wcca_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    fileName,
    channels,
    drawOrder,
    activeChannelId: 'ch_vds',
    separateView: true,
    plotMode: 'time',
    view: { startIndex: 0, endIndex: n },
    cursors: {
      enabled: false,
      mode: 'off',
      x1: null,
      x2: null,
      y1: null,
      y2: null,
      trackingChannel: 'ch_vds',
    },
    measurementGate: 'view',
    selectedMeasurements: [],
    triggerConfig: {
      enabled: false,
      channelId: 'ch_vgs',
      type: 'rising',
      level: ch.gd.vthEff,
      positionPercent: 15,
    },
    fftOptions: {
      window: 'hann',
      scale: 'db',
      range: 'view',
      removeDC: true,
      zeroPadding: 1,
    },
    motorConfig: { enabled: false, rpm: null, polePairs: null },
    annotations: [],
    annotationMode: false,
    annotationsVisible: true,
    isOverlap: false,
  };

  return {
    tab,
    summary: {
      partNumber: part,
      cornerLabel,
      sampleCount: n,
      fsHz: fs,
      durationUs: totalDurationSec * 1e6,
      fswKhz,
      vbusV: ch.vbus,
      iPeakA,
      pAvgEstW: pSum / n,
    },
  };
}
