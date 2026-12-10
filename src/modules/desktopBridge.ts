/**
 * Waveform Viewer Pro - Tauri v2 Desktop Bridge & Accelerated Parser Router
 *
 * Provides a zero-npm-dependency bridge to the native Rust multi-core backend when running
 * inside the portable Windows `.exe` (Tauri v2), while automatically routing large binary
 * LTspice `.raw` files through the inline Web Worker pool when running in a browser or
 * standalone offline HTML file.
 */

import type { WaveformChannel } from '../types/models';
import { analyzeSamplingQuality } from './qualityCheck';
import {
  applyLtspiceLogStepParams,
  parseLtspiceRawBuffer,
  type LtspiceParseOptions,
  type LtspiceParseResult,
} from '../parsers/ltspiceParser';
import {
  computeWorkerPool,
  parseLtspiceRawBinaryInWorker,
} from './computeWorkerPool';

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown> | Uint8Array | ArrayBuffer) => Promise<T>;
}

interface TauriGlobalApi {
  core?: {
    invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown> | Uint8Array | ArrayBuffer) => Promise<T>;
  };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __TAURI__?: TauriGlobalApi;
  }
}

export interface NativePacketHeaderMeta {
  title: string;
  plotName: string;
  stepCount: number;
  totalRunCount: number;
  loadedRunCount: number;
  truncatedChannelCount: number;
  maxChannelsLimit: number;
  channels: Array<{
    id: string;
    name: string;
    unit: string;
    runIndex: number;
    sampleCount: number;
  }>;
}

export interface NativePickedFileInfo {
  path: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
}

const PACKET_MAGIC = 'WAVEBIN1';

function getTauriInvoker(): TauriInternals['invoke'] | null {
  if (typeof window === 'undefined') return null;
  if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
    return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  }
  if (typeof window.__TAURI__?.core?.invoke === 'function') {
    return window.__TAURI__.core.invoke.bind(window.__TAURI__.core);
  }
  return null;
}

/**
 * Returns true when running inside the Tauri v2 Windows/desktop native shell.
 */
export function isTauriDesktop(): boolean {
  return getTauriInvoker() !== null;
}

/**
 * Normalizes binary payloads returned by Tauri v2 IPC (`ArrayBuffer`, `Uint8Array`,
 * other `ArrayBufferView`, or JSON-serialized `number[]`) into an owned `Uint8Array`.
 */
export function normalizeTauriBinaryResponse(rawResp: unknown): Uint8Array {
  if (rawResp instanceof ArrayBuffer) {
    const owned = new Uint8Array(rawResp.byteLength);
    owned.set(new Uint8Array(rawResp));
    return owned;
  }
  if (rawResp instanceof Uint8Array) {
    const owned = new Uint8Array(rawResp.byteLength);
    owned.set(rawResp);
    return owned;
  }
  if (ArrayBuffer.isView(rawResp)) {
    const view = new Uint8Array(rawResp.buffer, rawResp.byteOffset, rawResp.byteLength);
    const owned = new Uint8Array(view.byteLength);
    owned.set(view);
    return owned;
  }
  if (Array.isArray(rawResp)) {
    return Uint8Array.from(rawResp as number[]);
  }
  throw new Error('原生接口返回了非二进制数据类型。');
}

export async function invokeTauri<T>(
  cmd: string,
  args?: Record<string, unknown> | Uint8Array | ArrayBuffer
): Promise<T> {
  const invoke = getTauriInvoker();
  if (!invoke) {
    throw new Error('Not running inside Tauri desktop runtime.');
  }
  return invoke<T>(cmd, args === undefined ? {} : args);
}

/**
 * Hydrates a WaveformChannel object from typed arrays with computed bounds & quality metadata.
 */
