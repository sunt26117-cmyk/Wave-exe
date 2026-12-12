/**
 * Strategy B: Transient Step-Response Superposition Solver Z_theta,ij(t) (Zero DOM / React Dependencies)
 *
 * Physics:
 *   Linear, time-invariant boundary, initial thermal equilibrium, piecewise-constant / stepped power:
 *     dT_pad,i(t) = sum_j sum_k (dP_{j,k} * Z_ij(t - t_k))   for t > t_k, 0 for t <= t_k
 *   Cooling stages are exact negative power increments (never restarted from Tamb).
 *   When 4-stage Cauer Junction-to-Pad package RC is attached on source i,
 *   the package Cauer ladder is solved simultaneously in series with T_pad,i(t) as its base boundary
 *   (power injected ONCE at Junction J_i, heat exits into pad; in linear Z_ij superposition the
 *    exact heat flux into pad equals P_i(t) at PCB timescales, or the transient Cauer boundary flux).
 */

import type {
  RcStageSpec,
  StepResponseThermalModel,
  ThermalJob,
  ThermalResult,
  ThermalSourceSummary,
  ThermalValidationIssue,
} from '../../../contracts/thermalContracts';
import { evaluatePowerAtTemp } from './powerTempModel';
import { normalizePackageRcToCauer } from './packageRc';
import { solveDenseLinearSystem } from './rcNetworkSolver';

export function validateStepResponseModel(
  model: StepResponseThermalModel,
  _job: ThermalJob
): ThermalValidationIssue[] {
  const issues: ThermalValidationIssue[] = [];
  const n = model.sourceIds.length;
  if (n === 0) {
    issues.push({ severity: 'error', field: 'model.sourceIds', message: '热源列表为空。' });
    return issues;
  }
  const seen = new Set<string>();
  for (const id of model.sourceIds) {
    if (seen.has(id)) {
      issues.push({ severity: 'error', field: 'model.sourceIds', message: `热源 ID 重复：${id}` });
    }
    seen.add(id);
  }
  if (!Array.isArray(model.timeSec) || model.timeSec.length < 2) {
    issues.push({ severity: 'error', field: 'model.timeSec', message: '阶跃响应时间轴至少需要 2 个点。' });
  } else {
    for (let k = 1; k < model.timeSec.length; k++) {
      if (!(model.timeSec[k] > model.timeSec[k - 1])) {
        issues.push({ severity: 'error', field: 'model.timeSec', message: '阶跃响应时间轴必须严格单调递增。' });
        break;
      }
    }
  }
  if (model.zCurvesKPerW.length !== n) {
    issues.push({ severity: 'error', field: 'model.zCurvesKPerW', message: 'Zθ(t) 矩阵行数与热源数不匹配。' });
  } else {
    const tLen = model.timeSec.length;
    for (let i = 0; i < n; i++) {
      if (!Array.isArray(model.zCurvesKPerW[i]) || model.zCurvesKPerW[i].length !== n) {
        issues.push({ severity: 'error', field: `model.zCurvesKPerW[${i}]`, message: `Zθ(t) 第 ${i + 1} 行列数不匹配。` });
        continue;
      }
      for (let j = 0; j < n; j++) {
        const curve = model.zCurvesKPerW[i][j];
        if (!Array.isArray(curve) || curve.length !== tLen) {
          issues.push({
            severity: 'error',
            field: `model.zCurvesKPerW[${i}][${j}]`,
            message: `Z(${i + 1},${j + 1})(t) 长度与时间轴长度 (${tLen}) 不一致。`,
          });
        }
      }
    }
  }
  return issues;
}

