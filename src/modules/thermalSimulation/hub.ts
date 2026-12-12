/**
 * Explicit Cross-Module Snapshot Hub for Thermal Simulation & Cross-Workspace Flows
 *
 * Follows WAVE-Design-v1.1 Maintenance Rule #4:
 * - Only explicit user actions ("发送 / 填入 / 导入 / 选管 / 对账") push immutable snapshots here.
 * - Listeners receive read-only availability notifications (never auto-overwrite active edits).
 * - Pure in-memory (no DOM, no localStorage, safe to use in headless Node tests).
 */

import type {
  DynoOperatingPointSnapshot,
  ExtractedRcSlotPayload,
  MeasuredLossSnapshot,
  PowerTempModel,
} from '../../contracts/thermalContracts';

export interface ThermalSimHubSnapshot {
  revision: number;
  powerModels: PowerTempModel[];
  extractedRcSlots: ExtractedRcSlotPayload[];
  latestDynoOperatingPoint: DynoOperatingPointSnapshot | null;
  latestMeasuredLoss: MeasuredLossSnapshot | null;
}

type HubListener = (snap: ThermalSimHubSnapshot) => void;

class ThermalSimSnapshotHub {
  private revision = 0;
  private powerModels: PowerTempModel[] = [];
  private extractedRcSlots: ExtractedRcSlotPayload[] = [];
  private latestDynoOperatingPoint: DynoOperatingPointSnapshot | null = null;
  private latestMeasuredLoss: MeasuredLossSnapshot | null = null;
  private listeners = new Set<HubListener>();

  public getSnapshot(): ThermalSimHubSnapshot {
    return {
      revision: this.revision,
      powerModels: this.powerModels,
      extractedRcSlots: this.extractedRcSlots,
      latestDynoOperatingPoint: this.latestDynoOperatingPoint,
      latestMeasuredLoss: this.latestMeasuredLoss,
    };
  }

  public subscribe(listener: HubListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.revision += 1;
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // isolate listener errors
      }
    }
  }

  public pushPowerModel(model: PowerTempModel): PowerTempModel {
    const cloned: PowerTempModel = {
      ...model,
      points: model.points.map((p) => ({ ...p })),
      revision: (model.revision || 0) + 1,
    };
    const idx = this.powerModels.findIndex((m) => m.id === cloned.id);
    if (idx >= 0) {
      this.powerModels = [
        cloned,
        ...this.powerModels.filter((_, i) => i !== idx),
      ].slice(0, 30);
    } else {
      this.powerModels = [cloned, ...this.powerModels].slice(0, 30);
    }
    this.emit();
    return cloned;
  }

  public pushPowerModelsBatch(models: PowerTempModel[]): PowerTempModel[] {
    const pushed: PowerTempModel[] = [];
    for (let i = models.length - 1; i >= 0; i--) {
      const m = models[i];
      const cloned: PowerTempModel = {
        ...m,
        points: m.points.map((p) => ({ ...p })),
        revision: (m.revision || 0) + 1,
      };
      const idx = this.powerModels.findIndex((x) => x.id === cloned.id);
      if (idx >= 0) {
        this.powerModels = [cloned, ...this.powerModels.filter((_, j) => j !== idx)].slice(0, 30);
      } else {
        this.powerModels = [cloned, ...this.powerModels].slice(0, 30);
      }
      pushed.unshift(cloned);
    }
    this.emit();
    return pushed;
  }

  public pushExtractedRcSlot(slot: ExtractedRcSlotPayload): ExtractedRcSlotPayload {
    const cloned: ExtractedRcSlotPayload = {
      ...slot,
      cauerStages: slot.cauerStages.map((s) => ({ ...s })),
      fosterStages: slot.fosterStages.map((s) => ({ ...s })),
      revision: (slot.revision || 0) + 1,
    };
    const idx = this.extractedRcSlots.findIndex((s) => s.id === cloned.id);
    if (idx >= 0) {
      this.extractedRcSlots = [
        cloned,
        ...this.extractedRcSlots.filter((_, i) => i !== idx),
      ].slice(0, 24);
    } else {
      this.extractedRcSlots = [cloned, ...this.extractedRcSlots].slice(0, 24);
    }
    this.emit();
    return cloned;
  }

  public pushDynoOperatingPoint(snapshot: DynoOperatingPointSnapshot): DynoOperatingPointSnapshot {
    const nextRev = (this.latestDynoOperatingPoint?.revision ?? 0) + 1;
    const cloned: DynoOperatingPointSnapshot = {
      ...snapshot,
      revision: nextRev,
      warnings: [...snapshot.warnings],
      stallPhaseCurrentsA: snapshot.stallPhaseCurrentsA
        ? { ...snapshot.stallPhaseCurrentsA }
        : undefined,
    };
    this.latestDynoOperatingPoint = cloned;
    this.emit();
    return cloned;
  }

  public pushMeasuredLoss(snapshot: MeasuredLossSnapshot): MeasuredLossSnapshot {
    const nextRev = (this.latestMeasuredLoss?.revision ?? 0) + 1;
    const cloned: MeasuredLossSnapshot = {
      ...snapshot,
      revision: nextRev,
    };
    this.latestMeasuredLoss = cloned;
    this.emit();
    return cloned;
  }

  public removePowerModel(id: string): void {
    this.powerModels = this.powerModels.filter((m) => m.id !== id);
    this.emit();
  }

  public removeExtractedRcSlot(id: string): void {
    this.extractedRcSlots = this.extractedRcSlots.filter((s) => s.id !== id);
    this.emit();
  }

  public clearForTests(): void {
    this.powerModels = [];
    this.extractedRcSlots = [];
    this.latestDynoOperatingPoint = null;
    this.latestMeasuredLoss = null;
    this.emit();
  }
}

export const thermalSimHub = new ThermalSimSnapshotHub();
