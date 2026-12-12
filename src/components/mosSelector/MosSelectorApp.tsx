import React, { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import type { TabState } from '../../types/models';
import type {
  AutomotivePreset,
  MosfetDevice,
  MosfetWccaProject,
  OperatingConfig,
  SavedConfigPreset,
  SavedLocalProjectEntry,
  SweepSeries,
} from '../../modules/mosSelector/types';
import {
  AUTOMOTIVE_PRESETS,
  DEFAULT_CONFIG,
  DEFAULT_DEVICES,
  normalizeOperatingConfig,
} from '../../modules/mosSelector/presets';
import {
  runDualTempSweepForDevices,
  runSweepForDevices,
} from '../../modules/mosSelector/wccaEngine';
import {
  exportMultiMosSweepToXlsx,
  exportWccaReportToXlsx,
} from '../../modules/mosSelector/xlsxExporter';
import {
  buildProjectPayload,
  downloadProjectFile,
  loadLocalProjects,
  loadSavedConfigs,
  saveLocalProjects,
  saveSavedConfigs,
  upsertLocalProject,
  upsertSavedConfig,
} from '../../modules/mosSelector/projectFile';
import { convertWavePacketToScopeTab } from '../../modules/mosSelector/scopePushBridge';
import type { WavePacket } from '../../modules/mosSelector/wavePush';
import { ConfigSidebar } from './ConfigSidebar';
import { ProjectToolbar } from './ProjectToolbar';
import { CompareTab } from './CompareTab';
import { WccaDetailTab } from './WccaDetailTab';
import { SweepTab } from './SweepTab';
import { LibraryTab } from './LibraryTab';

const DEVICES_STORAGE_KEY = 'mosfet_wcca_devices_v2';
const CONFIG_STORAGE_KEY = 'mosfet_wcca_config_v4';
const LEGACY_CONFIG_STORAGE_KEY = 'mosfet_wcca_config_v3';
const PROJECT_META_STORAGE_KEY = 'mosfet_wcca_active_project_meta_v1';

type ActiveTab = 'compare' | 'wcca' | 'sweep' | 'library';

interface SweepRange {
  start: number;
  end: number;
  step: number;
}

export interface MosSelectorAppProps {
  onSendTabToScope: (tab: TabState) => void;
  onNotify: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

function sanitizeSweepRange(range: SweepRange): SweepRange {
  const start = Number.isFinite(range.start) ? Math.max(0, range.start) : 5;
  const step = Number.isFinite(range.step) ? Math.max(0.5, range.step) : 5;
  const rawEnd = Number.isFinite(range.end) ? range.end : start + step;
  const end = Math.max(start + step, rawEnd);
  return { start, end, step };
}

function loadInitialDevices(): MosfetDevice[] {
  try {
    const raw = localStorage.getItem(DEVICES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch {
    // ignore storage errors
  }
  return structuredClone(DEFAULT_DEVICES);
}

function loadInitialConfig(): OperatingConfig {
  try {
    const raw =
      localStorage.getItem(CONFIG_STORAGE_KEY) ||
      localStorage.getItem(LEGACY_CONFIG_STORAGE_KEY);
    if (raw) {
      return normalizeOperatingConfig(JSON.parse(raw));
    }
  } catch {
    // ignore storage errors
  }
  return structuredClone(DEFAULT_CONFIG);
}

function loadInitialProjectMeta(): { name: string; updatedAt: string | null } {
  try {
    const raw = localStorage.getItem(PROJECT_META_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.name === 'string') {
        return {
          name: parsed.name || '12V_BLDC_选型工程',
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
        };
      }
    }
  } catch {
    // ignore
  }
  return { name: '12V_BLDC_选型工程', updatedAt: null };
}

function findMatchingPresetId(cfg: OperatingConfig): string | null {
  if (cfg.singleSwitchLoadType === 'RL' && ['SINGLE_SWITCH', 'HALF_BRIDGE_SYNC'].includes(cfg.topology)) {
    return null;
  }
  for (const preset of AUTOMOTIVE_PRESETS) {
    const c = preset.config;
    if (
      c.topology === cfg.topology &&
      c.driveMode === cfg.driveMode &&
      c.iload?.typ === cfg.iload.typ &&
      c.fswKhz === cfg.fswKhz &&
      c.vgs?.typ === cfg.vgs.typ
    ) {
      return preset.id;
    }
  }
  return null;
}

export const MosSelectorApp: React.FC<MosSelectorAppProps> = ({
  onSendTabToScope,
  onNotify,
}) => {
  const [devices, setDevices] = useState<MosfetDevice[]>(loadInitialDevices);
  const [cfg, setCfg] = useState<OperatingConfig>(loadInitialConfig);
  const [committedCfg, setCommittedCfg] = useState<OperatingConfig>(() =>
    structuredClone(loadInitialConfig()),
  );
  const [activePresetId, setActivePresetId] = useState<string | null>(() =>
    findMatchingPresetId(loadInitialConfig()),
  );
  const [activeTab, setActiveTab] = useState<ActiveTab>('compare');
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [compareIndices, setCompareIndices] = useState<number[]>(() =>
    loadInitialDevices().map((_, i) => i),
  );
  const [committedCompareIndices, setCommittedCompareIndices] = useState<number[]>(() =>
    loadInitialDevices().map((_, i) => i),
  );
  const [sweepRange, setSweepRange] = useState<SweepRange>({ start: 5, end: 80, step: 5 });
  const [committedSweepRange, setCommittedSweepRange] = useState<SweepRange>({
    start: 5,
    end: 80,
    step: 5,
  });
  const initialMeta = loadInitialProjectMeta();
  const [projectName, setProjectName] = useState<string>(initialMeta.name);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(initialMeta.updatedAt);
  const [savedProjects, setSavedProjects] = useState<SavedLocalProjectEntry[]>(loadLocalProjects);
  const [savedConfigs, setSavedConfigs] = useState<SavedConfigPreset[]>(loadSavedConfigs);
  const [activeSavedConfigId, setActiveSavedConfigId] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(DEVICES_STORAGE_KEY, JSON.stringify(devices));
    } catch {
      // ignore quota errors
    }
  }, [devices]);

  useEffect(() => {
    try {
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg));
    } catch {
      // ignore quota errors
    }
  }, [cfg]);

  useEffect(() => {
    try {
      localStorage.setItem(
        PROJECT_META_STORAGE_KEY,
        JSON.stringify({ name: projectName, updatedAt: lastSavedAt }),
      );
    } catch {
      // ignore
    }
  }, [projectName, lastSavedAt]);

  useEffect(() => {
    saveLocalProjects(savedProjects);
  }, [savedProjects]);

  useEffect(() => {
    saveSavedConfigs(savedConfigs);
  }, [savedConfigs]);

  const safeActiveIdx = Math.min(activeIdx, Math.max(0, devices.length - 1));

  const isDirty = useMemo(() => {
    if (JSON.stringify(cfg) !== JSON.stringify(committedCfg)) return true;
    if (
      sweepRange.start !== committedSweepRange.start ||
      sweepRange.end !== committedSweepRange.end ||
      sweepRange.step !== committedSweepRange.step
    ) {
      return true;
    }
    if (compareIndices.length !== committedCompareIndices.length) return true;
    for (let i = 0; i < compareIndices.length; i++) {
      if (compareIndices[i] !== committedCompareIndices[i]) return true;
    }
    return false;
  }, [cfg, committedCfg, sweepRange, committedSweepRange, compareIndices, committedCompareIndices]);

  const dualSweep = useMemo(() => {
    const valid = committedCompareIndices.filter((i) => i >= 0 && i < devices.length);
    const targetIndices = valid.length > 0 ? valid : [safeActiveIdx];
    return runDualTempSweepForDevices(
      devices,
      targetIndices,
      committedCfg,
      committedSweepRange.start,
      committedSweepRange.end,
      committedSweepRange.step,
    );
  }, [devices, committedCompareIndices, safeActiveIdx, committedCfg, committedSweepRange]);

  const handleRunCompute = () => {
    const sanitizedRange = sanitizeSweepRange(sweepRange);
    const validCompare = compareIndices.filter((i) => i >= 0 && i < devices.length);
    const nextCompare = validCompare.length > 0 ? validCompare : [safeActiveIdx];
    const nextCfg = structuredClone(cfg);
    setSweepRange(sanitizedRange);
    setCommittedSweepRange(sanitizedRange);
    setCommittedCfg(nextCfg);
    setCompareIndices(nextCompare);
    setCommittedCompareIndices([...nextCompare]);
    onNotify(
      `已完成 MOSFET WCCA 与 25°C/125°C 多管 P-I 计算（${nextCompare.length} 颗器件，${sanitizedRange.start}A ~ ${sanitizedRange.end}A）`,
      'info',
    );
  };

  const handleConfigChange = (patch: Partial<OperatingConfig>) => {
    setCfg((prev) => ({ ...prev, ...patch }));
    setActivePresetId(null);
    setActiveSavedConfigId(null);
  };

  const handleApplyPreset = (preset: AutomotivePreset) => {
    const nextCfg = { ...cfg, ...structuredClone(preset.config) };
    const nextSweep = sanitizeSweepRange(preset.sweep);
    setCfg(nextCfg);
    setCommittedCfg(structuredClone(nextCfg));
    setSweepRange(nextSweep);
    setCommittedSweepRange(nextSweep);
    setActivePresetId(preset.id);
    setActiveSavedConfigId(null);
  };

  const handleSaveSidebarConfig = (name: string) => {
    const { nextList, saved, overwritten } = upsertSavedConfig(savedConfigs, name, cfg);
    setSavedConfigs(nextList);
    setActiveSavedConfigId(saved.id);
    onNotify(
      overwritten
        ? `已更新已保存工况「${saved.name}」`
        : `已保存工况「${saved.name}」`,
      'info',
    );
  };

  const handleSelectSavedConfig = (id: string) => {
    const found = savedConfigs.find((c) => c.id === id);
    if (!found) return;
    const restored = normalizeOperatingConfig(found.config);
    setCfg(restored);
    setCommittedCfg(structuredClone(restored));
    setActiveSavedConfigId(found.id);
    setActivePresetId(null);
    onNotify(`已切换工况「${found.name}」并刷新 WCCA 计算`, 'info');
  };

  const handleDeleteSavedConfig = (id: string) => {
    const found = savedConfigs.find((c) => c.id === id);
    setSavedConfigs((prev) => prev.filter((c) => c.id !== id));
    if (activeSavedConfigId === id) setActiveSavedConfigId(null);
    if (found) onNotify(`已删除已保存工况「${found.name}」`, 'info');
  };

  const handleResetConfig = () => {
    const freshCfg = structuredClone(DEFAULT_CONFIG);
    const freshRange = { start: 5, end: 80, step: 5 };
    setCfg(freshCfg);
    setCommittedCfg(structuredClone(freshCfg));
    setSweepRange(freshRange);
    setCommittedSweepRange(freshRange);
    setActivePresetId(AUTOMOTIVE_PRESETS[0].id);
    setActiveSavedConfigId(null);
  };

  const handleToggleCompare = (idx: number) => {
    setCompareIndices((prev) => {
      if (prev.includes(idx)) {
        if (prev.length <= 1) return prev;
        return prev.filter((x) => x !== idx);
      }
      return [...prev, idx].sort((a, b) => a - b);
    });
  };

  const handleInspectDevice = (idx: number) => {
    setActiveIdx(idx);
    setActiveTab('wcca');
  };

  const handleUpdateDevice = (idx: number, updated: MosfetDevice) => {
    setDevices((prev) => prev.map((d, i) => (i === idx ? updated : d)));
  };

  const handleImportDevices = (imported: MosfetDevice[]) => {
    setDevices((prev) => {
      const next = [...prev];
      const touchedIndices: number[] = [];
      let latestIdx = safeActiveIdx;
      for (const item of imported) {
        const existIdx = next.findIndex((d) => d.meta.part_number === item.meta.part_number);
        if (existIdx >= 0) {
          next[existIdx] = item;
          latestIdx = existIdx;
          touchedIndices.push(existIdx);
        } else {
          next.push(item);
          latestIdx = next.length - 1;
          touchedIndices.push(latestIdx);
        }
      }
      setActiveIdx(latestIdx);
      setCompareIndices((cur) => {
        const merged = Array.from(new Set([...cur, ...touchedIndices])).sort((a, b) => a - b);
        setCommittedCompareIndices(merged);
        return merged;
      });
      return next;
    });
  };

  const handleAddDevice = (device: MosfetDevice) => {
    setDevices((prev) => {
      const next = [...prev, device];
      const newIdx = next.length - 1;
      setActiveIdx(newIdx);
      setCompareIndices((cur) => {
        const merged = Array.from(new Set([...cur, newIdx])).sort((a, b) => a - b);
        setCommittedCompareIndices(merged);
        return merged;
      });
      return next;
    });
  };

  const handleDeleteDevice = (idx: number) => {
    if (devices.length <= 1) return;
    setDevices((prev) => prev.filter((_, i) => i !== idx));
    setActiveIdx((cur) => (cur >= idx ? Math.max(0, cur - 1) : cur));
    const remap = (prev: number[]) => {
      const remapped = prev.filter((x) => x !== idx).map((x) => (x > idx ? x - 1 : x));
      return remapped.length > 0 ? remapped : [0];
    };
    setCompareIndices(remap);
    setCommittedCompareIndices(remap);
  };

  const handleResetLibrary = () => {
    const fresh = structuredClone(DEFAULT_DEVICES);
    const allIdx = fresh.map((_, i) => i);
    setDevices(fresh);
    setActiveIdx(0);
    setCompareIndices(allIdx);
    setCommittedCompareIndices(allIdx);
  };

  const handleSaveProject = async (downloadFile: boolean) => {
    const payload = buildProjectPayload({
      name: projectName,
      config: cfg,
      devices,
      activeIdx: safeActiveIdx,
      compareIndices,
      sweepRange: sanitizeSweepRange(sweepRange),
      savedConfigs,
    });
    setProjectName(payload.projectMeta.name);
    setLastSavedAt(payload.projectMeta.updatedAt);
    setSavedProjects((prev) => upsertLocalProject(prev, payload));
    if (downloadFile) {
      try {
        const res = await downloadProjectFile(payload);
        if (res.canceled) {
          onNotify(`已保存到本地列表（已取消另存为文件）`, 'info');
          return;
        }
        if (res.saved) {
          onNotify(`已保存工程并导出：${res.path || res.fileName}`, 'info');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onNotify(`工程已存至本地列表，但导出文件失败：${msg}`, 'warn');
      }
    } else {
      onNotify(`已保存工程「${payload.projectMeta.name}」到本地列表`, 'info');
    }
  };

  const handleOpenParsedProject = (project: MosfetWccaProject) => {
    const clonedDevices = structuredClone(project.devices);
    const normalizedCfg = normalizeOperatingConfig(project.config);
    const sanitizedRange = sanitizeSweepRange(project.sweepRange);
    setDevices(clonedDevices);
    setCfg(normalizedCfg);
    setCommittedCfg(structuredClone(normalizedCfg));
    setActivePresetId(findMatchingPresetId(normalizedCfg));
    setActiveSavedConfigId(null);
    setActiveIdx(project.activeIdx);
    setCompareIndices([...project.compareIndices]);
    setCommittedCompareIndices([...project.compareIndices]);
    setSweepRange(sanitizedRange);
    setCommittedSweepRange(sanitizedRange);
    setProjectName(project.projectMeta.name);
    setLastSavedAt(project.projectMeta.updatedAt);
    if (project.savedConfigs && project.savedConfigs.length > 0) {
      setSavedConfigs((prev) => {
        const merged = [...structuredClone(project.savedConfigs!)];
        for (const item of prev) {
          if (!merged.some((m) => m.name === item.name)) merged.push(item);
        }
        return merged.slice(0, 50);
      });
    }
    onNotify(`已打开工程「${project.projectMeta.name}」（${clonedDevices.length} 颗器件）`, 'info');
  };

  const handleDeleteLocalProject = (id: string) => {
    setSavedProjects((prev) => prev.filter((e) => e.id !== id));
  };

  const handleNewProject = () => {
    const freshDevices = structuredClone(DEFAULT_DEVICES);
    const freshCfg = structuredClone(DEFAULT_CONFIG);
    const freshRange = { start: 5, end: 80, step: 5 };
    const allIdx = freshDevices.map((_, i) => i);
    setDevices(freshDevices);
    setCfg(freshCfg);
    setCommittedCfg(structuredClone(freshCfg));
    setActivePresetId(AUTOMOTIVE_PRESETS[0].id);
    setActiveIdx(0);
    setCompareIndices(allIdx);
    setCommittedCompareIndices(allIdx);
    setSweepRange(freshRange);
    setCommittedSweepRange(freshRange);
    setProjectName(`12V_选型工程_${new Date().toISOString().slice(5, 10)}`);
    setLastSavedAt(null);
    onNotify('已新建默认车载 12V 选型工程', 'info');
  };

  const handleExportMultiPiExcel = async () => {
    try {
      const res = await exportMultiMosSweepToXlsx(projectName, devices, committedCfg, dualSweep);
      if (res.canceled) return;
      if (res.saved) {
        onNotify(`已导出多管 25°C/125°C P-I 曲线表：${res.path || res.fileName}`, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify(`导出多管 P-I 曲线表失败：${msg}`, 'warn');
    }
  };

  const handleExportExcel = async (currentsOverride?: number[], seriesOverride?: SweepSeries[]) => {
    try {
      const validCompare = committedCompareIndices.filter((i) => i >= 0 && i < devices.length);
      const targetIndices = validCompare.length > 0 ? validCompare : [safeActiveIdx];
      const sweepData =
        currentsOverride && seriesOverride
          ? { currents: currentsOverride, series: seriesOverride }
          : runSweepForDevices(
              devices,
              targetIndices,
              committedCfg,
              committedSweepRange.start,
              committedSweepRange.end,
              committedSweepRange.step,
            );
      const res = await exportWccaReportToXlsx(
        devices,
        safeActiveIdx,
        committedCfg,
        sweepData.currents,
        sweepData.series,
      );
      if (res.canceled) return;
      if (res.saved) {
        onNotify(`已导出 WCCA 选型报告：${res.path || res.fileName}`, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify(`导出 WCCA 选型报告失败：${msg}`, 'warn');
    }
  };

  const handlePushWavePacket = (packet: WavePacket): boolean => {
    const built = convertWavePacketToScopeTab(packet);
    onSendTabToScope(built.tab);
    onNotify(
      `已推送 ${built.summary.partNumber} (${built.summary.model} · ${built.summary.cornerLabel}) ${built.summary.traceCount} 条波形至示波器：${built.summary.sampleCount.toLocaleString()} 点 · 交叠 ${built.summary.overlapW.toFixed(3)} W`,
      'info',
    );
    return true;
  };

  const navItems: { id: ActiveTab; label: string }[] = [
    { id: 'compare', label: '多管对比选型' },
    { id: 'wcca', label: '单管 WCCA 详评' },
    { id: 'sweep', label: '电流扫描曲线' },
    { id: 'library', label: '器件库与导入' },
  ];

  return (
    <div className="min-h-full bg-chassis text-fg flex flex-col">
      {/* Integrated Workspace Sub-Bar (matches FOC DynoLab visual rhythm & 3-theme tokens) */}
      <div className="bg-panel border-b border-line sticky top-0 z-20 px-4 py-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <span className="text-xs font-semibold tracking-wide text-fg whitespace-nowrap shrink-0">
            MOSFET 车载 12V WCCA 选型台
          </span>
          <div className="flex items-center gap-0.5 wvp-seg-track rounded-sm p-0.5 text-[11px] font-medium overflow-x-auto">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveTab(item.id)}
                  className="wvp-seg-btn wvp-seg-primary px-3 py-1 rounded-xs whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleExportExcel()}
            title="导出完整 WCCA 选型报告 (.xlsx，含 7 张明细表：多管对比 / 工况边界 / 电流扫描 / 损耗分项 / 桥臂直通校验 / 多管扫描对比 / 公式校核)"
            className="wvp-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>导出 WCCA 选型报告</span>
          </button>
        </div>
      </div>

      <main className="max-w-[1480px] w-full mx-auto px-4 lg:px-5 py-4 flex-1">
        <ProjectToolbar
          projectName={projectName}
          lastSavedAt={lastSavedAt}
          deviceCount={devices.length}
          savedProjects={savedProjects}
          onChangeProjectName={setProjectName}
          onSaveProject={handleSaveProject}
          onOpenParsedProject={handleOpenParsedProject}
          onDeleteLocalProject={handleDeleteLocalProject}
          onNewProject={handleNewProject}
          onNotify={onNotify}
        />

        {activeTab === 'library' ? (
          <LibraryTab
            devices={devices}
            activeIdx={safeActiveIdx}
            cfg={committedCfg}
            onSelectActive={(idx) => setActiveIdx(idx)}
            onUpdateDevice={handleUpdateDevice}
            onImportDevices={handleImportDevices}
            onAddDevice={handleAddDevice}
            onDeleteDevice={handleDeleteDevice}
            onResetLibrary={handleResetLibrary}
            onNotify={onNotify}
          />
        ) : (
          <div className="flex flex-col lg:flex-row gap-4 items-start">
            <ConfigSidebar
              cfg={cfg}
              activePresetId={activePresetId}
              savedConfigs={savedConfigs}
              activeSavedConfigId={activeSavedConfigId}
              isDirty={isDirty}
              onChange={handleConfigChange}
              onApplyPreset={handleApplyPreset}
              onSaveSidebarConfig={handleSaveSidebarConfig}
              onSelectSavedConfig={handleSelectSavedConfig}
              onDeleteSavedConfig={handleDeleteSavedConfig}
              onResetConfig={handleResetConfig}
              onRunCompute={handleRunCompute}
            />

            <div className="flex-1 min-w-0 w-full">
              {activeTab === 'compare' && (
                <CompareTab
                  devices={devices}
                  activeIdx={safeActiveIdx}
                  draftCompareIndices={compareIndices}
                  committedCompareIndices={committedCompareIndices}
                  committedCfg={committedCfg}
                  draftSweepRange={sweepRange}
                  dualSweep={dualSweep}
                  isDirty={isDirty}
                  onToggleCompare={handleToggleCompare}
                  onChangeDraftSweepRange={setSweepRange}
                  onRunCompute={handleRunCompute}
                  onInspectDevice={handleInspectDevice}
                  onExportMultiPiExcel={handleExportMultiPiExcel}
                />
              )}

              {activeTab === 'wcca' && (
                <WccaDetailTab
                  devices={devices}
                  activeIdx={safeActiveIdx}
                  cfg={committedCfg}
                  draftCfg={cfg}
                  isDirty={isDirty}
                  onRunCompute={handleRunCompute}
                  onSelectActive={(idx) => setActiveIdx(idx)}
                  onPushWavePacket={handlePushWavePacket}
                />
              )}

              {activeTab === 'sweep' && (
                <SweepTab
                  devices={devices}
                  activeIdx={safeActiveIdx}
                  draftCompareIndices={compareIndices}
                  committedCompareIndices={committedCompareIndices}
                  committedCfg={committedCfg}
                  draftSweepRange={sweepRange}
                  committedSweepRange={committedSweepRange}
                  isDirty={isDirty}
                  onChangeDraftSweepRange={setSweepRange}
                  onToggleCompare={handleToggleCompare}
                  onRunCompute={handleRunCompute}
                />
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
};

export default MosSelectorApp;
