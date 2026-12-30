//! AGENT-CODE-HOOK | Remote Harness §12.43. One local, read-only sample
//! per request. Never enumerate processes, user files or mounted volumes.
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// Keep both CPU reads inside this request, including the very first one.
const SAMPLE_WINDOW: Duration = Duration::from_millis(250);

pub(crate) fn unavailable(id: Value) -> Value {
    json!({"type":"deviceStatus","requestId":id,"elapsedMs":0,"snapshot":null})
}

pub(crate) fn probe(id: Value) -> Value {
    let start = Instant::now();
    let reading = snapshot();
    let mut frame = unavailable(id);
    frame["elapsedMs"] = json!(start.elapsed().as_millis().min(60_000));
    frame["snapshot"] = reading.unwrap_or(Value::Null);
    frame
}

/// Ticks are (idle, total). Drop a sample rather than report zero load
/// when the counters reset or the OS has not advanced them.
fn usage(before: (u64, u64), after: (u64, u64)) -> Option<f64> {
    let elapsed = after.1.checked_sub(before.1)?;
    let busy = elapsed.checked_sub(after.0.checked_sub(before.0)?)?;
    (elapsed > 0).then(|| (busy as f64 * 1000.0 / elapsed as f64).round() / 10.0)
}

fn label(value: Option<String>, fallback: &str) -> String {
    let value = value.as_deref().unwrap_or_default().trim();
    if value.is_empty() || value.chars().any(char::is_control) || value.encode_utf16().count() > 160
    {
        fallback.to_owned()
    } else {
        value.to_owned()
    }
}

fn capacity(total: u64, available: u64) -> Option<Value> {
    (total > 0 && total <= 9_007_199_254_740_991 && available <= total)
        .then(|| json!({"totalBytes":total,"availableBytes":available}))
}