/** Linearly interpolates Z_ij(tau) on the model time grid (returns 0 for tau <= 0; clamps at end). */
function evalZCurve(timeGrid: number[], curve: number[], tau: number): { val: number; exceeded: boolean } {
  if (tau <= 0) return { val: 0, exceeded: false };
  const m = timeGrid.length;
  if (tau <= timeGrid[0]) {
    if (timeGrid[0] <= 0) return { val: curve[0], exceeded: false };
    return { val: (curve[0] * tau) / timeGrid[0], exceeded: false };
  }
  if (tau >= timeGrid[m - 1]) {
    return { val: curve[m - 1], exceeded: tau > timeGrid[m - 1] * 1.0001 };
  }
  // Binary search
  let lo = 0;
  let hi = m - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (timeGrid[mid] <= tau) lo = mid;
    else hi = mid;
  }
  const span = timeGrid[hi] - timeGrid[lo];
  const frac = span > 0 ? (tau - timeGrid[lo]) / span : 0;
  return { val: curve[lo] + frac * (curve[hi] - curve[lo]), exceeded: false };
}

/**
 * Advances a standalone Cauer package ladder (nodes 0..K-1, with base boundary temp = tPadNew)
 * over one Backward-Euler step dt with junction power injection pJ at node 0.
 * Returns updated internal node temps (node 0 = Tj).
 */
function stepPackageCauerLadder(
  stages: RcStageSpec[],
  prevTemps: Float64Array,
  tPadNew: number,
  pJ: number,
  dt: number
): Float64Array {
  const k = stages.length;
  if (k === 0 || dt <= 0) return new Float64Array([tPadNew]);
  // A * T_new = rhs
  const A = new Float64Array(k * k);
  const rhs = new Float64Array(k);

  for (let m = 0; m < k; m++) {
    const rM = stages[m].r;
    const cM = stages[m].c;
    const gM = 1 / rM;
    const cOverDt = cM / dt;

    A[m * k + m] += cOverDt + gM;
    rhs[m] += cOverDt * prevTemps[m];
    if (m === 0) {
      rhs[m] += pJ;
    }
    if (m < k - 1) {
      // Connects node m to node m+1 via rM
      A[m * k + (m + 1)] -= gM;
      A[(m + 1) * k + m] -= gM;
      A[(m + 1) * k + (m + 1)] += gM;
    } else {
      // Last stage connects node k-1 to Pad boundary tPadNew via r_{k-1}
      rhs[m] += gM * tPadNew;
    }
  }

  return solveDenseLinearSystem(A, rhs, k);
}