function buildHydratedChannel(
  id: string,
  name: string,
  unit: string,
  color: string,
  t: Float64Array,
  v: Float32Array,
  runIndex?: number,
  visible = true
): WaveformChannel {
  let vMin = Infinity;
  let vMax = -Infinity;
  let nanCount = 0;
  for (let i = 0; i < v.length; i++) {
    const val = v[i];
    if (Number.isFinite(val)) {
      if (val < vMin) vMin = val;
      if (val > vMax) vMax = val;
    } else {
      nanCount++;
    }
  }
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    vMin = -1;
    vMax = 1;
  } else if (vMax - vMin < 1e-12) {
    const pad = Math.max(Math.abs(vMin) * 0.1, 0.5);
    vMin -= pad;
    vMax += pad;
  } else {
    const pad = (vMax - vMin) * 0.1;
    vMin -= pad;
    vMax += pad;
  }

  const baseQuality = analyzeSamplingQuality(t, 0, nanCount);
  const metadata = {
    ...baseQuality,
    timebasePolicy: 'adaptive-solver' as const,
  };
  const dt = baseQuality.nominalDt ?? baseQuality.medianDt ?? null;
  const fs = baseQuality.sampleRate ?? (dt && dt > 0 ? 1 / dt : null);

  return {
    id,
    name,
    unit,
    color,
    visible,
    t,
    v,
    fs,
    dt,
    isMath: false,
    channelKind: 'raw',
    ltspiceRunIndex: runIndex,
    ltspiceStepLabel: runIndex !== undefined ? `Run ${runIndex + 1}` : undefined,
    sourceChannelIds: [],
    metadata,
    rawT: t,
    rawV: v,
    vMin,
    vMax,
    dataVersion: 1,
  };
}

/**
 * Decodes the zero-copy binary waveform packet returned by the Rust Tauri backend.
 *
 * Binary layout (little-endian, 8-byte aligned payload):
 *   [0..8)                  ASCII magic "WAVEBIN1"
 *   [8..12)                 u32 metaJsonLen
 *   [12..12+metaJsonLen)    UTF-8 JSON NativePacketHeaderMeta
 *   padded to 8-byte boundary
 *   For each channel in meta.channels:
 *     sampleCount * 8 bytes IEEE-754 float64 timestamps (t)
 *     sampleCount * 4 bytes IEEE-754 float32 samples (v)
 *     padded to 8-byte boundary
 */
export function decodeNativeWaveformPacket(
  buffer: ArrayBuffer,
  colors: string[]
): LtspiceParseResult {
  if (buffer.byteLength < 16) {
    throw new Error('原生波形数据包过短或已损坏。');
  }
  const bytes = new Uint8Array(buffer);
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== PACKET_MAGIC) {
    throw new Error(`未知的原生波形数据包格式头: ${magic}`);
  }
  const dv = new DataView(buffer);
  const metaLen = dv.getUint32(8, true);
  if (12 + metaLen > buffer.byteLength) {
    throw new Error('原生波形数据包元数据长度越界。');
  }
  const metaJson = new TextDecoder('utf-8').decode(bytes.subarray(12, 12 + metaLen));
  const meta = JSON.parse(metaJson) as NativePacketHeaderMeta;

  let offset = Math.ceil((12 + metaLen) / 8) * 8;
  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];

  for (let idx = 0; idx < meta.channels.length; idx++) {
    const chMeta = meta.channels[idx];
    const n = chMeta.sampleCount;
    const tByteLen = n * 8;
    const vByteLen = n * 4;
    if (offset + tByteLen + vByteLen > buffer.byteLength) {
      throw new Error(`通道 ${chMeta.name} 二进制数据截断。`);
    }
    // Slice owns aligned ArrayBuffers safe for subsequent edits & worker transfers
    const t = new Float64Array(buffer.slice(offset, offset + tByteLen));
    offset += tByteLen;
    const v = new Float32Array(buffer.slice(offset, offset + vByteLen));
    offset += vByteLen;
    offset = Math.ceil(offset / 8) * 8;

    const color = colors[idx % Math.max(1, colors.length)] || '#facc15';
    channels[chMeta.id] = buildHydratedChannel(
      chMeta.id,
      chMeta.name,
      chMeta.unit,
      color,
      t,
      v,
      meta.totalRunCount > 1 ? chMeta.runIndex : undefined,
      chMeta.runIndex === 0 || idx < 8
    );
    drawOrder.push(chMeta.id);
  }

  return {
    channels,
    drawOrder,
    plotName: meta.plotName || '',
    title: meta.title || '',
    stepCount: meta.stepCount || 1,
    totalRunCount: meta.totalRunCount || 1,
    loadedRunCount: meta.loadedRunCount || 1,
    truncatedChannelCount: meta.truncatedChannelCount || 0,
    maxChannelsLimit: meta.maxChannelsLimit || 256,
  };
}

