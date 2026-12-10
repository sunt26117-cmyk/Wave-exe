mod dpt_loss_engine;
mod ipc_codec;
mod rom_engine;
mod thermal_solver_engine;
mod waveform_engine;

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri_plugin_dialog::DialogExt;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePickedFileInfo {
    pub path: String,
    pub file_name: String,
    pub ext: String,
    pub size_bytes: u64,
}

fn extract_raw_body(request: &Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        InvokeBody::Json(_) => Err("原生高性能计算接口仅接受 WAVEIPC1 原始二进制请求体。".to_string()),
    }
}

/// Opens the native OS multi-file picker anchored to the main window without blocking the WebView UI thread.
#[tauri::command]
async fn pick_waveform_files(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Vec<NativePickedFileInfo>, String> {
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_parent(&window)
            .set_title("打开波形 / 仿真文件 — WAVE-Test Pro")
            .add_filter(
                "波形与仿真文件",
                &[
                    "raw", "csv", "txt", "tsv", "wfm", "xlsx", "xls", "xlsm", "xlsb", "graphx",
                    "log", "dat", "prn",
                ],
            )
            .add_filter("所有文件", &["*"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| format!("文件选择对话框异常: {}", e))?;

    let mut result = Vec::new();
    if let Some(files) = picked_opt {
        for fp in files {
            let fallback_str = fp.to_string();
            let path_buf = match fp.into_path() {
                Ok(p) => p,
                Err(_) => {
                    let cleaned = fallback_str
                        .strip_prefix("file:///")
                        .or_else(|| fallback_str.strip_prefix("file://"))
                        .unwrap_or(&fallback_str);
                    std::path::PathBuf::from(cleaned)
                }
            };
            let file_name = path_buf
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("unknown")
                .to_string();
            let ext = path_buf
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            let size_bytes = std::fs::metadata(&path_buf).map(|m| m.len()).unwrap_or(0);
            result.push(NativePickedFileInfo {
                path: path_buf.to_string_lossy().into_owned(),
                file_name,
                ext,
                size_bytes,
            });
        }
    }
    Ok(result)
}

/// Parses an LTspice binary `.raw` file directly from disk via memmap2 + rayon multi-core engine.
#[tauri::command]
async fn parse_ltspice_raw_native(
    file_path: String,
    max_channels: Option<usize>,
) -> Result<Response, String> {
    let packet = tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::parse_ltspice_raw_file_to_packet(&file_path, max_channels)
    })
    .await
    .map_err(|e| format!("原生解析线程异常: {}", e))??;

    Ok(Response::new(packet))
}

/// Reads an allowlisted local waveform file as raw binary bytes.
#[tauri::command]
async fn read_local_file_bytes(file_path: String) -> Result<Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let canonical = waveform_engine::validate_readable_waveform_path(&file_path)?;
        std::fs::read(&canonical).map_err(|e| format!("读取本地文件失败: {}", e))
    })
    .await
    .map_err(|e| format!("读取本地文件线程异常: {}", e))??;

    Ok(Response::new(bytes))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeDecimateOutput {
    t: Vec<f64>,
    v: Vec<f32>,
}

/// Native Rust Min-Max envelope decimation endpoint.
#[tauri::command]
async fn native_minmax_decimate(
    t: Vec<f64>,
    v: Vec<f32>,
    start_idx: usize,
    end_idx: usize,
    bucket_count: usize,
) -> Result<NativeDecimateOutput, String> {
    let (out_t, out_v) = tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::minmax_decimate(&t, &v, start_idx, end_idx, bucket_count)
    })
    .await
    .map_err(|e| format!("原生抽稀线程异常: {}", e))?;
    Ok(NativeDecimateOutput { t: out_t, v: out_v })
}

/// Native Rust f64 trapezoidal power integration endpoint.
#[tauri::command]
async fn native_integrate_power(
    t: Vec<f64>,
    v: Vec<f32>,
    i_sig: Vec<f32>,
    t_start: f64,
    t_end: f64,
) -> Result<waveform_engine::NativePowerIntegralResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::integrate_power_trapezoidal(&t, &v, &i_sig, t_start, t_end)
    })
    .await
    .map_err(|e| format!("原生功率积分线程异常: {}", e))
}

/// Native Rust multi-core Deskew linear interpolation (`WAVEIPC1` binary IPC).
#[tauri::command]
async fn native_parallel_deskew(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        dpt_loss_engine::parallel_deskew_resample_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生并行 Deskew 线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust multi-core DPT / Switching-Loss batch window energy & slew-rate evaluator (`WAVEIPC1`).
#[tauri::command]
async fn native_batch_switching_windows(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        dpt_loss_engine::batch_evaluate_switching_windows_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生批量开关窗口计算线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust zero-allocation adaptive Backward-Euler Cauer ODE transient solver (`WAVEIPC1`).
#[tauri::command]
async fn native_cauer_zoh_solve(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        thermal_solver_engine::solve_cauer_zoh_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生 Cauer 热仿真线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust parallel 20-lambda LASSO + Active-Set NNLS thermal deconvolution (`WAVEIPC1`).
#[tauri::command]
async fn native_thermal_deconv_lasso(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        thermal_solver_engine::solve_thermal_deconv_lasso_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生热阻反演 LASSO 线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust parallel 360-deg FOC 6-MOS locked-rotor thermal stall sweep (`WAVEIPC1`).
#[tauri::command]
async fn native_foc_stall_sweep(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        thermal_solver_engine::run_foc_stall_sweep_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生 FOC 堵转多核扫描线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust energy-conserving RDP PWL compressor for Temp-Power ROM (`WAVEIPC1`).
#[tauri::command]
async fn native_compress_pwl_rdp(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        rom_engine::compress_pwl_rdp_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生 ROM RDP 压缩线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust parallel multi-step Temp-Power ROM extractor (`WAVEIPC1`).
#[tauri::command]
async fn native_rom_extract_steps_parallel(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        rom_engine::extract_rom_steps_parallel_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生多温 ROM 并行提取线程异常: {}", e))??;
    Ok(Response::new(out))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            pick_waveform_files,
            parse_ltspice_raw_native,
            read_local_file_bytes,
            native_minmax_decimate,
            native_integrate_power,
            native_parallel_deskew,
            native_batch_switching_windows,
            native_cauer_zoh_solve,
            native_thermal_deconv_lasso,
            native_foc_stall_sweep,
            native_compress_pwl_rdp,
            native_rom_extract_steps_parallel,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WAVE-Test Pro desktop application");
}