export function solveStepResponseJob(
  job: ThermalJob,
  model: StepResponseThermalModel
): ThermalResult {
  const n = model.sourceIds.length;
  const tAmbC = job.options.tAmbC;
  const warnings: string[] = [];

  // Steady mode on step-response model evaluates the final plateau Z_ij(t_end)
  if (job.options.mode === 'steady') {
    const tLast = model.timeSec.length - 1;
    const steadyMatrix = model.zCurvesKPerW.map((row) => row.map((c) => c[tLast] ?? 0));
    // Re-evaluate directly using plateau resistance matrix
    const stage = job.stages[0] ?? { id: 'steady', label: '稳态', durationSec: 0, fixedPowerW: {} };
    const pW = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const id = model.sourceIds[i];
      const binding = job.sourceBindings[id];
      if (binding?.mode === 'temp_model' && binding.powerModel) {
        const scale = stage.modelScale?.[id] ?? 1;
        pW[i] = evaluatePowerAtTemp(binding.powerModel, tAmbC).powerW * scale;
      } else {
        pW[i] = Math.max(0, stage.fixedPowerW[id] ?? 0);
      }
    }
    const dTPad = new Float64Array(n);
    const tPad = new Float64Array(n);
    const tPadSeriesC: Record<string, Float64Array> = {};
    const dTPadSeriesK: Record<string, Float64Array> = {};
    const tJSeriesC: Record<string, Float64Array> = {};
    const powerSeriesW: Record<string, Float64Array> = {};
    const summaries: ThermalSourceSummary[] = [];

    let hotspotId = model.sourceIds[0] ?? null;
    let hotspotTemp = -Infinity;
    let hotspotMetric: 'junction' | 'pad' = 'pad';

    for (let i = 0; i < n; i++) {
      const id = model.sourceIds[i];
      let sum = 0;
      for (let j = 0; j < n; j++) sum += steadyMatrix[i][j] * pW[j];
      dTPad[i] = sum;
      tPad[i] = tAmbC + sum;
      const pkg = model.referencePlane === 'pad' ? job.packageModels?.[id] : null;
      const normPkg = pkg ? normalizePackageRcToCauer(pkg) : null;
      const hasJ = model.referencePlane === 'junction' || Boolean(normPkg?.valid);
      const tJVal = normPkg?.valid ? tPad[i] + normPkg.totalRthKPerW * pW[i] : tPad[i];

      tPadSeriesC[id] = new Float64Array([tPad[i]]);
      dTPadSeriesK[id] = new Float64Array([dTPad[i]]);
      powerSeriesW[id] = new Float64Array([pW[i]]);
      if (hasJ) tJSeriesC[id] = new Float64Array([tJVal]);

      const evalTemp = hasJ ? tJVal : tPad[i];
      if (evalTemp > hotspotTemp) {
        hotspotTemp = evalTemp;
        hotspotId = id;
        hotspotMetric = hasJ ? 'junction' : 'pad';
      }
      const limitC = job.sourceBindings[id]?.tempLimitC ?? null;
      summaries.push({
        sourceId: id,
        padLabel: model.padLabels[i] || `PAD_${id}`,
        hasJunctionModel: hasJ,
        packageModelName: normPkg?.valid ? pkg?.name : undefined,
        powerSourceLabel: `稳态 ${pW[i].toFixed(2)} W`,
        tPadStartC: tPad[i],
        tPadEndC: tPad[i],
        tPadPeakC: tPad[i],
        tPadPeakTimeSec: 0,
        dTPadPeakK: dTPad[i],
        tJStartC: hasJ ? tJVal : null,
        tJEndC: hasJ ? tJVal : null,
        tJPeakC: hasJ ? tJVal : null,
        tJPeakTimeSec: hasJ ? 0 : null,
        pStartW: pW[i],
        pPeakW: pW[i],
        pEndW: pW[i],
        totalEnergyJ: 0,
        tempLimitC: limitC,
        minMarginC: limitC !== null ? limitC - evalTemp : null,
        overLimitDurationSec: 0,
      });
    }

    return {
      jobId: job.jobId,
      valid: true,
      mode: 'steady',
      modelKind: 'step_response',
      topology: model.topology,
      tAmbC,
      sourceIds: [...model.sourceIds],
      timeSec: new Float64Array([0]),
      tPadSeriesC,
      dTPadSeriesK,
      tJSeriesC,
      powerSeriesW,
      stageBoundariesSec: [{ timeSec: 0, label: '稳态末值' }],
      summaries,
      totalInputEnergyJ: 0,
      hotspotSourceId: hotspotId,
      hotspotTempC: hotspotTemp,
      hotspotMetric,
      thermalRunawayDetected: false,
      feedbackConverged: true,
      maxFeedbackIterUsed: 1,
      warnings,
      errors: [],
    };
  }

  // Expand stages across requested cycles
  const cycles = Math.max(1, Math.round(job.options.cycles || 1));
  interface ExpandedStage {
    tStart: number;
    tEnd: number;
    label: string;
    stage: ThermalJob['stages'][number];
  }
  const expanded: ExpandedStage[] = [];
  const stageBoundariesSec: Array<{ timeSec: number; label: string }> = [];
  let cursor = 0;
  for (let c = 0; c < cycles; c++) {
    for (const st of job.stages) {
      if (!(st.durationSec > 0)) continue;
      stageBoundariesSec.push({
        timeSec: cursor,
        label: cycles > 1 ? `C${c + 1} · ${st.label}` : st.label,
      });
      expanded.push({ tStart: cursor, tEnd: cursor + st.durationSec, label: st.label, stage: st });
      cursor += st.durationSec;
    }
  }
  const totalTimeSec = cursor;
  stageBoundariesSec.push({ timeSec: totalTimeSec, label: '结束' });

  // Prepare per-source package Cauer ladders
  const pkgCauer: Array<RcStageSpec[] | null> = new Array(n).fill(null);
  const pkgNames = new Array<string | undefined>(n);
  const hasJunction = new Array<boolean>(n).fill(model.referencePlane === 'junction');
  for (let i = 0; i < n; i++) {
    const id = model.sourceIds[i];
    const pkg = job.packageModels?.[id];
    if (pkg && model.referencePlane === 'pad') {
      const norm = normalizePackageRcToCauer(pkg);
      if (norm.valid) {
        pkgCauer[i] = norm.stages;
        pkgNames[i] = pkg.name;
        hasJunction[i] = true;
      } else {
        warnings.push(`${id} 封装模型无效：${norm.errors.join('；')}`);
      }
    }
  }

  const useFeedback =
    job.options.enableElectroThermalFeedback &&
    model.sourceIds.some((id) => job.sourceBindings[id]?.mode === 'temp_model' && Boolean(job.sourceBindings[id]?.powerModel));

  // Build exact time grid landing precisely on every stage boundary
  const dtTarget =
    job.options.dtMaxSec && job.options.dtMaxSec > 0
      ? job.options.dtMaxSec
      : Math.max(totalTimeSec / 300, 1e-4);

  const timeList: number[] = [0];
  const stageIdxAtStep: number[] = [0]; // stage active during (timeList[k-1], timeList[k]]
  for (let sIdx = 0; sIdx < expanded.length; sIdx++) {
    const seg = expanded[sIdx];
    const dur = seg.tEnd - seg.tStart;
    const steps = Math.max(1, Math.min(400, Math.ceil(dur / dtTarget)));
    for (let k = 1; k <= steps; k++) {
      const t = k === steps ? seg.tEnd : seg.tStart + (dur * k) / steps;
      timeList.push(t);
      stageIdxAtStep.push(sIdx);
    }
  }

  const numPts = timeList.length;
  const timeSec = Float64Array.from(timeList);
  const tPadSeriesC: Record<string, Float64Array> = {};
  const dTPadSeriesK: Record<string, Float64Array> = {};
  const tJSeriesC: Record<string, Float64Array> = {};
  const powerSeriesW: Record<string, Float64Array> = {};

  for (let i = 0; i < n; i++) {
    const id = model.sourceIds[i];
    tPadSeriesC[id] = new Float64Array(numPts);
    dTPadSeriesK[id] = new Float64Array(numPts);
    powerSeriesW[id] = new Float64Array(numPts);
    tPadSeriesC[id][0] = tAmbC;
    dTPadSeriesK[id][0] = 0;
    if (hasJunction[i]) {
      tJSeriesC[id] = new Float64Array(numPts);
      tJSeriesC[id][0] = tAmbC;
    }
  }

  const evalStagePower = (i: number, st: ThermalJob['stages'][number], tempC: number): number => {
    const id = model.sourceIds[i];
    const binding = job.sourceBindings[id];
    if (!binding || binding.mode === 'fixed' || !binding.powerModel) {
      const p = st.fixedPowerW[id];
      return typeof p === 'number' && Number.isFinite(p) ? Math.max(0, p) : 0;
    }
    const scaleRaw = st.modelScale?.[id];
    const scale = typeof scaleRaw === 'number' && Number.isFinite(scaleRaw) ? Math.max(0, scaleRaw) : 1;
    if (scale === 0) return 0;
    return evaluatePowerAtTemp(binding.powerModel, tempC).powerW * scale;
  };

  // Track exact step power increments: events[e] = { tStart, dP[0..n-1] }
  interface PowerStepEvent {
    tStart: number;
    dP: Float64Array;
  }
  const events: PowerStepEvent[] = [];
  const prevAppliedP = new Float64Array(n);
  const pkgStates: Array<Float64Array | null> = pkgCauer.map((st) =>
    st ? new Float64Array(st.length).fill(tAmbC) : null
  );

  // Initial power at t=0+ (for plotting at k=0)
  if (expanded.length > 0) {
    for (let i = 0; i < n; i++) {
      powerSeriesW[model.sourceIds[i]][0] = evalStagePower(i, expanded[0].stage, tAmbC);
    }
  }

  let exceededTimeGrid = false;
  let runaway = false;
  let allConverged = true;
  let maxIterUsed = 1;
  const maxFeedbackIter = useFeedback ? Math.max(1, job.options.maxFeedbackIter ?? 20) : 1;
  const feedbackTolC = Math.max(1e-5, job.options.feedbackTolC ?? 1e-3);
  const runawayCutoffC = job.options.runawayCutoffC ?? 350;

  // Step through timeList[1..numPts-1]
  for (let k = 1; k < numPts; k++) {
    const tPrev = timeSec[k - 1];
    const tNow = timeSec[k];
    const dt = tNow - tPrev;
    const st = expanded[stageIdxAtStep[k]].stage;

    // Base dT contribution from ALL strictly earlier events (before tPrev)
    const baseDtPad = new Float64Array(n);
    for (let e = 0; e < events.length; e++) {
      const tau = tNow - events[e].tStart;
      if (tau <= 0) continue;
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let j = 0; j < n; j++) {
          const dpj = events[e].dP[j];
          if (dpj === 0) continue;
          const zEv = evalZCurve(model.timeSec, model.zCurvesKPerW[i][j], tau);
          if (zEv.exceeded) exceededTimeGrid = true;
          sum += dpj * zEv.val;
        }
        baseDtPad[i] += sum;
      }
    }

    // Current step Z_ij(dt) matrix for increment applied at tPrev
    const zDt = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const zEv = evalZCurve(model.timeSec, model.zCurvesKPerW[i][j], dt);
        if (zEv.exceeded) exceededTimeGrid = true;
        zDt[i * n + j] = zEv.val;
      }
    }

    // Initial power guess for interval (tPrev, tNow]
    const pCurr = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const id = model.sourceIds[i];
      const binding = job.sourceBindings[id];
      const guessTemp =
        binding?.powerModel?.tempDomain === 'pad' || !hasJunction[i]
          ? tPadSeriesC[id][k - 1]
          : tJSeriesC[id][k - 1];
      pCurr[i] = evalStagePower(i, st, guessTemp);
    }

    const tPadTrial = new Float64Array(n);
    const dTPadTrial = new Float64Array(n);
    const tJTrial = new Float64Array(n);
    let nextPkgStates: Array<Float64Array | null> = pkgStates;

    for (let iter = 1; iter <= maxFeedbackIter; iter++) {
      if (iter > maxIterUsed) maxIterUsed = iter;
      const trialPkgStates: Array<Float64Array | null> = new Array(n).fill(null);

      for (let i = 0; i < n; i++) {
        let inc = 0;
        for (let j = 0; j < n; j++) {
          inc += (pCurr[j] - prevAppliedP[j]) * zDt[i * n + j];
        }
        dTPadTrial[i] = baseDtPad[i] + inc;
        tPadTrial[i] = tAmbC + dTPadTrial[i];
        if (pkgCauer[i] && pkgStates[i]) {
          // Solve from committed pkgStates[i] (never double-advance!)
          const nextNodes = stepPackageCauerLadder(pkgCauer[i]!, pkgStates[i]!, tPadTrial[i], pCurr[i], dt);
          trialPkgStates[i] = nextNodes;
          tJTrial[i] = nextNodes[0];
        } else {
          tJTrial[i] = tPadTrial[i];
        }
        if (tPadTrial[i] > runawayCutoffC || tJTrial[i] > runawayCutoffC) {
          runaway = true;
        }
      }
      nextPkgStates = trialPkgStates;

      if (!useFeedback || runaway) break;

      let maxDeltaP = 0;
      let maxDeltaT = 0;
      for (let i = 0; i < n; i++) {
        const id = model.sourceIds[i];
        const binding = job.sourceBindings[id];
        const fbTemp = binding?.powerModel?.tempDomain === 'pad' || !hasJunction[i] ? tPadTrial[i] : tJTrial[i];
        const targetP = evalStagePower(i, st, fbTemp);
        const relax = iter > 6 ? 0.5 : 1.0;
        const newP = pCurr[i] + relax * (targetP - pCurr[i]);
        maxDeltaP = Math.max(maxDeltaP, Math.abs(newP - pCurr[i]));
        pCurr[i] = newP;
      }

      // Estimate T change
      for (let i = 0; i < n; i++) {
        let inc = 0;
        for (let j = 0; j < n; j++) inc += (pCurr[j] - prevAppliedP[j]) * zDt[i * n + j];
        const nextPad = tAmbC + baseDtPad[i] + inc;
        maxDeltaT = Math.max(maxDeltaT, Math.abs(nextPad - tPadTrial[i]));
      }

      if (maxDeltaP <= 1e-4 && maxDeltaT <= feedbackTolC) {
        break;
      }
      if (iter === maxFeedbackIter) {
        allConverged = false;
      }
    }

    // Commit converged step increment (only emit event when power actually changes!)
    let anyChange = false;
    const dP = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const diff = pCurr[i] - prevAppliedP[i];
      dP[i] = diff;
      if (Math.abs(diff) > 1e-12) anyChange = true;
      prevAppliedP[i] = pCurr[i];
    }
    if (anyChange) {
      events.push({ tStart: tPrev, dP });
    }
    for (let i = 0; i < n; i++) {
      if (nextPkgStates[i]) pkgStates[i] = nextPkgStates[i];
      const id = model.sourceIds[i];
      tPadSeriesC[id][k] = tPadTrial[i];
      dTPadSeriesK[id][k] = dTPadTrial[i];
      powerSeriesW[id][k] = pCurr[i];
      if (hasJunction[i]) {
        tJSeriesC[id][k] = tJTrial[i];
      }
    }
    if (runaway) {
      warnings.push(`在 t=${tNow.toFixed(3)} s 检测到热失控（超过 ${runawayCutoffC}°C 上限）。`);
      break;
    }
  }

  if (exceededTimeGrid) {
    warnings.push(
      `任务总时长 (${totalTimeSec.toFixed(2)} s) 超出所导入 Zθ(t) 实测时间范围 (${model.timeSec[model.timeSec.length - 1].toFixed(2)} s)，超出部分按末值平顶外推。`
    );
  }
  if (!allConverged) {
    warnings.push('部分时间步电热迭代未完全达到收敛容差，请检查功耗温漂斜率或缩小时间步长。');
  }

  return buildTransientSummariesAndResult({
    job,
    modelKind: 'step_response',
    topology: model.topology,
    sourceIds: model.sourceIds,
    padLabels: model.padLabels,
    hasJunction,
    pkgNames,
    timeSec,
    tPadSeriesC,
    dTPadSeriesK,
    tJSeriesC,
    powerSeriesW,
    stageBoundariesSec,
    runaway,
    feedbackConverged: allConverged && !runaway,
    maxFeedbackIterUsed: maxIterUsed,
    warnings,
    errors: runaway ? [`瞬态阶跃求解超过热失控上限 (${runawayCutoffC}°C)。`] : [],
  });
}