fn snapshot() -> Option<Value> {
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    let mut cpu = json!({
        "model":label(platform::model(), arch),
        "cores":std::thread::available_parallelism().ok()?.get()
    });
    if let Some(before) = platform::ticks() {
        std::thread::sleep(SAMPLE_WINDOW);
        if let Some(load) = platform::ticks().and_then(|after| usage(before, after)) {
            cpu["usage"] = json!(load);
        }
    }
    #[cfg(target_os = "linux")]
    if let Some(celsius) = platform::temperature() {
        cpu["temperature"] = json!(celsius);
    }

    let (total, available) = platform::memory()?;
    let mut result = json!({
        "os":label(platform::os(), std::env::consts::OS), "arch":arch, "cpu":cpu,
        "memory":capacity(total,available)?, "uptimeSeconds":platform::uptime()?,
        "sampledAt":crate::adapter::now(),
    });
    #[cfg(windows)]
    let root = std::env::var_os("SystemRoot");
    #[cfg(not(windows))]
    let root = Some("/");
    if let Some(disk) = root
        .and_then(|path| fs2::statvfs(path).ok())
        .and_then(|stat| capacity(stat.total_space(), stat.available_space()))
    {
        result["disk"] = disk;
    }
    Some(result)
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::{
            Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ},
            SystemInformation::{GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX},
            Threading::GetSystemTimes,
        },
    };

    fn registry(key: &str, name: &str) -> Option<String> {
        let key: Vec<_> = key.encode_utf16().chain([0]).collect();
        let name: Vec<_> = name.encode_utf16().chain([0]).collect();
        let mut value = [0u16; 256];
        let mut len = size_of_val(&value) as u32;
        // SAFETY: Both names are terminated, and len bounds the REG_SZ buffer in bytes.
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                value.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if status != 0 {
            return None;
        }
        Some(
            String::from_utf16(&value[..len as usize / 2])
                .ok()?
                .trim_end_matches('\0')
                .trim()
                .to_owned(),
        )
    }

    pub(super) fn os() -> Option<String> {
        let key = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
        let product = registry(key, "ProductName")?;
        // Windows 11 retains the previous product name in some registry views.
        if product.starts_with("Windows 10 ")
            && registry(key, "CurrentBuildNumber")
                .and_then(|s| s.parse::<u32>().ok())
                .is_some_and(|build| build >= 22000)
        {
            return Some(product.replacen("Windows 10 ", "Windows 11 ", 1));
        }
        Some(product)
    }

    pub(super) fn model() -> Option<String> {
        registry(
            r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            "ProcessorNameString",
        )
    }

    pub(super) fn ticks() -> Option<(u64, u64)> {
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // SAFETY: Three distinct FILETIME outputs. Windows includes idle in kernel time.
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
            return None;
        }
        let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
        Some((ticks(idle), ticks(kernel) + ticks(user)))
    }

    pub(super) fn memory() -> Option<(u64, u64)> {
        let mut info = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: dwLength matches the writable MEMORYSTATUSEX supplied here.
        (unsafe { GlobalMemoryStatusEx(&mut info) } != 0)
            .then_some((info.ullTotalPhys, info.ullAvailPhys))
    }

    pub(super) fn uptime() -> Option<u64> {
        // SAFETY: GetTickCount64 has no preconditions.
        Some(unsafe { GetTickCount64() } / 1000)
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::fs;
    pub(super) fn os() -> Option<String> {
        let contents = fs::read_to_string("/etc/os-release").ok()?;
        let name = contents
            .lines()
            .find_map(|s| s.strip_prefix("PRETTY_NAME="))?;
        Some(name.trim_matches('"').to_owned())
    }

    pub(super) fn model() -> Option<String> {
        let contents = fs::read_to_string("/proc/cpuinfo").ok()?;
        contents
            .lines()
            .filter_map(|s| s.split_once(':'))
            .find(|(key, _)| matches!(key.trim(), "model name" | "Hardware" | "Processor"))
            .map(|(_, model)| model.to_owned())
    }

    pub(super) fn ticks() -> Option<(u64, u64)> {
        let stat = fs::read_to_string("/proc/stat").ok()?;
        // Count iowait as idle. Guest ticks are included in user/nice already.
        let cpu = stat.lines().next()?.strip_prefix("cpu ")?;
        let ticks = cpu
            .split_whitespace()
            .take(8)
            .map(str::parse::<u64>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        Some((ticks.get(3)? + ticks.get(4)?, ticks.iter().sum()))
    }

    pub(super) fn memory() -> Option<(u64, u64)> {
        let info = fs::read_to_string("/proc/meminfo").ok()?;
        let bytes = |name: &str| {
            let field = info.lines().find_map(|s| s.strip_prefix(name))?;
            field
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()?
                .checked_mul(1024)
        };
        Some((bytes("MemTotal:")?, bytes("MemAvailable:")?))
    }

    pub(super) fn uptime() -> Option<u64> {
        let data = fs::read_to_string("/proc/uptime").ok()?;
        data.split_once('.')?.0.parse().ok()
    }

    pub(super) fn temperature() -> Option<f64> {
        // Only a positively identified CPU thermal zone is meaningful here.
        fs::read_dir("/sys/class/thermal")
            .ok()?
            .flatten()
            .find_map(|zone| {
                if !zone.file_name().to_str()?.starts_with("thermal_zone") {
                    return None;
                }
                let kind = fs::read_to_string(zone.path().join("type")).ok()?;
                if !matches!(kind.trim(), "x86_pkg_temp" | "cpu-thermal" | "cpu_thermal") {
                    return None;
                }
                let temp = fs::read_to_string(zone.path().join("temp")).ok()?;
                let value = temp.trim().parse::<f64>().ok()? / 1000.0;
                (-50.0..=180.0).contains(&value).then_some(value)
            })
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{ffi::CStr, sync::OnceLock};

    // Keep one send right per process, not one new right for each sample.
    #[allow(deprecated)]
    fn host() -> libc::host_t {
        static PORT: OnceLock<libc::host_t> = OnceLock::new();
        // SAFETY: mach_host_self takes no arguments and returns the current host port.
        *PORT.get_or_init(|| unsafe { libc::mach_host_self() })
    }

    fn sysctl(key: &CStr, data: &mut [u8]) -> Option<usize> {
        let mut len = data.len();
        // SAFETY: NUL-terminated key, bounded result, no writes to kernel settings.
        let status = unsafe {
            libc::sysctlbyname(
                key.as_ptr(),
                data.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        (status == 0).then_some(len)
    }

    fn text(key: &CStr) -> Option<String> {
        let mut data = [0u8; 256];
        let len = sysctl(key, &mut data)?;
        Some(
            CStr::from_bytes_until_nul(&data[..len])
                .ok()?
                .to_string_lossy()
                .into_owned(),
        )
    }

    pub(super) fn os() -> Option<String> {
        text(c"kern.osproductversion").map(|v| format!("macOS {v}"))
    }

    pub(super) fn model() -> Option<String> {
        text(c"machdep.cpu.brand_string")
    }

    pub(super) fn ticks() -> Option<(u64, u64)> {
        let mut ticks = [0i32; libc::CPU_STATE_MAX as usize];
        let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
        // SAFETY: The HOST_CPU_LOAD_INFO result holds CPU_STATE_MAX 32-bit counters.
        if unsafe {
            libc::host_statistics(
                host(),
                libc::HOST_CPU_LOAD_INFO,
                ticks.as_mut_ptr(),
                &mut count,
            )
        } != 0
        {
            return None;
        }
        let values = ticks.map(|n| u64::from(n as u32));
        Some((values[libc::CPU_STATE_IDLE as usize], values.iter().sum()))
    }

    pub(super) fn memory() -> Option<(u64, u64)> {
        let mut bytes = [0; 8];
        if sysctl(c"hw.memsize", &mut bytes)? != 8 {
            return None;
        }
        let total = u64::from_ne_bytes(bytes);
        let mut count = libc::HOST_VM_INFO64_COUNT;
        // SAFETY: The structure contains integer fields only. The flavor/count
        // match its layout. Free + inactive pages approximate reclaimable RAM.
        unsafe {
            let mut vm: libc::vm_statistics64 = std::mem::zeroed();
            if libc::host_statistics64(
                host(),
                libc::HOST_VM_INFO64,
                std::ptr::addr_of_mut!(vm).cast(),
                &mut count,
            ) != 0
            {
                return None;
            }
            let page_size = u64::try_from(libc::sysconf(libc::_SC_PAGESIZE)).ok()?;
            let available = (u64::from(vm.free_count) + u64::from(vm.inactive_count)) * page_size;
            Some((total, available.min(total)))
        }
    }

    pub(super) fn uptime() -> Option<u64> {
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: Valid output timespec. Darwin's monotonic clock includes sleep.
        if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut now) } != 0 {
            return None;
        }
        u64::try_from(now.tv_sec).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_needs_a_valid_interval() {
        assert_eq!(usage((30, 100), (90, 180)), Some(25.0));
        assert_eq!(usage((0, 0), (0, 5)), Some(100.0));
        assert_eq!(usage((0, 0), (5, 5)), Some(0.0));
        assert_eq!(usage((1, 1), (1, 1)), None);
        assert_eq!(usage((1, 8), (0, 9)), None);
        assert_eq!(usage((3, 7), (6, 8)), None);
    }

    #[test]
    fn unavailable_is_correlated_and_does_not_invent_a_reading() {
        let id = json!(crate::adapter::uid());
        let frame = unavailable(id.clone());
        assert_eq!(frame["requestId"], id);
        assert!(frame["snapshot"].is_null());
        assert!(crate::wire::encode(&frame).is_ok());
        assert!(capacity(0, 0).is_none());
        assert!(capacity(100, 101).is_none());
        assert_eq!(label(Some("🖥".repeat(81)), "x64"), "x64");
    }

    #[test]
    fn local_probe_returns_bounded_device_metrics() {
        let id = json!(crate::adapter::uid());
        let frame = probe(id.clone());
        assert_eq!(frame["requestId"], id);
        assert_eq!(frame["type"], "deviceStatus");
        crate::wire::encode(&frame).unwrap();
        let sample = &frame["snapshot"];
        assert!(sample["cpu"]["cores"].as_u64().unwrap() > 0);
        if let Some(load) = sample["cpu"]["usage"].as_f64() {
            assert!((0.0..=100.0).contains(&load));
        }
        let current = &sample["memory"];
        assert!(current["totalBytes"].as_u64().unwrap() > 0);
        assert!(
            current["availableBytes"].as_u64().unwrap() <= current["totalBytes"].as_u64().unwrap()
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(sample["sampledAt"].as_str().unwrap()).is_ok()
        );
    }
}
