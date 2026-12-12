import type { MosfetDevice, RdsOnPoint, RdsTempPoint, TripletValue } from './types';

export interface ParseResult {
  devices: MosfetDevice[];
  error: string | null;
  warnings: string[];
}

type UnknownRecord = Record<string, unknown>;

function isRecord(v: unknown): v is UnknownRecord {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toNumOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed || /^(null|na|n\/a|-|—|none)$/i.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 大小写不敏感地按别名顺序查找对象键
 */
function pickKey(obj: UnknownRecord | undefined, aliases: string[]): unknown {
  if (!obj) return undefined;
  for (const key of aliases) {
    if (key in obj && obj[key] !== undefined) return obj[key];
  }
  const lowerMap = new Map<string, string>();
  for (const k of Object.keys(obj)) {
    lowerMap.set(k.toLowerCase(), k);
  }
  for (const key of aliases) {
    const found = lowerMap.get(key.toLowerCase());
    if (found && obj[found] !== undefined) return obj[found];
  }
  return undefined;
}

function normalizeTriplet(raw: unknown): TripletValue {
  if (isRecord(raw)) {
    return {
      min: toNumOrNull(pickKey(raw, ['min', 'Min', 'MIN'])),
      typ: toNumOrNull(pickKey(raw, ['typ', 'Typ', 'TYP', 'typical', 'val', 'value'])),
      max: toNumOrNull(pickKey(raw, ['max', 'Max', 'MAX'])),
    };
  }
  const scalar = toNumOrNull(raw);
  if (scalar !== null) {
    return { min: null, typ: scalar, max: null };
  }
  return { min: null, typ: null, max: null };
}

function hasAnyTripletValue(t: TripletValue | undefined): boolean {
  if (!t) return false;
  return (
    (typeof t.min === 'number' && Number.isFinite(t.min)) ||
    (typeof t.typ === 'number' && Number.isFinite(t.typ)) ||
    (typeof t.max === 'number' && Number.isFinite(t.max))
  );
}

function normalizeRdsTable(raw: unknown): RdsOnPoint[] {
  if (!Array.isArray(raw)) return [];
  const rows: RdsOnPoint[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const vgs = toNumOrNull(pickKey(entry, ['vgs_V', 'vgs', 'Vgs']));
    if (vgs === null) continue;
    rows.push({
      vgs_V: vgs,
      id_test_A: toNumOrNull(pickKey(entry, ['id_test_A', 'id_A', 'id_test', 'id'])),
      tj_test_C: toNumOrNull(pickKey(entry, ['tj_test_C', 'tj_C', 'tj_test', 'tj'])) ?? 25,
      min_mOhm: toNumOrNull(pickKey(entry, ['min_mOhm', 'min'])),
      typ_mOhm: toNumOrNull(pickKey(entry, ['typ_mOhm', 'typ'])),
      max_mOhm: toNumOrNull(pickKey(entry, ['max_mOhm', 'max'])),
    });
  }
  return rows;
}

function normalizeTempCurve(raw: unknown): RdsTempPoint[] {
  if (!Array.isArray(raw)) return [];
  const pts: RdsTempPoint[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const tj = toNumOrNull(pickKey(entry, ['tj_C', 'tj', 'temp_C']));
    const k = toNumOrNull(pickKey(entry, ['k_norm', 'k', 'factor']));
    if (tj !== null && k !== null && k > 0) {
      pts.push({ tj_C: tj, k_norm: k });
    }
  }
  return pts;
}

/**
 * 统计单个器件当前实际缺失的电性/测试条件字段路径，便于导入提示与器件库审计
 */
export function collectMissingDeviceFields(mos: MosfetDevice): string[] {
  const missing: string[] = [];
  const s = mos.static_params;
  const d = mos.dynamic_params;
  const b = mos.body_diode;

  if (!Array.isArray(s?.rds_on_table) || s.rds_on_table.length === 0) {
    missing.push('static_params.rds_on_table');
  }
  if (!Array.isArray(s?.rds_temp_curve) || s.rds_temp_curve.length < 2) {
    missing.push('static_params.rds_temp_curve');
  }
  if (!hasAnyTripletValue(s?.vgs_th_V)) missing.push('static_params.vgs_th_V');
  if (toNumOrNull(s?.vgs_th_temp_coeff_mV_C) === null) missing.push('static_params.vgs_th_temp_coeff_mV_C');
  if (!hasAnyTripletValue(s?.vgs_plateau_V)) missing.push('static_params.vgs_plateau_V');
  if (!hasAnyTripletValue(s?.rg_int_Ohm)) missing.push('static_params.rg_int_Ohm');

  if (toNumOrNull(d?.test_cond?.vds_V) === null) missing.push('dynamic_params.test_cond.vds_V');
  if (toNumOrNull(d?.test_cond?.id_A) === null) missing.push('dynamic_params.test_cond.id_A');
  if (toNumOrNull(d?.test_cond?.vgs_V) === null) missing.push('dynamic_params.test_cond.vgs_V');
  if (!hasAnyTripletValue(d?.qg_total_nC)) missing.push('dynamic_params.qg_total_nC');
  if (!hasAnyTripletValue(d?.qgs_nC)) missing.push('dynamic_params.qgs_nC');
  if (!hasAnyTripletValue(d?.qgs2_nC)) missing.push('dynamic_params.qgs2_nC');
  if (!hasAnyTripletValue(d?.qgd_nC)) missing.push('dynamic_params.qgd_nC');
  if (!hasAnyTripletValue(d?.qoss_nC)) missing.push('dynamic_params.qoss_nC');
  if (!hasAnyTripletValue(d?.ciss_pF)) missing.push('dynamic_params.ciss_pF');
  if (!hasAnyTripletValue(d?.coss_pF)) missing.push('dynamic_params.coss_pF');
  if (!hasAnyTripletValue(d?.crss_pF)) missing.push('dynamic_params.crss_pF');
  if (!hasAnyTripletValue(d?.td_on_ns)) missing.push('dynamic_params.td_on_ns');
  if (!hasAnyTripletValue(d?.td_off_ns)) missing.push('dynamic_params.td_off_ns');

  if (toNumOrNull(b?.test_cond?.if_A) === null) missing.push('body_diode.test_cond.if_A');
  if (!hasAnyTripletValue(b?.vsd_V)) missing.push('body_diode.vsd_V');
  if (toNumOrNull(b?.vsd_temp_coeff_mV_C) === null) missing.push('body_diode.vsd_temp_coeff_mV_C');
  if (!hasAnyTripletValue(b?.trr_ns)) missing.push('body_diode.trr_ns');
  if (!hasAnyTripletValue(b?.qrr_nC)) missing.push('body_diode.qrr_nC');

  return missing;
}

export function normalizeMosfetDevice(raw: UnknownRecord): MosfetDevice {
  const rawMeta = isRecord(raw.meta) ? raw.meta : {};
  const rawStatic = isRecord(raw.static_params) ? raw.static_params : {};
  const rawDyn = isRecord(raw.dynamic_params) ? raw.dynamic_params : {};
  const rawDynCond = isRecord(rawDyn.test_cond) ? rawDyn.test_cond : undefined;
  const rawDiode = isRecord(raw.body_diode) ? raw.body_diode : {};
  const rawDiodeCond = isRecord(rawDiode.test_cond) ? rawDiode.test_cond : undefined;
  const rawAudit = isRecord(raw.extraction_audit) ? raw.extraction_audit : {};

  const vdsMax = toNumOrNull(pickKey(rawMeta, ['vds_max_V', 'vds_max', 'bvdss_V', 'vds'])) ?? 40;
  const idMax = toNumOrNull(pickKey(rawMeta, ['id_max_25C_A', 'id_max_A', 'id_25C_A', 'id_max']));
  const rawAec = pickKey(rawMeta, ['aec_q101', 'aecQ101']);
  const aecQ101 =
    typeof rawAec === 'boolean'
      ? rawAec
      : typeof rawAec === 'string'
        ? /^(true|yes|1)$/i.test(rawAec.trim())
        : undefined;

  const missingFromJson = Array.isArray(rawAudit.missing_fields)
    ? rawAudit.missing_fields.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  return {
    schema_version: typeof raw.schema_version === 'string' ? raw.schema_version : '2.0.0',
    meta: {
      part_number: String(pickKey(rawMeta, ['part_number', 'partNumber', 'part', 'name']) ?? '').trim(),
      manufacturer:
        typeof rawMeta.manufacturer === 'string' ? rawMeta.manufacturer.trim() : undefined,
      package: typeof rawMeta.package === 'string' ? rawMeta.package.trim() : undefined,
      channel_type:
        typeof rawMeta.channel_type === 'string' ? rawMeta.channel_type.trim() : 'N-Channel',
      vds_max_V: vdsMax > 0 ? vdsMax : 40,
      id_max_25C_A: idMax !== null ? idMax : undefined,
      aec_q101: aecQ101,
    },
    static_params: {
      rds_on_table: normalizeRdsTable(pickKey(rawStatic, ['rds_on_table', 'rds_table'])),
      rds_temp_curve: normalizeTempCurve(pickKey(rawStatic, ['rds_temp_curve', 'temp_curve'])),
      vgs_th_V: normalizeTriplet(pickKey(rawStatic, ['vgs_th_V', 'vgs_th', 'vth_V', 'vth'])),
      vgs_th_temp_coeff_mV_C: toNumOrNull(
        pickKey(rawStatic, ['vgs_th_temp_coeff_mV_C', 'vth_tc_mV_C', 'vgs_th_tc']),
      ),
      vgs_plateau_V: normalizeTriplet(
        pickKey(rawStatic, ['vgs_plateau_V', 'vgs_pl_V', 'vpl_V', 'vgs_plateau']),
      ),
      rg_int_Ohm: normalizeTriplet(pickKey(rawStatic, ['rg_int_Ohm', 'rg_Ohm', 'rg_int', 'rg'])),
    },
    dynamic_params: {
      test_cond: {
        vds_V: toNumOrNull(pickKey(rawDynCond, ['vds_V', 'vds', 'Vds'])),
        id_A: toNumOrNull(pickKey(rawDynCond, ['id_A', 'id', 'Id'])),
        vgs_V: toNumOrNull(pickKey(rawDynCond, ['vgs_V', 'vgs', 'Vgs'])),
      },
      qg_total_nC: normalizeTriplet(pickKey(rawDyn, ['qg_total_nC', 'qg_nC', 'qg_total', 'qg'])),
      qgs_nC: normalizeTriplet(pickKey(rawDyn, ['qgs_nC', 'qgs'])),
      qgs2_nC: normalizeTriplet(pickKey(rawDyn, ['qgs2_nC', 'qgs2'])),
      qgd_nC: normalizeTriplet(pickKey(rawDyn, ['qgd_nC', 'qgd'])),
      qoss_nC: normalizeTriplet(pickKey(rawDyn, ['qoss_nC', 'qoss'])),
      ciss_pF: normalizeTriplet(pickKey(rawDyn, ['ciss_pF', 'ciss'])),
      coss_pF: normalizeTriplet(pickKey(rawDyn, ['coss_pF', 'coss'])),
      crss_pF: normalizeTriplet(pickKey(rawDyn, ['crss_pF', 'crss'])),
      td_on_ns: normalizeTriplet(pickKey(rawDyn, ['td_on_ns', 'td_on', 'tdon_ns'])),
      td_off_ns: normalizeTriplet(pickKey(rawDyn, ['td_off_ns', 'td_off', 'tdoff_ns'])),
    },
    body_diode: {
      test_cond: {
        if_A: toNumOrNull(pickKey(rawDiodeCond, ['if_A', 'if', 'If', 'is_A'])),
        didt_A_us: toNumOrNull(pickKey(rawDiodeCond, ['didt_A_us', 'didt', 'di_dt'])),
        vr_V: toNumOrNull(pickKey(rawDiodeCond, ['vr_V', 'vr', 'Vr', 'vrr_V'])),
      },
      vsd_V: normalizeTriplet(pickKey(rawDiode, ['vsd_V', 'vsd', 'vf_V'])),
      vsd_temp_coeff_mV_C: toNumOrNull(
        pickKey(rawDiode, ['vsd_temp_coeff_mV_C', 'vsd_tc_mV_C', 'vsd_tc']),
      ),
      trr_ns: normalizeTriplet(pickKey(rawDiode, ['trr_ns', 'trr'])),
      qrr_nC: normalizeTriplet(pickKey(rawDiode, ['qrr_nC', 'qrr'])),
    },
    extraction_audit: {
      source_pdf_name:
        typeof rawAudit.source_pdf_name === 'string' ? rawAudit.source_pdf_name.trim() : undefined,
      missing_fields: missingFromJson,
      notes: typeof rawAudit.notes === 'string' ? rawAudit.notes : undefined,
    },
  };
}

export function parseImportedMosJson(rawInput: string): ParseResult {
  let rawText = rawInput.trim();
  if (!rawText) {
    return { devices: [], error: '请先粘贴或选择 MOSFET JSON 内容。', warnings: [] };
  }
  // 自动剥离 AI 输出中可能附带的 ```json ... ``` 围栏
  rawText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

  try {
    const parsed = JSON.parse(rawText);
    const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length === 0) {
      return { devices: [], error: 'JSON 数组为空，未包含器件数据。', warnings: [] };
    }

    const validated: MosfetDevice[] = [];
    const warnings: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!isRecord(item) || !isRecord(item.meta) || !isRecord(item.static_params) || !isRecord(item.dynamic_params)) {
        return {
          devices: [],
          error: `第 ${i + 1} 条记录缺少必须字段（meta.part_number / static_params / dynamic_params）。`,
          warnings: [],
        };
      }
      const partName = String(
        pickKey(item.meta, ['part_number', 'partNumber', 'part', 'name']) ?? '',
      ).trim();
      if (!partName) {
        return {
          devices: [],
          error: `第 ${i + 1} 条记录缺少必须字段（meta.part_number / static_params / dynamic_params）。`,
          warnings: [],
        };
      }

      const normalized = normalizeMosfetDevice(item);
      validated.push(normalized);

      const missing = collectMissingDeviceFields(normalized);
      if (missing.length > 0) {
        const preview = missing.slice(0, 6).join(', ');
        const suffix = missing.length > 6 ? ` 等共 ${missing.length} 项` : `（共 ${missing.length} 项）`;
        warnings.push(`${normalized.meta.part_number} 缺失参数：${preview}${suffix}`);
      }
    }

    return { devices: validated, error: null, warnings };
  } catch (err) {
    return {
      devices: [],
      error: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      warnings: [],
    };
  }
}
