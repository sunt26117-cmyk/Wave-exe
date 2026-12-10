use byteorder::{ByteOrder, LittleEndian};
use memmap2::Mmap;
use rayon::prelude::*;
use serde::Serialize;
use std::collections::HashSet;
use std::fs::File;
use std::path::{Path, PathBuf};

pub const PACKET_MAGIC: &[u8; 8] = b"WAVEBIN1";
const MAX_LOCAL_READ_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB safety limit

const ALLOWED_EXTENSIONS: &[&str] = &[
    "raw", "csv", "txt", "tsv", "wfm", "xlsx", "xls", "xlsm", "xlsb", "graphx", "log", "dat",
    "prn", "asc", "plt", "json",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeChannelHeaderMeta {
    pub id: String,
    pub name: String,
    pub unit: String,
    pub run_index: usize,
    pub sample_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePacketHeaderMeta {
    pub title: String,
    pub plot_name: String,
    pub step_count: usize,
    pub total_run_count: usize,
    pub loaded_run_count: usize,
    pub truncated_channel_count: usize,
    pub max_channels_limit: usize,
    pub channels: Vec<NativeChannelHeaderMeta>,
}

#[derive(Debug, Clone)]
struct SpiceVarMeta {
    name: String,
    var_type: String,
}

/// Validates that a local path points to an existing regular waveform/simulation file
/// with an allowlisted extension and reasonable size.
pub fn validate_readable_waveform_path(file_path: &str) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("文件路径为空。".to_string());
    }
    let path = Path::new(trimmed);
    // On Windows OneDrive / mapped network / subst drives, canonicalize() can fail
    // even though direct metadata() and File::open() succeed.
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let meta = std::fs::metadata(&resolved)
        .map_err(|e| format!("无法访问文件 {}: {}", trimmed, e))?;
    if !meta.is_file() {
        return Err("所选路径不是普通文件。".to_string());
    }
    if meta.len() > MAX_LOCAL_READ_BYTES {
        return Err(format!(
            "文件体积 ({:.1} MB) 超出 2 GB 单文件安全上限。",
            meta.len() as f64 / (1024.0 * 1024.0)
        ));
    }
    let ext = resolved
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!("不支持的文件扩展名: .{}", ext));
    }
    Ok(resolved)
}

fn infer_spice_unit(name: &str, var_type: &str) -> String {
    let t = var_type.to_ascii_lowercase();
    if t.contains("voltage") {
        return "V".to_string();
    }
    if t.contains("current") {
        return "A".to_string();
    }
    if t.contains("power") {
        return "W".to_string();
    }
    if t.contains("temperature") {
        return "°C".to_string();
    }
    if t.contains("frequency") {
        return "Hz".to_string();
    }
    if t.contains("time") {
        return "s".to_string();
    }

    let upper = name.trim().to_ascii_uppercase();
    if upper.starts_with("V(") || upper.starts_with("VDS") || upper.starts_with("VGS") {
        return "V".to_string();
    }
    if upper.starts_with("I(") || upper.starts_with("IX(") || upper.starts_with("ID(") {
        return "A".to_string();
    }
    if upper.starts_with("P(") || upper.starts_with("W(") {
        return "W".to_string();
    }
    String::new()
}

