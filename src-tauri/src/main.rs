#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if debridrelay_lib::native_host::should_run_as_native_host() {
        debridrelay_lib::native_host::run_stdio_host();
        return;
    }
    debridrelay_lib::run();
}