/**
 * Opens the native OS multi-file picker when running in Tauri desktop mode.
 */
export async function pickLocalWaveformFilesNative(): Promise<NativePickedFileInfo[]> {
  return invokeTauri<NativePickedFileInfo[]>('pick_waveform_files', {});
}

/**
 * Parses an LTspice binary `.raw` file directly from local disk via Rust memmap2 + rayon multi-core engine.
 */
export async function parseLtspiceRawFromDiskNative(
  filePath: string,
  colors: string[],
  maxChannels?: number
): Promise<LtspiceParseResult> {
  const rawResp = await invokeTauri<unknown>('parse_ltspice_raw_native', {
    filePath,
    maxChannels: maxChannels ?? null,
  });
  const owned = normalizeTauriBinaryResponse(rawResp);
  return decodeNativeWaveformPacket(owned.buffer as ArrayBuffer, colors);
}

/**
 * Reads a user-selected local file from disk via Tauri backend and wraps it as a standard browser File
 * so existing Excel / WFM / CSV preview modal / .graphx pipelines work seamlessly.
 */
export async function readLocalFileAsBrowserFile(info: NativePickedFileInfo): Promise<File> {
  const rawResp = await invokeTauri<unknown>('read_local_file_bytes', {
    filePath: info.path,
  });
  const owned = normalizeTauriBinaryResponse(rawResp);
  return new File([owned.buffer as ArrayBuffer], info.fileName);
}

/**
 * Accelerated LTspice `.raw` parser for Web & Standalone HTML:
 * Routes large binary `.raw` buffers (>= 1.5 MB) to the inline Web Worker pool so the UI
 * stays responsive, transparently falling back to synchronous `parseLtspiceRawBuffer` for
 * small files, ASCII `.raw`, or Complex AC `.raw` files.
 */
export async function parseLtspiceRawAccelerated(
  buf: ArrayBuffer,
  colors: string[],
  opts?: LtspiceParseOptions
): Promise<LtspiceParseResult> {
  if (buf.byteLength >= 1_500_000 && computeWorkerPool.isAvailable()) {
    try {
      const workerRes = await parseLtspiceRawBinaryInWorker(buf, opts?.maxChannelsPerFile);
      const channels: Record<string, WaveformChannel> = {};
      const drawOrder: string[] = [];
      for (let i = 0; i < workerRes.channels.length; i++) {
        const wc = workerRes.channels[i];
        const color = colors[i % Math.max(1, colors.length)] || '#facc15';
        channels[wc.id] = buildHydratedChannel(
          wc.id,
          wc.name,
          wc.unit,
          color,
          wc.t,
          wc.v,
          workerRes.totalRunCount > 1 ? wc.runIndex : undefined,
          wc.runIndex === 0 || i < 8
        );
        drawOrder.push(wc.id);
      }
      const parsed: LtspiceParseResult = {
        channels,
        drawOrder,
        plotName: workerRes.plotName,
        title: workerRes.title,
        stepCount: workerRes.stepCount,
        totalRunCount: workerRes.totalRunCount,
        loadedRunCount: workerRes.loadedRunCount,
        truncatedChannelCount: workerRes.truncatedChannelCount,
        maxChannelsLimit: workerRes.maxChannelsLimit,
      };
      if (opts?.logText) {
        applyLtspiceLogStepParams(parsed, opts.logText);
      }
      return parsed;
    } catch {
      // Fall back cleanly to full main-thread parser (handles ASCII / Complex .raw)
    }
  }
  return parseLtspiceRawBuffer(buf, colors, opts);
}