/// Locates the `Binary:` header marker in ASCII/UTF-8 or UTF-16LE LTspice `.raw` files.
/// Returns `(header_text, data_byte_offset)`.
fn extract_ltspice_binary_header(bytes: &[u8]) -> Result<(String, usize), String> {
    let len = bytes.len();
    if len < 32 {
        return Err("LTspice .raw 文件过短或为空。".to_string());
    }

    // Detect UTF-16LE header (LTspice XVII / 24 default on Windows)
    let is_utf16le = (len >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
        || (len >= 12 && bytes[1] == 0 && bytes[3] == 0 && bytes[5] == 0);

    if is_utf16le {
        // Scan up to first 4 MiB for UTF-16LE "Binary:\n" or "Binary:\r\n"
        let scan_end = len.min(4 * 1024 * 1024);
        let target: [u16; 7] = [
            'B' as u16, 'i' as u16, 'n' as u16, 'a' as u16, 'r' as u16, 'y' as u16, ':' as u16,
        ];
        let start = if bytes[0] == 0xFF && bytes[1] == 0xFE { 2 } else { 0 };
        let mut i = start;
        while i + 16 <= scan_end {
            let mut matched = true;
            for (k, &ch) in target.iter().enumerate() {
                if LittleEndian::read_u16(&bytes[i + k * 2..i + k * 2 + 2]) != ch {
                    matched = false;
                    break;
                }
            }
            if matched {
                let mut data_off = i + target.len() * 2;
                if data_off + 2 <= len && LittleEndian::read_u16(&bytes[data_off..data_off + 2]) == '\r' as u16 {
                    data_off += 2;
                }
                if data_off + 2 <= len && LittleEndian::read_u16(&bytes[data_off..data_off + 2]) == '\n' as u16 {
                    data_off += 2;
                    let code_units: Vec<u16> = bytes[start..i]
                        .chunks_exact(2)
                        .map(LittleEndian::read_u16)
                        .collect();
                    let header = String::from_utf16_lossy(&code_units);
                    return Ok((header, data_off));
                }
            }
            i += 2;
        }
        return Err("ASCII_OR_UNSUPPORTED_RAW".to_string());
    }

    // ASCII / UTF-8 header scan
    let scan_end = len.min(4 * 1024 * 1024);
    let needle = b"Binary:";
    if let Some(pos) = bytes[..scan_end]
        .windows(needle.len())
        .position(|w| w == needle)
    {
        let mut data_off = pos + needle.len();
        if data_off < len && bytes[data_off] == b'\r' {
            data_off += 1;
        }
        if data_off < len && bytes[data_off] == b'\n' {
            data_off += 1;
            let header = String::from_utf8_lossy(&bytes[..pos]).into_owned();
            return Ok((header, data_off));
        }
    }

    Err("ASCII_OR_UNSUPPORTED_RAW".to_string())
}

#[inline]
fn align8(n: usize) -> usize {
    (n + 7) & !7
}

/// Core binary LTspice `.raw` parser returning a `WAVEBIN1` 8-byte-aligned binary packet.
/// Uses Rayon parallel iterators to de-interleave channels across all CPU cores simultaneously.
pub fn parse_ltspice_raw_bytes_to_packet(
    bytes: &[u8],
    max_channels_override: Option<usize>,
) -> Result<Vec<u8>, String> {
    let (header_text, data_offset) = extract_ltspice_binary_header(bytes)?;

    let mut title = String::new();
    let mut plot_name = String::new();
    let mut flags_str = String::new();
    let mut num_vars: usize = 0;
    let mut num_points: usize = 0;
    let mut vars: Vec<SpiceVarMeta> = Vec::new();
    let mut in_vars = false;

    for raw_line in header_text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if in_vars {
            let parts: Vec<&str> = trimmed.split_whitespace().collect();
            if parts.len() >= 3 && parts[0].parse::<usize>().is_ok() {
                vars.push(SpiceVarMeta {
                    name: parts[1].to_string(),
                    var_type: parts[2..].join(" "),
                });
            }
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("title:") {
            title = trimmed[6..].trim().to_string();
        } else if lower.starts_with("plotname:") {
            plot_name = trimmed[9..].trim().to_string();
        } else if lower.starts_with("flags:") {
            flags_str = trimmed[6..].trim().to_ascii_lowercase();
        } else if lower.starts_with("no. variables:") {
            num_vars = trimmed[14..].trim().parse::<usize>().unwrap_or(0);
        } else if lower.starts_with("no. points:") {
            num_points = trimmed[11..].trim().parse::<usize>().unwrap_or(0);
        } else if lower.starts_with("variables:") {
            in_vars = true;
        }
    }

    if flags_str.contains("complex") {
        return Err("COMPLEX_RAW_FALLBACK".to_string());
    }
    if num_vars < 2 || num_points < 2 || vars.len() < 2 {
        return Err("LTspice .raw 变量或采样点元数据不完整。".to_string());
    }

    let is_double = flags_str.contains("double");
    let val_bytes: usize = if is_double { 8 } else { 4 };
    let row_bytes: usize = 8 + (num_vars - 1) * val_bytes;
    let avail_bytes = bytes.len().saturating_sub(data_offset);
    let avail_points = num_points.min(avail_bytes / row_bytes);
    if avail_points < 2 {
        return Err("LTspice .raw 二进制数据区截断。".to_string());
    }

    let data = &bytes[data_offset..data_offset + avail_points * row_bytes];

    // Pass 1: Extract timestamps & detect multi-.step run boundaries (time resets backward)
    let mut all_t = Vec::with_capacity(avail_points);
    let mut run_ranges: Vec<(usize, usize)> = Vec::new();
    let mut run_start: usize = 0;

    for i in 0..avail_points {
        let row_off = i * row_bytes;
        let t_val = LittleEndian::read_f64(&data[row_off..row_off + 8]).abs();
        if i > run_start {
            let prev_t = all_t[i - 1];
            if t_val < prev_t * 0.999_999 && (prev_t - t_val) > 1e-15 {
                if i - run_start >= 2 {
                    run_ranges.push((run_start, i));
                }
                run_start = i;
            }
        }
        all_t.push(t_val);
    }
    if avail_points - run_start >= 2 {
        run_ranges.push((run_start, avail_points));
    }

    let total_run_count = run_ranges.len().max(1);
    let default_limit = if total_run_count > 1 { 256 } else { 24 };
    let max_channels_limit = max_channels_override.unwrap_or(default_limit).max(1);

    // Build task descriptors for all channels within limit
    struct ChannelJob {
        r_idx: usize,
        v_idx: usize,
        r0: usize,
        r1: usize,
    }

    let mut jobs: Vec<ChannelJob> = Vec::new();
    let mut truncated_channel_count: usize = 0;
    let mut loaded_runs: HashSet<usize> = HashSet::new();

    for (r_idx, &(r0, r1)) in run_ranges.iter().enumerate() {
        for v_idx in 1..num_vars {
            if jobs.len() >= max_channels_limit {
                truncated_channel_count += 1;
                continue;
            }
            jobs.push(ChannelJob { r_idx, v_idx, r0, r1 });
            loaded_runs.insert(r_idx);
        }
    }

    // Pass 2: Parallel multi-core de-interleaving via Rayon
    let decoded: Vec<(NativeChannelHeaderMeta, Vec<f64>, Vec<f32>)> = jobs
        .par_iter()
        .map(|job| {
            let r_len = job.r1 - job.r0;
            let mut t_vec = Vec::with_capacity(r_len);
            let mut v_vec = Vec::with_capacity(r_len);
            let col_off = 8 + (job.v_idx - 1) * val_bytes;

            for src_idx in job.r0..job.r1 {
                t_vec.push(all_t[src_idx]);
                let cell_off = src_idx * row_bytes + col_off;
                let sample = if is_double {
                    LittleEndian::read_f64(&data[cell_off..cell_off + 8]) as f32
                } else {
                    LittleEndian::read_f32(&data[cell_off..cell_off + 4])
                };
                v_vec.push(sample);
            }

            let (base_name, var_type) = match vars.get(job.v_idx) {
                Some(vm) => (vm.name.as_str(), vm.var_type.as_str()),
                None => ("V", ""),
            };
            let display_name = if total_run_count > 1 {
                format!("{} [Run {}]", base_name, job.r_idx + 1)
            } else {
                base_name.to_string()
            };

            let meta = NativeChannelHeaderMeta {
                id: format!("lt_r{}_v{}", job.r_idx, job.v_idx),
                name: display_name,
                unit: infer_spice_unit(base_name, var_type),
                run_index: job.r_idx,
                sample_count: r_len,
            };
            (meta, t_vec, v_vec)
        })
        .collect();

    let channel_metas: Vec<NativeChannelHeaderMeta> =
        decoded.iter().map(|(m, _, _)| m.clone()).collect();

    let packet_meta = NativePacketHeaderMeta {
        title,
        plot_name,
        step_count: total_run_count,
        total_run_count,
        loaded_run_count: loaded_runs.len().max(1),
        truncated_channel_count,
        max_channels_limit,
        channels: channel_metas,
    };

    let meta_json = serde_json::to_vec(&packet_meta)
        .map_err(|e| format!("序列化波形元数据失败: {}", e))?;

    // Compute exact total buffer size (zero reallocation!)
    let header_padded = align8(12 + meta_json.len());
    let mut total_size = header_padded;
    for (_, t_vec, v_vec) in &decoded {
        total_size += align8(t_vec.len() * 8 + v_vec.len() * 4);
    }

    let mut out = Vec::with_capacity(total_size);
    out.extend_from_slice(PACKET_MAGIC);
    out.extend_from_slice(&(meta_json.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_json);
    out.resize(header_padded, 0);

    for (_, t_vec, v_vec) in &decoded {
        for &t in t_vec {
            out.extend_from_slice(&t.to_le_bytes());
        }
        for &v in v_vec {
            out.extend_from_slice(&v.to_le_bytes());
        }
        let aligned = align8(out.len());
        out.resize(aligned, 0);
    }

    Ok(out)
}

/// Memory-maps a local LTspice `.raw` file from disk and parses it into a `WAVEBIN1` binary packet.
pub fn parse_ltspice_raw_file_to_packet(
    file_path: &str,
    max_channels_override: Option<usize>,
) -> Result<Vec<u8>, String> {
    let canonical = validate_readable_waveform_path(file_path)?;
    let file = File::open(&canonical)
        .map_err(|e| format!("打开 .raw 文件失败: {}", e))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("读取文件大小失败: {}", e))?;
    if meta.len() == 0 {
        return Err("所选 .raw 文件为空。".to_string());
    }

    // SAFETY: The file is opened read-only and never mutated by this process; if mmap fails on a
    // network/virtual filesystem, fall back cleanly to std::fs::read.
    match unsafe { Mmap::map(&file) } {
        Ok(mmap) => parse_ltspice_raw_bytes_to_packet(&mmap, max_channels_override),
        Err(_) => {
            let bytes = std::fs::read(&canonical)
                .map_err(|e| format!("读取 .raw 文件内容失败: {}", e))?;
            parse_ltspice_raw_bytes_to_packet(&bytes, max_channels_override)
        }
    }
}

/// High-speed native Min-Max envelope decimation preserving peaks and narrow switching glitches.
pub fn minmax_decimate(
    t: &[f64],
    v: &[f32],
    start_idx: usize,
    end_idx: usize,
    bucket_count: usize,
) -> (Vec<f64>, Vec<f32>) {
    let s0 = start_idx.min(t.len()).min(v.len());
    let s1 = end_idx.min(t.len()).min(v.len());
    if s1 <= s0 {
        return (Vec::new(), Vec::new());
    }
    let len = s1 - s0;
    let b_cnt = bucket_count.max(2);
    if len <= b_cnt * 2 {
        return (t[s0..s1].to_vec(), v[s0..s1].to_vec());
    }

    let t0 = t[s0];
    let span = t[s1 - 1] - t0;
    if !(span > 0.0) || !span.is_finite() {
        return (t[s0..s1].to_vec(), v[s0..s1].to_vec());
    }

    let inv_bin = (b_cnt as f64) / span;
    let mut out_t = Vec::with_capacity((b_cnt * 4 + 8).min(len));
    let mut out_v = Vec::with_capacity((b_cnt * 4 + 8).min(len));

    let mut cur_bucket: i64 = -1;
    let mut b_first: usize = 0;
    let mut b_last: usize = 0;
    let mut b_min_idx: usize = 0;
    let mut b_max_idx: usize = 0;
    let mut b_min_val: f32 = f32::INFINITY;
    let mut b_max_val: f32 = f32::NEG_INFINITY;
    let mut b_count: usize = 0;

    let push_idx = |idx: usize, out_t: &mut Vec<f64>, out_v: &mut Vec<f32>| {
        let ti = t[idx];
        let vi = v[idx];
        if let (Some(&lt), Some(&lv)) = (out_t.last(), out_v.last()) {
            if lt == ti && lv == vi {
                return;
            }
        }
        out_t.push(ti);
        out_v.push(vi);
    };

    let flush_bucket = |b_count: usize,
                        b_first: usize,
                        b_last: usize,
                        b_min_idx: usize,
                        b_max_idx: usize,
                        out_t: &mut Vec<f64>,
                        out_v: &mut Vec<f32>| {
        if b_count == 0 {
            return;
        }
        push_idx(b_first, out_t, out_v);
        if b_min_idx < b_max_idx {
            push_idx(b_min_idx, out_t, out_v);
            push_idx(b_max_idx, out_t, out_v);
        } else {
            push_idx(b_max_idx, out_t, out_v);
            push_idx(b_min_idx, out_t, out_v);
        }
        push_idx(b_last, out_t, out_v);
    };

    for i in s0..s1 {
        let mut bi = ((t[i] - t0) * inv_bin).floor() as i64;
        if bi < 0 {
            bi = 0;
        } else if bi >= b_cnt as i64 {
            bi = (b_cnt as i64) - 1;
        }
        let vi = v[i];
        if bi != cur_bucket {
            flush_bucket(
                b_count, b_first, b_last, b_min_idx, b_max_idx, &mut out_t, &mut out_v,
            );
            cur_bucket = bi;
            b_first = i;
            b_last = i;
            b_min_idx = i;
            b_max_idx = i;
            b_min_val = vi;
            b_max_val = vi;
            b_count = 1;
        } else {
            b_last = i;
            if vi < b_min_val {
                b_min_val = vi;
                b_min_idx = i;
            }
            if vi > b_max_val {
                b_max_val = vi;
                b_max_idx = i;
            }
            b_count += 1;
        }
    }
    flush_bucket(
        b_count, b_first, b_last, b_min_idx, b_max_idx, &mut out_t, &mut out_v,
    );

    (out_t, out_v)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePowerIntegralResult {
    pub energy_j: f64,
    pub avg_power_w: f64,
    pub peak_power_w: f64,
    pub duration_s: f64,
}

/// High-precision f64 trapezoidal integration for V(t) * I(t) switching/conduction loss.
pub fn integrate_power_trapezoidal(
    t: &[f64],
    v: &[f32],
    i_sig: &[f32],
    t_start: f64,
    t_end: f64,
) -> NativePowerIntegralResult {
    let n = t.len().min(v.len()).min(i_sig.len());
    if n < 2 || t_end <= t_start {
        return NativePowerIntegralResult {
            energy_j: 0.0,
            avg_power_w: 0.0,
            peak_power_w: 0.0,
            duration_s: 0.0,
        };
    }

    let mut energy = 0.0_f64;
    let mut peak = 0.0_f64;
    let mut prev_t = f64::NAN;
    let mut prev_p = 0.0_f64;
    let mut first_t = f64::NAN;
    let mut last_t = f64::NAN;

    for idx in 0..n {
        let tk = t[idx];
        if tk < t_start {
            continue;
        }
        if tk > t_end {
            break;
        }
        let pk = (v[idx] as f64) * (i_sig[idx] as f64);
        if !pk.is_finite() {
            continue;
        }
        if pk.abs() > peak {
            peak = pk.abs();
        }
        if first_t.is_nan() {
            first_t = tk;
        }
        last_t = tk;
        if !prev_t.is_nan() && tk > prev_t {
            energy += 0.5 * (prev_p + pk) * (tk - prev_t);
        }
        prev_t = tk;
        prev_p = pk;
    }

    let duration_s = if first_t.is_nan() || last_t.is_nan() {
        0.0
    } else {
        (last_t - first_t).max(0.0)
    };
    let avg_power_w = if duration_s > 0.0 {
        energy / duration_s
    } else {
        0.0
    };

    NativePowerIntegralResult {
        energy_j: energy,
        avg_power_w,
        peak_power_w: peak,
        duration_s,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synthetic_multirun_ltspice_raw_into_wavebin1() {
        let header = concat!(
            "Title: synthetic_test.asc\n",
            "Plotname: Transient Analysis\n",
            "Flags: real forward\n",
            "No. Variables: 3\n",
            "No. Points: 6\n",
            "Variables:\n",
            "\t0\ttime\ttime\n",
            "\t1\tV(out)\tvoltage\n",
            "\t2\tI(R1)\tdevice_current\n",
            "Binary:\n"
        );
        let mut raw = header.as_bytes().to_vec();
        // Run 0: t = 0, 1e-6, 2e-6; Run 1: t = 0, 1e-6, 2e-6
        let rows: [(f64, f32, f32); 6] = [
            (0.0, 0.0, 0.0),
            (1e-6, 12.0, 2.5),
            (2e-6, 24.0, 5.0),
            (0.0, 0.0, 0.0),
            (1e-6, 18.0, 3.0),
            (2e-6, 36.0, 6.0),
        ];
        for (t, v, i) in rows {
            raw.extend_from_slice(&t.to_le_bytes());
            raw.extend_from_slice(&v.to_le_bytes());
            raw.extend_from_slice(&i.to_le_bytes());
        }

        let packet = parse_ltspice_raw_bytes_to_packet(&raw, None).expect("parse should succeed");
        assert_eq!(&packet[0..8], PACKET_MAGIC);
        let meta_len = LittleEndian::read_u32(&packet[8..12]) as usize;
        let meta_val: serde_json::Value =
            serde_json::from_slice(&packet[12..12 + meta_len]).expect("valid JSON");
        assert_eq!(meta_val["totalRunCount"], 2);
        assert_eq!(meta_val["channels"].as_array().unwrap().len(), 4);
        assert_eq!(meta_val["channels"][0]["name"], "V(out) [Run 1]");
        assert_eq!(meta_val["channels"][0]["unit"], "V");
        assert_eq!(meta_val["channels"][3]["name"], "I(R1) [Run 2]");
        assert_eq!(meta_val["channels"][3]["unit"], "A");
    }

    #[test]
    fn integrates_trapezoidal_power_accurately() {
        let t = [0.0, 1.0, 2.0];
        let v = [10.0_f32, 10.0, 10.0];
        let i = [2.0_f32, 2.0, 2.0];
        let res = integrate_power_trapezoidal(&t, &v, &i, 0.0, 2.0);
        assert!((res.energy_j - 40.0).abs() < 1e-9);
        assert!((res.avg_power_w - 20.0).abs() < 1e-9);
    }
}