/** Shared transient post-processor for both Step-Response and RC-Network solvers. */
export function buildTransientSummariesAndResult(params: {
  job: ThermalJob;
  modelKind: ThermalResult['modelKind'];
  topology: ThermalResult['topology'];
  sourceIds: ThermalResult['sourceIds'];
  padLabels: string[];
  hasJunction: boolean[];
  pkgNames: Array<string | undefined>;
  timeSec: Float64Array;
  tPadSeriesC: Record<string, Float64Array>;
  dTPadSeriesK: Record<string, Float64Array>;
  tJSeriesC: Record<string, Float64Array>;
  powerSeriesW: Record<string, Float64Array>;
  stageBoundariesSec: Array<{ timeSec: number; label: string }>;
  runaway: boolean;
  feedbackConverged: boolean;
  maxFeedbackIterUsed: number;
  warnings: string[];
  errors: string[];
}): ThermalResult {
  const { job, sourceIds, padLabels, hasJunction, pkgNames, timeSec, tPadSeriesC, dTPadSeriesK, tJSeriesC, powerSeriesW } = params;
  const n = sourceIds.length;
  const numPts = timeSec.length;
  const summaries: ThermalSourceSummary[] = [];
  let totalInputEnergyJ = 0;
  let hotspotSourceId = sourceIds[0] ?? null;
  let hotspotTempC = -Infinity;
  let hotspotMetric: 'junction' | 'pad' = 'pad';

  for (let i = 0; i < n; i++) {
    const id = sourceIds[i];
    const binding = job.sourceBindings[id];
    const padArr = tPadSeriesC[id];
    const dTArr = dTPadSeriesK[id];
    const pArr = powerSeriesW[id];
    const jArr = hasJunction[i] ? tJSeriesC[id] : null;
    const limitC = binding?.tempLimitC ?? null;

    let tPadPeak = padArr[0];
    let tPadPeakTime = timeSec[0];
    let dTPadPeak = dTArr[0];
    let tJPeak = jArr ? jArr[0] : null;
    let tJPeakTime = jArr ? timeSec[0] : null;
    let pPeak = pArr[0];
    let energyJ = 0;
    let overLimitSec = 0;

    for (let k = 0; k < numPts; k++) {
      if (padArr[k] > tPadPeak) {
        tPadPeak = padArr[k];
        tPadPeakTime = timeSec[k];
      }
      if (dTArr[k] > dTPadPeak) dTPadPeak = dTArr[k];
      if (jArr && tJPeak !== null && jArr[k] > tJPeak) {
        tJPeak = jArr[k];
        tJPeakTime = timeSec[k];
      }
      if (pArr[k] > pPeak) pPeak = pArr[k];
      if (k > 0) {
        const dt = timeSec[k] - timeSec[k - 1];
        // Piecewise constant over (t_{k-1}, t_k] uses powerSeriesW[k]
        energyJ += pArr[k] * dt;
        if (limitC !== null) {
          const tVal = jArr ? jArr[k] : padArr[k];
          if (tVal > limitC) overLimitSec += dt;
        }
      }
    }

    totalInputEnergyJ += energyJ;
    const peakMetricTemp = jArr && tJPeak !== null ? tJPeak : tPadPeak;
    if (peakMetricTemp > hotspotTempC) {
      hotspotTempC = peakMetricTemp;
      hotspotSourceId = id;
      hotspotMetric = jArr ? 'junction' : 'pad';
    }

    summaries.push({
      sourceId: id,
      padLabel: padLabels[i] || `PAD_${id}`,
      hasJunctionModel: hasJunction[i],
      packageModelName: pkgNames[i],
      powerSourceLabel:
        binding?.mode === 'temp_model' && binding.powerModel
          ? binding.powerModel.name
          : `分段固定功率`,
      tPadStartC: padArr[0],
      tPadEndC: padArr[numPts - 1],
      tPadPeakC: tPadPeak,
      tPadPeakTimeSec: tPadPeakTime,
      dTPadPeakK: dTPadPeak,
      tJStartC: jArr ? jArr[0] : null,
      tJEndC: jArr ? jArr[numPts - 1] : null,
      tJPeakC: tJPeak,
      tJPeakTimeSec: tJPeakTime,
      pStartW: pArr[0],
      pPeakW: pPeak,
      pEndW: pArr[numPts - 1],
      totalEnergyJ: energyJ,
      tempLimitC: limitC,
      minMarginC: limitC !== null ? limitC - peakMetricTemp : null,
      overLimitDurationSec: overLimitSec,
    });
  }

  return {
    jobId: job.jobId,
    valid: !params.runaway && params.errors.length === 0,
    mode: 'transient',
    modelKind: params.modelKind,
    topology: params.topology,
    tAmbC: job.options.tAmbC,
    sourceIds: [...sourceIds],
    timeSec,
    tPadSeriesC,
    dTPadSeriesK,
    tJSeriesC,
    powerSeriesW,
    stageBoundariesSec: params.stageBoundariesSec,
    summaries,
    totalInputEnergyJ,
    hotspotSourceId,
    hotspotTempC: Number.isFinite(hotspotTempC) ? hotspotTempC : job.options.tAmbC,
    hotspotMetric,
    thermalRunawayDetected: params.runaway,
    feedbackConverged: params.feedbackConverged,
    maxFeedbackIterUsed: params.maxFeedbackIterUsed,
    warnings: params.warnings,
    errors: params.errors,
  };
}
