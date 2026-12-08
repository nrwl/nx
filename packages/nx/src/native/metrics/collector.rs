use anyhow::Result;
#[cfg(test)]
use crossbeam_channel::Receiver;
use crossbeam_channel::{Sender, unbounded};
use dashmap::{DashMap, DashSet};
use napi_derive::napi;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::Duration;
use sysinfo::{
    CpuRefreshKind, MemoryRefreshKind, Pid, ProcessRefreshKind, RefreshKind, System, UpdateKind,
};
use tracing::{error, trace};

use crate::native::metrics::types::{
    BatchRegistration, CollectorConfig, GroupInfo, GroupType, IndividualTaskRegistration, Metadata,
    MetricsUpdate, ProcessMetadata, ProcessMetrics, SystemInfo,
};
use crate::native::utils::time::current_timestamp_millis;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};

type ParentToChildrenMap = HashMap<i32, Vec<i32>>;

// Group ID constants
const MAIN_CLI_GROUP_ID: &str = "main_cli";
const MAIN_CLI_SUBPROCESSES_GROUP_ID: &str = "main_cli_subprocesses";
const DAEMON_GROUP_ID: &str = "daemon";
const DAEMON_SUBPROCESSES_GROUP_ID: &str = "daemon_subprocesses";

// Shutdown check interval for the collection thread
const SHUTDOWN_CHECK_INTERVAL_MS: u64 = 50;

/// Detect the effective CPU count, honoring container/cgroup limits when present.
/// On Linux, returns the minimum of:
/// - host CPU count
/// - `ceil(cpu.max quota / period)` from the calling process's actual cgroup
///   directory (v2 or v1, including the systemd `cpu,cpuacct` co-mount and
///   bind-mounted hierarchies — see `cgroup` module)
/// - `sched_getaffinity` (covers cpuset / taskset)
/// Matches the ceil-quota semantic used by HotSpot JVM, Go 1.25, .NET, and the
/// num_cpus crate. We bypass `std::thread::available_parallelism()` because
/// rust-lang/rust's implementation applies the cgroup quota with floor division
/// internally (`limit / period`) and would silently defeat the ceil for fractional
/// quotas (e.g. 1.5 cores → 1). See `library/std/src/sys/thread/unix.rs`.
///
/// On Windows, returns the minimum of:
/// - host CPU count
/// - `ceil(host_cpu_count × CpuRate / 10000)` from a `HARD_CAP` Job Object
///   rate (Docker `--cpus N` and equivalent — see `job_object` module)
/// - popcount of `GetProcessAffinityMask`, which the kernel intersects from
///   Job-imposed, manual `SetProcessAffinityMask`, and system affinity
///
/// On macOS, returns the host CPU count unchanged. macOS has no
/// container-style CPU enforcement primitives for native processes; container
/// runtimes on macOS run Linux VMs where the Linux path applies.
#[cfg(target_os = "linux")]
fn detect_effective_cpu_count(host_cpu_count: u32) -> u32 {
    let mut effective = host_cpu_count;

    if let Some(quota_cpus) = super::cgroup::read_cpu_quota_cores() {
        effective = effective.min(quota_cpus);
    }

    if let Some(affinity) = read_sched_affinity_count() {
        effective = effective.min(affinity);
    }

    effective.max(1)
}

/// Count the CPUs the calling process is allowed to run on via `sched_getaffinity`.
/// Returns `None` when the syscall fails or the resulting set is empty (matches
/// stdlib's defensive treatment of buggy old MIPS kernels).
#[cfg(target_os = "linux")]
fn read_sched_affinity_count() -> Option<u32> {
    // SAFETY: `cpu_set_t` is a POD bitmask; we zero-init it and pass its size to
    // a libc function that fills it. No aliasing, no lifetimes leaked.
    unsafe {
        let mut set: libc::cpu_set_t = std::mem::zeroed();
        if libc::sched_getaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &mut set) != 0 {
            return None;
        }
        let count = libc::CPU_COUNT(&set) as u32;
        if count == 0 { None } else { Some(count) }
    }
}

#[cfg(target_os = "windows")]
fn detect_effective_cpu_count(host_cpu_count: u32) -> u32 {
    let mut effective = host_cpu_count;
    if let Some(job_cpus) = super::job_object::read_job_cpu_quota_cores(host_cpu_count) {
        effective = effective.min(job_cpus);
    }
    if let Some(affinity) = super::job_object::read_process_affinity_cores(host_cpu_count) {
        effective = effective.min(affinity);
    }
    effective.max(1)
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn detect_effective_cpu_count(host_cpu_count: u32) -> u32 {
    host_cpu_count
}

/// Detect the effective memory limit in bytes, honoring container/cgroup limits.
/// On Linux, reads the cgroup `memory.max` (v2) or `memory.limit_in_bytes` (v1)
/// from the calling process's actual cgroup directory (with bind-mount handling),
/// falling back to host RAM when unlimited or absent.
///
/// On Windows, reads the Job Object's `ProcessMemoryLimit` / `JobMemoryLimit`
/// / `MaximumWorkingSetSize` (whichever are set in `LimitFlags`), takes the
/// minimum, and falls back to host RAM when no limits are set. Mirrors what
/// HotSpot and .NET CoreCLR do.
///
/// On macOS, returns host RAM unchanged. macOS has no container-style memory
/// enforcement primitives for native processes; container runtimes on macOS
/// run Linux VMs where the Linux path applies.
#[cfg(target_os = "linux")]
fn detect_effective_total_memory(host_total: u64) -> i64 {
    super::cgroup::read_memory_limit_bytes(host_total)
        .map(|b| b.min(host_total) as i64)
        .unwrap_or(host_total as i64)
}

#[cfg(target_os = "windows")]
fn detect_effective_total_memory(host_total: u64) -> i64 {
    super::job_object::read_job_memory_limit_bytes(host_total)
        .map(|b| b.min(host_total) as i64)
        .unwrap_or(host_total as i64)
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn detect_effective_total_memory(host_total: u64) -> i64 {
    host_total as i64
}

/// Result from collecting metrics while holding the system lock
struct MetricsCollectionResults {
    main_cli_processes: Vec<ProcessMetrics>,
    main_cli_metadata: HashMap<i32, ProcessMetadata>,
    main_cli_subproc_processes: Vec<ProcessMetrics>,
    main_cli_subproc_metadata: HashMap<i32, ProcessMetadata>,
    daemon_processes: Vec<ProcessMetrics>,
    daemon_metadata: HashMap<i32, ProcessMetadata>,
    task_processes: Vec<ProcessMetrics>,
    task_metadata: HashMap<i32, ProcessMetadata>,
    batch_processes: Vec<ProcessMetrics>,
    batch_metadata: HashMap<i32, ProcessMetadata>,
    daemon_pid_to_clear: Option<i32>,
}

/// Result from metrics collection containing all data needed for cleanup and notification
struct MetricsCollectionResult {
    /// Timestamp for the collection
    timestamp: i64,
    /// Combined metadata for groups and processes
    metadata: Metadata,
    /// Process metrics
    processes: Vec<ProcessMetrics>,
}

/// Subscriber state for tracking metadata delivery
pub(crate) struct SubscriberState {
    pub callback: Arc<ThreadsafeFunction<MetricsUpdate>>,
    pub needs_full_metadata: bool,
}

/// Handles the collection loop lifecycle in a dedicated thread
/// This struct owns all the shared state needed for metrics collection
struct CollectionRunner {
    // Control flags
    should_collect: Arc<AtomicBool>,
    is_collecting: Arc<AtomicBool>,

    // Process registries
    individual_tasks: Arc<DashMap<String, IndividualTaskRegistration>>,
    batches: Arc<DashMap<String, BatchRegistration>>,
    main_cli_pid: Arc<Mutex<Option<i32>>>,
    main_cli_subprocess_pids: Arc<DashMap<i32, Option<String>>>,
    daemon_pid: Arc<Mutex<Option<i32>>>,
    /// PIDs registered since last baseline refresh (lock-free concurrent set)
    pids_needing_baseline: Arc<DashSet<i32>>,

    // Collection infrastructure
    system: Arc<Mutex<System>>,
    config: CollectorConfig,
    process_metadata_map: Arc<DashMap<String, ProcessMetadata>>,
    /// Track which group IDs have been sent (for incremental updates)
    group_metadata_map: Arc<DashMap<String, GroupInfo>>,
    /// Channel to send collected metrics to the main collector thread
    metrics_tx: Sender<MetricsCollectionResult>,
}

impl CollectionRunner {
    fn new(
        collector: &ProcessMetricsCollector,
        metrics_tx: Sender<MetricsCollectionResult>,
    ) -> Self {
        Self {
            should_collect: Arc::clone(&collector.should_collect),
            is_collecting: Arc::clone(&collector.is_collecting),
            individual_tasks: Arc::clone(&collector.individual_tasks),
            batches: Arc::clone(&collector.batches),
            main_cli_pid: Arc::clone(&collector.main_cli_pid),
            main_cli_subprocess_pids: Arc::clone(&collector.main_cli_subprocess_pids),
            daemon_pid: Arc::clone(&collector.daemon_pid),
            pids_needing_baseline: Arc::clone(&collector.pids_needing_baseline),
            system: Arc::clone(&collector.system),
            config: collector.config.clone(),
            process_metadata_map: Arc::clone(&collector.process_metadata_map),
            group_metadata_map: Arc::clone(&collector.group_metadata_map),
            metrics_tx,
        }
    }

    /// Establish CPU baselines for all processes when there are processes needing a baseline.
    /// Uses bulk refresh to keep all process timing in sync (avoids per-PID refresh bug).
    /// Returns true if baseline was actually performed, false if skipped (nothing to baseline).
    fn run_baseline_if_needed(&self) -> bool {
        if self.pids_needing_baseline.is_empty() {
            return false;
        }

        trace!("New processes need baseline, running bulk CPU refresh");

        {
            let mut sys = self.system.lock();
            sys.refresh_processes_specifics(
                sysinfo::ProcessesToUpdate::All,
                false, // don't remove dead processes; collection handles cleanup
                ProcessRefreshKind::nothing().with_cpu(),
            );
        } // release system lock before clearing set

        // Clear the set: bulk refresh establishes baselines for all processes
        self.pids_needing_baseline.clear();
        trace!("Baseline refresh complete");
        true
    }

    /// Run the collection loop
    fn run(self) {
        let interval = Duration::from_millis(self.config.collection_interval_ms);
        // sysinfo's MINIMUM_CPU_UPDATE_INTERVAL + 50ms safety buffer
        let baseline_offset = sysinfo::MINIMUM_CPU_UPDATE_INTERVAL + Duration::from_millis(50);
        let post_collection_sleep = interval - baseline_offset;

        // First iteration: baseline if needed, then wait before first collection
        if self.should_collect.load(Ordering::Acquire) && self.run_baseline_if_needed() {
            // Sleep to allow CPU to be calculated correctly for the baselined processes
            self.sleep_with_early_exit(baseline_offset);
        }

        while self.should_collect.load(Ordering::Acquire) {
            // Collect current metrics and send to main collector thread
            self.collect_metrics()
                .inspect_err(|e| tracing::debug!("Metrics collection error: {}", e))
                .map(|result| self.send_metrics(result))
                .ok();

            // Sleep after collection, before baseline
            self.sleep_with_early_exit(post_collection_sleep);
            if !self.should_collect.load(Ordering::Acquire) {
                break;
            }

            self.run_baseline_if_needed();
            // Sleep until next collection (offset)
            self.sleep_with_early_exit(baseline_offset);
        }

        self.is_collecting.store(false, Ordering::Release);
    }

    /// Send collected metrics to the main collector thread via channel
    fn send_metrics(&self, result: MetricsCollectionResult) {
        if let Err(e) = self.metrics_tx.send(result) {
            error!(
                "Failed to send metrics to collector (listener disconnected): {}",
                e
            );
            // Stop collection since listener is dead/gone
            // This prevents infinite error logging
            self.should_collect.store(false, Ordering::Release);
        }
    }

    /// Sleep in small chunks for responsive shutdown
    /// This allows the thread to respond to shutdown signals within SHUTDOWN_CHECK_INTERVAL_MS
    /// instead of waiting for the full collection interval
    fn sleep_with_early_exit(&self, interval: Duration) {
        let wake_interval = Duration::from_millis(SHUTDOWN_CHECK_INTERVAL_MS);
        let sleep_iterations =
            (interval.as_millis() / SHUTDOWN_CHECK_INTERVAL_MS as u128).max(1) as usize;

        for _ in 0..sleep_iterations {
            if !self.should_collect.load(Ordering::Acquire) {
                break; // Exit early if shutdown requested
            }
            std::thread::sleep(wake_interval);
        }
    }

    /// Build a map of parent PIDs to their children PIDs
    fn build_parent_child_map(sys: &System) -> ParentToChildrenMap {
        let capacity = sys.processes().len();
        sys.processes()
            .iter()
            .filter_map(|(pid, process)| {
                // sysinfo marks Linux threads via `thread_kind`; skip them so we only track real child processes
                if process.thread_kind().is_some() {
                    return None;
                }
                process
                    .parent()
                    .map(|p| (p.as_u32() as i32, pid.as_u32() as i32))
            })
            .fold(
                std::collections::HashMap::with_capacity(capacity),
                |mut map, (parent, child)| {
                    map.entry(parent).or_insert_with(Vec::new).push(child);
                    map
                },
            )
    }

    /// Collect all PIDs in a process tree starting from a root PID
    fn collect_tree_pids_from_map(children_map: &ParentToChildrenMap, root_pid: i32) -> Vec<i32> {
        let mut all_pids = Vec::new();
        let mut to_process = vec![root_pid];

        while let Some(current_pid) = to_process.pop() {
            all_pids.push(current_pid);

            if let Some(children) = children_map.get(&current_pid) {
                to_process.extend(children);
            }
        }

        all_pids
    }

    /// Collect process metrics and metadata if not cached
    /// Single-pass collection that checks metadata cache to avoid unnecessary string allocations
    /// Returns (metrics, Some(metadata)) if process is new, (metrics, None) if cached
    /// Returns None if process no longer exists
    fn collect_process_info(
        &self,
        sys: &System,
        pid: i32,
        alias: Option<String>,
        group_id: &str,
        is_root: bool,
    ) -> Option<(ProcessMetrics, Option<ProcessMetadata>)> {
        let process = sys.process(Pid::from(pid as usize))?;

        // Always collect metrics
        let metrics = ProcessMetrics {
            pid,
            cpu: process.cpu_usage() as f64,
            memory: process.memory() as i64,
        };

        // Conditionally collect metadata only if not cached
        let metadata = if !self.process_metadata_map.contains_key(&pid.to_string()) {
            Some(ProcessMetadata {
                ppid: process.parent().map(|p| p.as_u32() as i32).unwrap_or(0),
                name: process.name().to_string_lossy().into_owned(),
                command: process
                    .cmd()
                    .iter()
                    .map(|s| s.to_string_lossy())
                    .collect::<Vec<_>>()
                    .join(" "),
                exe_path: process
                    .exe()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                cwd: process
                    .cwd()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                alias,
                group_id: group_id.to_string(),
                is_root,
            })
        } else {
            None
        };

        Some((metrics, metadata))
    }

    /// Collect metrics for the main CLI process only
    fn collect_main_cli_metrics(
        &self,
        sys: &System,
    ) -> (Vec<ProcessMetrics>, HashMap<i32, ProcessMetadata>) {
        let mut new_metadata = HashMap::new();
        let mut processes = Vec::new();

        // Read the PID while we have the system lock (caller holds it)
        if let Some(pid) = self.get_main_cli_pid()
            && let Some((main, metadata)) =
                self.collect_process_info(sys, pid, None, MAIN_CLI_GROUP_ID, true)
        {
            processes.push(main);
            if let Some(meta) = metadata {
                new_metadata.insert(pid, meta);
            }
        }

        (processes, new_metadata)
    }

    /// Get the main CLI process ID
    fn get_main_cli_pid(&self) -> Option<i32> {
        *self.main_cli_pid.lock()
    }

    /// Check if the main CLI process is registered
    fn is_main_cli_registered(&self) -> bool {
        self.main_cli_pid.lock().is_some()
    }

    /// Get the daemon process ID
    fn get_daemon_pid(&self) -> Option<i32> {
        *self.daemon_pid.lock()
    }

    /// Collect all metrics while holding system lock
    /// This centralizes all operations that require the system lock to be minimal
    fn refresh_and_collect_metrics(&self) -> MetricsCollectionResults {
        trace!("Acquiring system lock for process refresh");
        let mut sys = self.system.lock();
        trace!("System lock acquired, refreshing all processes");

        sys.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::All,
            true, // remove_dead_processes
            ProcessRefreshKind::nothing()
                .with_memory()
                .with_cpu()
                .with_exe(UpdateKind::OnlyIfNotSet)
                .with_cmd(UpdateKind::OnlyIfNotSet)
                .with_cwd(UpdateKind::OnlyIfNotSet),
        );
        trace!("Process refresh complete, building parent-child map");

        let children_map = Self::build_parent_child_map(&sys);

        // Remove dead processes to prevent stale metrics from terminated processes
        trace!("Cleaning up dead processes from registration maps");
        self.individual_tasks.retain(|_, task_reg| {
            task_reg
                .anchor_pids
                .iter()
                .any(|pid| sys.process(Pid::from(*pid as usize)).is_some())
        });
        self.batches.retain(|_, batch_reg| {
            sys.process(Pid::from(batch_reg.anchor_pid as usize))
                .is_some()
        });
        self.main_cli_subprocess_pids
            .retain(|pid, _| sys.process(Pid::from(*pid as usize)).is_some());
        trace!("Dead process cleanup complete");

        // Check if daemon process still exists (capture PID while holding system lock)
        trace!("Checking daemon process existence");
        let daemon_pid_to_clear = {
            let daemon_pid = self.daemon_pid.lock();
            (*daemon_pid).filter(|&pid| sys.process(Pid::from(pid as usize)).is_none())
        };

        // Collect metrics for all the processes while holding system lock
        trace!("Collecting metrics for all registered processes");
        let (main_cli_processes, main_cli_metadata) = self.collect_main_cli_metrics(&sys);
        let (main_cli_subproc_processes, main_cli_subproc_metadata) =
            self.collect_main_cli_subprocess_metrics(&sys, &children_map);
        let (daemon_processes, daemon_metadata) = self.collect_daemon_metrics(&sys, &children_map);
        let (task_processes, task_metadata) = self.collect_all_task_metrics(&sys, &children_map);
        let (batch_processes, batch_metadata) = self.collect_all_batch_metrics(&sys, &children_map);
        trace!("Metrics collection complete, releasing system lock");

        MetricsCollectionResults {
            main_cli_processes,
            main_cli_metadata,
            main_cli_subproc_processes,
            main_cli_subproc_metadata,
            daemon_processes,
            daemon_metadata,
            task_processes,
            task_metadata,
            batch_processes,
            batch_metadata,
            daemon_pid_to_clear,
        }
    }

    /// Collect metrics for a process tree rooted at root_pid
    /// Returns (processes, metadata) where processes are ordered with root first
    /// root_group_id: group ID for the root process
    /// children_group_id: group ID for child processes (None means use root_group_id)
    fn collect_tree_metrics(
        &self,
        sys: &System,
        children_map: &ParentToChildrenMap,
        root_pid: i32,
        root_group_id: &str,
        children_group_id: Option<&str>,
        get_alias: impl Fn(i32) -> Option<String>,
    ) -> (Vec<ProcessMetrics>, HashMap<i32, ProcessMetadata>) {
        let mut new_metadata = HashMap::new();
        let mut processes = Vec::new();

        let discovered_pids = Self::collect_tree_pids_from_map(children_map, root_pid);

        for pid in discovered_pids.into_iter() {
            let gid = if pid == root_pid {
                root_group_id
            } else {
                children_group_id.unwrap_or(root_group_id)
            };

            if let Some((metrics, metadata)) =
                self.collect_process_info(sys, pid, get_alias(pid), gid, pid == root_pid)
            {
                if let Some(meta) = metadata {
                    new_metadata.insert(pid, meta);
                }
                processes.push(metrics);
            }
        }

        (processes, new_metadata)
    }

    /// Collect metrics for main CLI subprocesses and their process trees
    fn collect_main_cli_subprocess_metrics(
        &self,
        sys: &System,
        children_map: &ParentToChildrenMap,
    ) -> (Vec<ProcessMetrics>, HashMap<i32, ProcessMetadata>) {
        let mut all_processes = Vec::new();
        let mut all_metadata = HashMap::new();

        // Only collect subprocesses if the main CLI is registered and subprocesses exist
        if self.is_main_cli_registered() && !self.main_cli_subprocess_pids.is_empty() {
            for entry in self.main_cli_subprocess_pids.iter() {
                let subprocess_pid = *entry.key();
                let alias = entry.value().clone();

                // Collect the subprocess and its entire process tree
                let (processes, metadata) = self.collect_tree_metrics(
                    sys,
                    children_map,
                    subprocess_pid,
                    MAIN_CLI_SUBPROCESSES_GROUP_ID,
                    None,
                    |pid| {
                        if pid == subprocess_pid {
                            alias.clone()
                        } else {
                            None
                        }
                    },
                );

                all_processes.extend(processes);
                all_metadata.extend(metadata);
            }
        }

        (all_processes, all_metadata)
    }

    /// Collect metrics for the daemon process and its entire process tree
    /// Separates daemon root from subprocesses using distinct group IDs
    fn collect_daemon_metrics(
        &self,
        sys: &System,
        children_map: &ParentToChildrenMap,
    ) -> (Vec<ProcessMetrics>, HashMap<i32, ProcessMetadata>) {
        // Read daemon PID early to avoid holding system lock while acquiring daemon_pid lock
        if let Some(pid) = self.get_daemon_pid() {
            // Collect with daemon as root and subprocesses in a separate group
            self.collect_tree_metrics(
                sys,
                children_map,
                pid,
                DAEMON_GROUP_ID,
                Some(DAEMON_SUBPROCESSES_GROUP_ID),
                |_| None,
            )
        } else {
            (Vec::new(), HashMap::new())
        }
    }

    /// Collect metrics for all registered individual tasks
    /// Tasks can have multiple anchor PIDs; collects union of all discovered processes
    fn collect_all_task_metrics(
        &self,
        sys: &System,
        children_map: &ParentToChildrenMap,
    ) -> (Vec<ProcessMetrics>, HashMap<i32, ProcessMetadata>) {
        let mut tasks = Vec::new();
        let mut new_metadata = HashMap::new();

        for entry in self.individual_tasks.iter() {
            let task_reg = entry.value();
            let group_id = &task_reg.task_id;

            // Collect from ALL anchor PIDs for this task
            let mut all_pids = HashSet::new();
            for anchor_pid in &task_reg.anchor_pids {
                let tree_pids = Self::collect_tree_pids_from_map(children_map, *anchor_pid);
                all_pids.extend(tree_pids); // HashSet automatically deduplicates
            }

            // Convert PIDs to metrics
            // The first anchor PID is the root
            let anchor_pids_vec: Vec<i32> = task_reg.anchor_pids.iter().copied().collect();
            for pid in all_pids {
                let is_anchor = anchor_pids_vec.contains(&pid);
                if let Some((metrics, metadata)) =
                    self.collect_process_info(sys, pid, None, group_id, is_anchor)
                {
                    if let Some(meta) = metadata {
                        new_metadata.insert(pid, meta);
                    }
                    tasks.push(metrics);
                }
            }
        }

        (tasks, new_metadata)
    }

    /// Collect metrics for all registered batches
    /// Batches have a single anchor PID shared by multiple tasks
    fn collect_all_batch_metrics(
        &self,
        sys: &System,
        children_map: &ParentToChildrenMap,
    ) -> (Vec<ProcessMetrics>, HashMap<i32, ProcessMetadata>) {
        let mut batches_metrics = Vec::new();
        let mut new_metadata = HashMap::new();

        for entry in self.batches.iter() {
            let batch_reg = entry.value();
            let group_id = &batch_reg.batch_id;

            let discovered_pids =
                Self::collect_tree_pids_from_map(children_map, batch_reg.anchor_pid);
            let batch_anchor_pid = batch_reg.anchor_pid;

            for pid in discovered_pids {
                if let Some((metrics, metadata)) = self.collect_process_info(
                    sys,
                    pid,
                    None,
                    group_id,
                    pid == batch_anchor_pid, // Anchor PID is root
                ) {
                    if let Some(meta) = metadata {
                        new_metadata.insert(pid, meta);
                    }
                    batches_metrics.push(metrics);
                }
            }
        }

        (batches_metrics, new_metadata)
    }

    /// Create only NEW groups based on current registrations
    /// Returns only groups that haven't been sent before
    /// Also cleans up group IDs for tasks/batches that no longer exist
    /// Add a group to the new groups map if it's live and new
    fn maybe_add_group(
        new_groups: &mut HashMap<String, GroupInfo>,
        group_metadata_map: &DashMap<String, GroupInfo>,
        live_group_ids: &HashSet<String>,
        group_info: GroupInfo,
    ) {
        if live_group_ids.contains(&group_info.id)
            && !group_metadata_map.contains_key(&group_info.id)
        {
            new_groups.insert(group_info.id.clone(), group_info);
        }
    }

    fn create_new_group_info(&self) -> HashMap<String, GroupInfo> {
        // Build set of currently live groups
        let mut live_group_ids = HashSet::new();

        // Acquire locks once to minimize contention
        let main_cli_pid = self.main_cli_pid.lock();
        let daemon_pid = self.daemon_pid.lock();

        if main_cli_pid.is_some() {
            live_group_ids.insert(MAIN_CLI_GROUP_ID.to_string());
        }
        // Add main_cli_subprocesses group if subprocesses exist and main CLI is registered
        if main_cli_pid.is_some() && !self.main_cli_subprocess_pids.is_empty() {
            live_group_ids.insert(MAIN_CLI_SUBPROCESSES_GROUP_ID.to_string());
        }
        if daemon_pid.is_some() {
            live_group_ids.insert(DAEMON_GROUP_ID.to_string());
            // Also add daemon subprocesses group if daemon is registered
            live_group_ids.insert(DAEMON_SUBPROCESSES_GROUP_ID.to_string());
        }
        drop(main_cli_pid);
        drop(daemon_pid);

        for entry in self.individual_tasks.iter() {
            live_group_ids.insert(entry.key().clone());
        }
        for entry in self.batches.iter() {
            live_group_ids.insert(entry.key().clone());
        }

        // Clean up group IDs for tasks/batches that no longer exist
        self.group_metadata_map
            .retain(|group_id, _| live_group_ids.contains(group_id));

        let mut new_groups = HashMap::new();

        // Add standard groups if registered and new
        Self::maybe_add_group(
            &mut new_groups,
            &self.group_metadata_map,
            &live_group_ids,
            GroupInfo {
                group_type: GroupType::MainCLI,
                display_name: "Nx CLI".to_string(),
                id: MAIN_CLI_GROUP_ID.to_string(),
                task_ids: None,
            },
        );

        Self::maybe_add_group(
            &mut new_groups,
            &self.group_metadata_map,
            &live_group_ids,
            GroupInfo {
                group_type: GroupType::MainCliSubprocesses,
                display_name: "Nx CLI Subprocesses".to_string(),
                id: MAIN_CLI_SUBPROCESSES_GROUP_ID.to_string(),
                task_ids: None,
            },
        );

        Self::maybe_add_group(
            &mut new_groups,
            &self.group_metadata_map,
            &live_group_ids,
            GroupInfo {
                group_type: GroupType::Daemon,
                display_name: "Nx Daemon".to_string(),
                id: DAEMON_GROUP_ID.to_string(),
                task_ids: None,
            },
        );

        Self::maybe_add_group(
            &mut new_groups,
            &self.group_metadata_map,
            &live_group_ids,
            GroupInfo {
                group_type: GroupType::DaemonSubprocesses,
                display_name: "Nx Daemon Subprocesses".to_string(),
                id: DAEMON_SUBPROCESSES_GROUP_ID.to_string(),
                task_ids: None,
            },
        );

        // Add groups for all NEW registered tasks
        for entry in self.individual_tasks.iter() {
            let task_id = entry.key().clone();
            Self::maybe_add_group(
                &mut new_groups,
                &self.group_metadata_map,
                &live_group_ids,
                GroupInfo {
                    group_type: GroupType::Task,
                    display_name: task_id.clone(),
                    id: task_id.clone(),
                    task_ids: None,
                },
            );
        }

        // Add groups for all NEW registered batches
        for entry in self.batches.iter() {
            let batch_id = entry.key().clone();
            let batch_reg = entry.value();
            Self::maybe_add_group(
                &mut new_groups,
                &self.group_metadata_map,
                &live_group_ids,
                GroupInfo {
                    group_type: GroupType::Batch,
                    display_name: batch_id.clone(),
                    id: batch_id.clone(),
                    task_ids: Some(batch_reg.task_ids.as_ref().to_vec()),
                },
            );
        }

        new_groups
    }

    /// Discover all current processes and collect their metrics
    fn collect_metrics(&self) -> Result<MetricsCollectionResult, Box<dyn std::error::Error>> {
        trace!("Starting metrics collection cycle");
        // Capture timestamp FIRST for accuracy
        let timestamp = current_timestamp_millis();

        let MetricsCollectionResults {
            main_cli_processes,
            main_cli_metadata,
            main_cli_subproc_processes,
            main_cli_subproc_metadata,
            daemon_processes,
            daemon_metadata,
            task_processes,
            task_metadata,
            batch_processes,
            batch_metadata,
            daemon_pid_to_clear,
        } = self.refresh_and_collect_metrics();

        // Collection's bulk refresh established CPU baselines for all processes,
        // so clear the tracking set to avoid redundant baseline refreshes
        self.pids_needing_baseline.clear();

        // Now that system lock is released, clear daemon PID if needed
        // This avoids holding system lock while acquiring daemon_pid lock
        if let Some(_pid) = daemon_pid_to_clear {
            trace!("Clearing stale daemon PID after system lock release");
            let mut daemon_pid = self.daemon_pid.lock();
            // Double-check in case something changed while we waited for the lock
            if let Some(current_pid) = *daemon_pid
                && current_pid == _pid
            {
                *daemon_pid = None;
            }
        }

        // Accumulate metadata from all collection sources
        let mut new_metadata = main_cli_metadata;
        new_metadata.extend(main_cli_subproc_metadata);
        new_metadata.extend(daemon_metadata);
        new_metadata.extend(task_metadata);
        new_metadata.extend(batch_metadata);

        // Flatten processes from all sources
        let mut processes = Vec::with_capacity(
            main_cli_processes.len()
                + main_cli_subproc_processes.len()
                + daemon_processes.len()
                + task_processes.len()
                + batch_processes.len(),
        );
        processes.extend(main_cli_processes);
        processes.extend(main_cli_subproc_processes);
        processes.extend(daemon_processes);
        processes.extend(task_processes);
        processes.extend(batch_processes);

        // Derive live PIDs from the collected processes for cleanup
        let live_pids: HashSet<String> = processes.iter().map(|p| p.pid.to_string()).collect();

        // Clean up dead process which are no longer alive
        self.process_metadata_map
            .retain(|pid, _| live_pids.contains(pid));

        // Convert i32 keys to strings and insert into DashMap in one pass
        let process_metadata_str: HashMap<String, ProcessMetadata> = new_metadata
            .into_iter()
            .map(|(pid, meta)| {
                let str_pid = pid.to_string();
                self.process_metadata_map
                    .insert(str_pid.clone(), meta.clone());
                (str_pid, meta)
            })
            .collect();

        // Create only NEW groups and insert into DashMap
        trace!("Creating new group info");
        let new_groups = self.create_new_group_info();
        trace!("Created {} new groups", new_groups.len());

        for (group_id, group_info) in &new_groups {
            self.group_metadata_map
                .insert(group_id.clone(), group_info.clone());
        }
        trace!("Inserted groups into metadata map");

        let metadata = Metadata {
            groups: new_groups,
            processes: process_metadata_str,
        };

        trace!(
            "Metrics collection complete: {} processes collected",
            processes.len()
        );
        Ok(MetricsCollectionResult {
            timestamp,
            processes,
            metadata,
        })
    }
}

/// High-performance metrics collector for Nx tasks
/// Thread-safe and designed for minimal overhead. One per process: see
/// `process_metrics`.
pub struct ProcessMetricsCollector {
    /// Configuration for the collector
    config: CollectorConfig,
    /// Individual tasks with one or more anchor processes
    individual_tasks: Arc<DashMap<String, IndividualTaskRegistration>>,
    /// Batch executions with multiple tasks sharing a worker
    batches: Arc<DashMap<String, BatchRegistration>>,
    /// Main CLI process PID (set once at initialization, uses Mutex for &self methods)
    main_cli_pid: Arc<Mutex<Option<i32>>>,
    /// Main CLI subprocess PIDs and aliases (e.g., plugin workers when daemon is not used)
    main_cli_subprocess_pids: Arc<DashMap<i32, Option<String>>>,
    /// Daemon process PID (can be updated when daemon connects)
    daemon_pid: Arc<Mutex<Option<i32>>>,
    /// PIDs registered since last baseline refresh (lock-free concurrent set)
    pids_needing_baseline: Arc<DashSet<i32>>,
    /// Cached CPU core count (set once at initialization)
    cpu_cores: u32,
    /// Cached total memory in bytes (set once at initialization)
    total_memory: i64,
    /// System info instance (shared for process querying)
    system: Arc<Mutex<System>>,
    /// Subscribers for metrics events (thread-safe)
    subscribers: Arc<Mutex<Vec<SubscriberState>>>,
    /// Metadata for all discovered processes (shared with collection thread)
    process_metadata_map: Arc<DashMap<String, ProcessMetadata>>,
    /// Track which group IDs have been sent (for incremental updates, shared with collection thread)
    group_metadata_map: Arc<DashMap<String, GroupInfo>>,
    /// Collection thread state
    collection_thread: Mutex<Option<JoinHandle<()>>>,
    /// Listener thread that receives metrics and notifies subscribers
    listener_thread: Mutex<Option<JoinHandle<()>>>,
    /// Atomic flag to control collection thread
    should_collect: Arc<AtomicBool>,
    /// Atomic flag to indicate if collection is running
    is_collecting: Arc<AtomicBool>,
}

#[derive(Clone)]
pub struct TaskProcessRegistrar {
    individual_tasks: Arc<DashMap<String, IndividualTaskRegistration>>,
    batches: Arc<DashMap<String, BatchRegistration>>,
    pids_needing_baseline: Arc<DashSet<i32>>,
}

impl std::fmt::Debug for TaskProcessRegistrar {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TaskProcessRegistrar")
    }
}

impl TaskProcessRegistrar {
    pub fn register_task_process(&self, task_id: String, pid: i32) {
        trace!("Registering task process: task_id={}, pid={}", task_id, pid);
        self.individual_tasks
            .entry(task_id.clone())
            .or_insert_with(|| IndividualTaskRegistration::new(task_id.clone()))
            .anchor_pids
            .insert(pid);
        // Track that this PID needs a baseline for accurate first CPU reading
        self.pids_needing_baseline.insert(pid);
        trace!("Task process registered: task_id={}, pid={}", task_id, pid);
    }

    pub fn register_batch(&self, batch_id: String, task_ids: Vec<String>, pid: i32) {
        trace!(
            "Registering batch: batch_id={}, task_count={}, pid={}",
            batch_id,
            task_ids.len(),
            pid
        );
        self.batches.insert(
            batch_id.clone(),
            BatchRegistration::new(batch_id.clone(), task_ids, pid),
        );
        // Track that this PID needs a baseline for accurate first CPU reading
        self.pids_needing_baseline.insert(pid);
        trace!("Batch registered: batch_id={}, pid={}", batch_id, pid);
    }
}

impl ProcessMetricsCollector {
    /// Create a new ProcessMetricsCollector with default configuration
    fn new() -> Self {
        Self::with_config(CollectorConfig::default())
    }

    /// Create a new ProcessMetricsCollector with custom configuration
    fn with_config(config: CollectorConfig) -> Self {
        // Use targeted refresh instead of new_all() to avoid loading unnecessary data
        // (disks, networks, components, users). Processes are not loaded here: that
        // enumeration costs ~10ms, and a CLI that only registers pids never collects.
        // Registering a pid queues it for a baseline, which the collection thread
        // takes before its first cycle.
        let sys = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(CpuRefreshKind::nothing())
                .with_memory(MemoryRefreshKind::nothing().with_ram()),
        );
        let host_cpu_count = sys.cpus().len() as u32;
        let cpu_cores = detect_effective_cpu_count(host_cpu_count);
        let total_memory = detect_effective_total_memory(sys.total_memory());

        Self {
            config,
            individual_tasks: Arc::new(DashMap::new()),
            batches: Arc::new(DashMap::new()),
            main_cli_pid: Arc::new(Mutex::new(None)),
            main_cli_subprocess_pids: Arc::new(DashMap::new()),
            daemon_pid: Arc::new(Mutex::new(None)),
            pids_needing_baseline: Arc::new(DashSet::new()),
            cpu_cores,
            total_memory,
            system: Arc::new(Mutex::new(sys)),
            subscribers: Arc::new(Mutex::new(Vec::new())),
            process_metadata_map: Arc::new(DashMap::new()),
            group_metadata_map: Arc::new(DashMap::new()),
            collection_thread: Mutex::new(None),
            listener_thread: Mutex::new(None),
            should_collect: Arc::new(AtomicBool::new(false)),
            is_collecting: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Start metrics collection
    /// Idempotent - safe to call multiple times
    pub fn start_collection(&self) -> anyhow::Result<()> {
        // Atomically check if collection is not running and start it
        // If already running, this is a no-op (idempotent behavior)
        if self
            .is_collecting
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            // Already started - this is fine, just return success (idempotent)
            return Ok(());
        }

        self.should_collect.store(true, Ordering::Release);

        // Create unbounded channel for metrics communication
        // Unbounded ensures collection never blocks on sending metrics
        // Memory growth is self-limiting: if listener falls behind for many seconds,
        // the system likely has bigger problems than buffered metrics
        let (tx, rx) = unbounded::<MetricsCollectionResult>();

        // Create the collection runner with channel sender
        let runner = CollectionRunner::new(self, tx);

        // Spawn the collection thread
        let collection_thread = std::thread::Builder::new()
            .name("nx-metrics-collector".to_string())
            .spawn(move || runner.run())
            .map_err(|e| {
                // Failed to spawn thread - reset flag so future attempts can try again
                self.is_collecting.store(false, Ordering::Release);
                self.should_collect.store(false, Ordering::Release);
                error!("Failed to start metrics collection: {}", e);
                anyhow::anyhow!("Failed to start collection: {}", e)
            })?;

        // Store collection thread immediately so we can clean up if listener spawn fails
        *self.collection_thread.lock() = Some(collection_thread);

        // Spawn listener thread to receive metrics and notify subscribers
        let subscribers = Arc::clone(&self.subscribers);
        let process_metadata_map = Arc::clone(&self.process_metadata_map);
        let group_metadata_map = Arc::clone(&self.group_metadata_map);

        let listener_thread = std::thread::Builder::new()
            .name("nx-metrics-listener".to_string())
            .spawn(move || {
                // Receive metrics and notify subscribers
                while let Ok(result) = rx.recv() {
                    Self::notify_subscribers(
                        &subscribers,
                        &process_metadata_map,
                        &group_metadata_map,
                        result,
                    );
                }
            })
            .map_err(|e| {
                // Failed to spawn listener - clean up collection thread
                self.should_collect.store(false, Ordering::Release);

                // Wait for collection thread to stop gracefully
                if let Some(thread) = self.collection_thread.lock().take()
                    && let Err(join_err) = thread.join()
                {
                    error!("Collection thread panicked during cleanup: {:?}", join_err);
                }

                self.is_collecting.store(false, Ordering::Release);
                error!("Failed to start metrics listener: {}", e);
                anyhow::anyhow!("Failed to start listener: {}", e)
            })?;

        *self.listener_thread.lock() = Some(listener_thread);

        Ok(())
    }

    /// Notify all subscribers with the collected metrics
    /// This is called by the listener thread
    fn notify_subscribers(
        subscribers: &Arc<Mutex<Vec<SubscriberState>>>,
        process_metadata_map: &Arc<DashMap<String, ProcessMetadata>>,
        group_metadata_map: &Arc<DashMap<String, GroupInfo>>,
        result: MetricsCollectionResult,
    ) {
        let timestamp = result.timestamp;
        let processes = result.processes;

        // Check if any subscriber needs full metadata (before taking lock for long time)
        let any_needs_full = subscribers.lock().iter().any(|s| s.needs_full_metadata);

        // Build full metadata outside lock to avoid blocking subscription additions
        let full_metadata = if any_needs_full {
            Some(Metadata {
                groups: group_metadata_map
                    .iter()
                    .map(|entry| (entry.key().to_string(), entry.value().clone()))
                    .collect::<HashMap<_, _>>(),
                processes: process_metadata_map
                    .iter()
                    .map(|entry| (entry.key().to_string(), entry.value().clone()))
                    .collect::<HashMap<_, _>>(),
            })
        } else {
            None
        };

        // Build notifications inside lock, then release before calling JS
        let notifications = {
            let mut subscribers = subscribers.lock();

            // Build notification list
            subscribers
                .iter_mut()
                .enumerate()
                .map(|(idx, state)| {
                    // Use full metadata if needed, otherwise use collected metadata
                    let metadata = if state.needs_full_metadata {
                        state.needs_full_metadata = false;
                        full_metadata.clone().unwrap()
                    } else {
                        result.metadata.clone()
                    };

                    let update = MetricsUpdate {
                        timestamp,
                        processes: processes.clone(), // Clone Vec - ProcessMetrics is Copy so relatively efficient
                        metadata,
                    };

                    // Clone ThreadsafeFunction (cheap - internally Arc-based)
                    (idx, state.callback.clone(), update)
                })
                .collect::<Vec<_>>()
        }; // Lock released here!

        // Notify subscribers and track which ones failed
        let mut failed_indices = Vec::new();
        for (idx, callback, update) in notifications {
            let status = callback.call(Ok(update), ThreadsafeFunctionCallMode::NonBlocking);
            if !matches!(status, napi::Status::Ok) {
                tracing::debug!("Failed to notify subscriber at index {}: {:?}", idx, status);
                failed_indices.push(idx);
            }
        }

        // Clean up failed subscribers (they're dead/closed)
        if !failed_indices.is_empty() {
            let mut subscribers = subscribers.lock();
            // Remove in reverse order to maintain valid indices
            failed_indices.sort_unstable();
            for &idx in failed_indices.iter().rev() {
                if idx < subscribers.len() {
                    subscribers.remove(idx);
                    tracing::info!("Removed dead subscriber at index {}", idx);
                }
            }
        }
    }

    /// Stop metrics collection
    /// Returns true if collection was stopped, false if not running
    pub fn stop_collection(&self) -> anyhow::Result<bool> {
        if !self.is_collecting.load(Ordering::Acquire) {
            return Ok(false);
        }

        // Signal the collection thread to stop
        self.should_collect.store(false, Ordering::Release);

        // Wait for the collection thread to finish
        // When it drops, the channel sender is dropped, signaling the listener to stop
        if let Some(thread) = self.collection_thread.lock().take()
            && let Err(e) = thread.join()
        {
            error!("Collection thread panicked: {:?}", e);
        }

        // Wait for the listener thread to finish
        if let Some(thread) = self.listener_thread.lock().take()
            && let Err(e) = thread.join()
        {
            error!("Listener thread panicked: {:?}", e);
        }

        self.is_collecting.store(false, Ordering::Release);
        Ok(true)
    }

    /// Check if collection is currently running
    pub fn is_collecting(&self) -> bool {
        self.is_collecting.load(Ordering::Acquire)
    }

    /// Get system information (CPU cores and total memory)
    /// This is separate from the collection interval and meant to be called imperatively
    pub fn get_system_info(&self) -> SystemInfo {
        SystemInfo {
            cpu_cores: self.cpu_cores,
            total_memory: self.total_memory,
        }
    }

    /// Register the main CLI process for metrics collection
    pub fn register_main_cli_process(&self, pid: i32) {
        trace!("Registering main CLI process: pid={}", pid);
        *self.main_cli_pid.lock() = Some(pid);
        // Track that this PID needs a baseline for accurate first CPU reading
        self.pids_needing_baseline.insert(pid);
        trace!("Main CLI process registered: pid={}", pid);
    }

    /// Register a subprocess of the main CLI for metrics collection
    pub fn register_main_cli_subprocess(&self, pid: i32, alias: Option<String>) {
        trace!(
            "Registering main CLI subprocess: pid={}, alias={:?}",
            pid, alias
        );
        self.main_cli_subprocess_pids.insert(pid, alias);
        // Track that this PID needs a baseline for accurate first CPU reading
        self.pids_needing_baseline.insert(pid);
        trace!("Main CLI subprocess registered: pid={}", pid);
    }

    /// Register the daemon process for metrics collection
    pub fn register_daemon_process(&self, pid: i32) {
        let mut daemon_pid = self.daemon_pid.lock();
        *daemon_pid = Some(pid);
        // Track that this PID needs a baseline for accurate first CPU reading
        self.pids_needing_baseline.insert(pid);
    }

    /// Register a process for a specific task
    /// Automatically creates the task if it doesn't exist
    pub fn register_task_process(&self, task_id: String, pid: i32) {
        self.task_process_registrar()
            .register_task_process(task_id, pid);
    }

    /// Registers task processes from another thread, as `registerTaskProcess` does
    pub(crate) fn task_process_registrar(&self) -> TaskProcessRegistrar {
        TaskProcessRegistrar {
            individual_tasks: Arc::clone(&self.individual_tasks),
            batches: Arc::clone(&self.batches),
            pids_needing_baseline: Arc::clone(&self.pids_needing_baseline),
        }
    }

    /// Register a batch with multiple tasks sharing a worker
    pub fn register_batch(&self, batch_id: String, task_ids: Vec<String>, pid: i32) {
        self.task_process_registrar()
            .register_batch(batch_id, task_ids, pid);
    }

    /// Subscribe to push-based metrics notifications from TypeScript
    pub fn subscribe(&self, callback: ThreadsafeFunction<MetricsUpdate>) -> anyhow::Result<()> {
        // Store callback for future updates
        // The subscriber will receive full metadata on first update via needs_full_metadata flag
        let mut subscribers = self.subscribers.lock();
        subscribers.push(SubscriberState {
            callback: Arc::new(callback),
            needs_full_metadata: true,
        });

        Ok(())
    }
}

impl Drop for ProcessMetricsCollector {
    fn drop(&mut self) {
        // Ensure collection is stopped when dropping (RAII pattern)
        if self.is_collecting.load(Ordering::Acquire)
            && let Err(e) = self.stop_collection()
        {
            error!(
                "Failed to stop collection during ProcessMetricsCollector drop: {}",
                e
            );
        }
    }
}

static PROCESS_METRICS: OnceLock<ProcessMetricsCollector> = OnceLock::new();

/// This process's collector, which registers the process as the CLI
pub(crate) fn process_metrics() -> &'static ProcessMetricsCollector {
    PROCESS_METRICS.get_or_init(|| {
        let collector = ProcessMetricsCollector::new();
        collector.register_main_cli_process(std::process::id() as i32);
        collector
    })
}

/// Idempotent
#[napi]
pub fn start_process_metrics_collection() -> Result<()> {
    process_metrics().start_collection()
}

/// Returns false if collection was not running
#[napi]
pub fn stop_process_metrics_collection() -> Result<bool> {
    process_metrics().stop_collection()
}

#[napi(ts_args_type = "callback: (err: Error | null, event: MetricsUpdate) => void")]
pub fn subscribe_to_process_metrics(callback: ThreadsafeFunction<MetricsUpdate>) -> Result<()> {
    process_metrics().subscribe(callback)
}

/// CPU cores and total memory, as the collector sees them
#[napi]
pub fn get_process_metrics_system_info() -> SystemInfo {
    process_metrics().get_system_info()
}

/// A subprocess of the CLI, such as a plugin worker
#[napi]
pub fn register_main_cli_subprocess(pid: i32, alias: Option<String>) {
    process_metrics().register_main_cli_subprocess(pid, alias);
}

#[napi]
pub fn register_daemon_process(pid: i32) {
    process_metrics().register_daemon_process(pid);
}

/// Creates the task if it is new
#[napi]
pub fn register_task_process(task_id: String, pid: i32) {
    process_metrics().register_task_process(task_id, pid);
}

/// A batch whose tasks share one worker
#[napi]
pub fn register_batch(batch_id: String, task_ids: Vec<String>, pid: i32) {
    process_metrics().register_batch(batch_id, task_ids, pid);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn detect_effective_cpu_count_clamps_to_host() {
        // Host count is the upper bound when no quota detected;
        // sched_getaffinity may further reduce it (cpuset),
        // but never increase it.
        let host = 8;
        let detected = detect_effective_cpu_count(host);
        assert!(detected >= 1);
        assert!(detected <= host);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn read_sched_affinity_returns_some_in_normal_environments() {
        // We don't assert a specific count (it depends on the test runner's
        // environment), but a real Linux process should always be allowed on at
        // least one CPU.
        let count = read_sched_affinity_count();
        assert!(count.is_some_and(|c| c >= 1));
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    #[test]
    fn detect_effective_cpu_count_passthrough_on_unsupported_os() {
        assert_eq!(detect_effective_cpu_count(16), 16);
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    #[test]
    fn detect_effective_total_memory_passthrough_on_unsupported_os() {
        let host = 12u64 * 1024 * 1024 * 1024;
        assert_eq!(detect_effective_total_memory(host), host as i64);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn detect_effective_cpu_count_clamps_to_host_on_windows() {
        // Windows path may min with Job Object limits; never returns more
        // than host or less than 1.
        let host = 8;
        let detected = detect_effective_cpu_count(host);
        assert!(detected >= 1);
        assert!(detected <= host);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn detect_effective_total_memory_clamps_to_host_on_windows() {
        // Windows path returns host RAM when no Job memory limit is set, or
        // the limit when it is — but never more than host.
        let host = 12u64 * 1024 * 1024 * 1024;
        let detected = detect_effective_total_memory(host);
        assert!(detected >= 0);
        assert!(detected as u64 <= host);
    }

    // Helper to create a test CollectionRunner without NAPI dependencies
    fn create_test_runner() -> (CollectionRunner, Receiver<MetricsCollectionResult>) {
        let (tx, rx) = unbounded::<MetricsCollectionResult>();

        let runner = CollectionRunner {
            should_collect: Arc::new(AtomicBool::new(false)),
            is_collecting: Arc::new(AtomicBool::new(false)),
            individual_tasks: Arc::new(DashMap::new()),
            batches: Arc::new(DashMap::new()),
            main_cli_pid: Arc::new(Mutex::new(None)),
            main_cli_subprocess_pids: Arc::new(DashMap::new()),
            daemon_pid: Arc::new(Mutex::new(None)),
            pids_needing_baseline: Arc::new(DashSet::new()),
            system: Arc::new(Mutex::new(System::new())),
            config: CollectorConfig::default(),
            process_metadata_map: Arc::new(DashMap::new()),
            group_metadata_map: Arc::new(DashMap::new()),
            metrics_tx: tx,
        };

        (runner, rx)
    }

    #[test]
    fn test_create_new_group_info_with_no_registrations() {
        let (runner, _rx) = create_test_runner();
        let groups = runner.create_new_group_info();

        // No registrations should mean no groups
        assert_eq!(groups.len(), 0);
    }

    #[test]
    fn test_create_new_group_info_with_main_cli() {
        let (runner, _rx) = create_test_runner();
        *runner.main_cli_pid.lock() = Some(12345);

        let groups = runner.create_new_group_info();

        assert_eq!(groups.len(), 1);
        assert!(groups.contains_key(MAIN_CLI_GROUP_ID));
        assert_eq!(groups[MAIN_CLI_GROUP_ID].group_type, GroupType::MainCLI);
    }

    #[test]
    fn test_create_new_group_info_with_daemon() {
        let (runner, _rx) = create_test_runner();
        *runner.daemon_pid.lock() = Some(67890);

        let groups = runner.create_new_group_info();

        assert_eq!(groups.len(), 2);
        assert!(groups.contains_key(DAEMON_GROUP_ID));
        assert_eq!(groups[DAEMON_GROUP_ID].group_type, GroupType::Daemon);
        assert!(groups.contains_key(DAEMON_SUBPROCESSES_GROUP_ID));
        assert_eq!(
            groups[DAEMON_SUBPROCESSES_GROUP_ID].group_type,
            GroupType::DaemonSubprocesses
        );
    }

    #[test]
    fn test_create_new_group_info_with_task() {
        let (runner, _rx) = create_test_runner();
        let task_id = "my-app:build".to_string();
        runner.individual_tasks.insert(
            task_id.clone(),
            IndividualTaskRegistration {
                task_id: task_id.clone(),
                anchor_pids: HashSet::from([11111]),
            },
        );

        let groups = runner.create_new_group_info();

        assert_eq!(groups.len(), 1);
        assert!(groups.contains_key(&task_id));
        assert_eq!(groups[&task_id].group_type, GroupType::Task);
    }

    #[test]
    fn test_create_new_group_info_with_batch() {
        let (runner, _rx) = create_test_runner();
        let batch_id = "batch-1".to_string();
        let task_ids = vec!["task-1".to_string(), "task-2".to_string()];
        runner.batches.insert(
            batch_id.clone(),
            BatchRegistration {
                batch_id: batch_id.clone(),
                task_ids: Arc::new(task_ids.clone()),
                anchor_pid: 22222,
            },
        );

        let groups = runner.create_new_group_info();

        assert_eq!(groups.len(), 1);
        assert!(groups.contains_key(&batch_id));
        assert_eq!(groups[&batch_id].group_type, GroupType::Batch);
        assert_eq!(groups[&batch_id].task_ids, Some(task_ids));
    }

    #[test]
    fn test_incremental_group_creation() {
        let (runner, _rx) = create_test_runner();

        // First call with main_cli
        *runner.main_cli_pid.lock() = Some(12345);
        let groups1 = runner.create_new_group_info();
        assert_eq!(groups1.len(), 1);
        assert!(groups1.contains_key(MAIN_CLI_GROUP_ID));

        // Mark main_cli as sent
        for (id, info) in groups1 {
            runner.group_metadata_map.insert(id, info);
        }

        // Second call should return empty (main_cli already sent)
        let groups2 = runner.create_new_group_info();
        assert_eq!(groups2.len(), 0);

        // Add daemon
        *runner.daemon_pid.lock() = Some(67890);
        let groups3 = runner.create_new_group_info();
        assert_eq!(groups3.len(), 2);
        assert!(groups3.contains_key(DAEMON_GROUP_ID));
        assert!(groups3.contains_key(DAEMON_SUBPROCESSES_GROUP_ID));
        assert!(!groups3.contains_key(MAIN_CLI_GROUP_ID));
    }

    #[test]
    fn test_dead_group_cleanup() {
        let (runner, _rx) = create_test_runner();
        let task_id = "task-1".to_string();

        // Register and create group
        runner.individual_tasks.insert(
            task_id.clone(),
            IndividualTaskRegistration {
                task_id: task_id.clone(),
                anchor_pids: HashSet::from([11111]),
            },
        );

        let groups = runner.create_new_group_info();
        for (id, info) in groups {
            runner.group_metadata_map.insert(id, info);
        }

        // Verify group exists
        assert!(runner.group_metadata_map.contains_key(&task_id));

        // Remove task (simulating task completion)
        runner.individual_tasks.remove(&task_id);

        // Call create_new_group_info which should clean up
        let _ = runner.create_new_group_info();

        // Verify group was removed
        assert!(!runner.group_metadata_map.contains_key(&task_id));
    }

    #[test]
    fn test_create_new_group_info_with_main_cli_subprocesses() {
        let (runner, _rx) = create_test_runner();

        // Register main CLI process
        *runner.main_cli_pid.lock() = Some(12345);

        // Register a subprocess
        runner
            .main_cli_subprocess_pids
            .insert(54321, Some("plugin-worker".to_string()));

        let groups = runner.create_new_group_info();

        // Should have 2 groups: main_cli and main_cli_subprocesses
        assert_eq!(groups.len(), 2);
        assert!(groups.contains_key(MAIN_CLI_GROUP_ID));
        assert!(groups.contains_key(MAIN_CLI_SUBPROCESSES_GROUP_ID));
        assert_eq!(groups[MAIN_CLI_GROUP_ID].group_type, GroupType::MainCLI);
        assert_eq!(
            groups[MAIN_CLI_SUBPROCESSES_GROUP_ID].group_type,
            GroupType::MainCliSubprocesses
        );
    }

    #[test]
    fn test_main_cli_subprocesses_only_with_main_cli() {
        let (runner, _rx) = create_test_runner();

        // Register subprocess without main CLI should NOT create subprocess group
        runner
            .main_cli_subprocess_pids
            .insert(54321, Some("plugin-worker".to_string()));

        let groups = runner.create_new_group_info();

        // No groups should be created since main CLI is not registered
        assert_eq!(groups.len(), 0);
    }

    #[test]
    fn test_main_cli_subprocesses_cleanup() {
        let (runner, _rx) = create_test_runner();

        // Register main CLI and subprocess, create groups
        *runner.main_cli_pid.lock() = Some(12345);
        runner
            .main_cli_subprocess_pids
            .insert(54321, Some("plugin-worker".to_string()));

        let groups = runner.create_new_group_info();
        assert_eq!(groups.len(), 2);

        // Mark as sent
        for (id, info) in groups {
            runner.group_metadata_map.insert(id, info);
        }

        // Remove subprocess
        runner.main_cli_subprocess_pids.clear();

        // Should clean up subprocess group but keep main CLI
        let groups2 = runner.create_new_group_info();
        assert_eq!(groups2.len(), 0); // No new groups (already sent)

        // Verify groups state after cleanup
        assert!(runner.group_metadata_map.contains_key(MAIN_CLI_GROUP_ID));
        assert!(
            !runner
                .group_metadata_map
                .contains_key(MAIN_CLI_SUBPROCESSES_GROUP_ID)
        );
    }

    #[test]
    fn test_concurrent_group_creation_with_subprocess_updates() {
        // This test verifies that create_new_group_info works correctly when
        // subprocesses are being registered concurrently. The fix ensures
        // lock ordering prevents deadlocks: system lock is released before
        // accessing registration maps
        use std::sync::Arc;
        use std::thread;
        use std::time::Duration;

        let (runner, _rx) = create_test_runner();
        let runner = Arc::new(runner);

        // Register an initial main CLI process
        *runner.main_cli_pid.lock() = Some(1234);

        // Spawn a thread that continuously calls create_new_group_info
        // (simulating the collection thread)
        let runner_collector = Arc::clone(&runner);
        let collector_handle = thread::spawn(move || {
            for _ in 0..10 {
                let _ = runner_collector.create_new_group_info();
                thread::sleep(Duration::from_millis(5));
            }
        });

        // Spawn threads that register subprocesses concurrently
        // (simulating registration threads)
        let handles: Vec<_> = (0..3)
            .map(|i| {
                let runner = Arc::clone(&runner);
                thread::spawn(move || {
                    for j in 0..5 {
                        let pid = 10000 + i * 100 + j;
                        runner
                            .main_cli_subprocess_pids
                            .insert(pid as i32, Some(format!("worker-{}", j)));
                        thread::sleep(Duration::from_millis(2));
                    }
                })
            })
            .collect();

        // Wait for all threads to complete
        for handle in handles {
            handle.join().unwrap();
        }
        collector_handle.join().unwrap();

        // Verify all subprocesses were registered
        assert_eq!(runner.main_cli_subprocess_pids.len(), 15);

        // Verify that create_new_group_info completes successfully
        // (If there was a deadlock, this would have hung during the test)
        let groups = runner.create_new_group_info();
        assert!(groups.contains_key(MAIN_CLI_SUBPROCESSES_GROUP_ID));
    }

    #[test]
    fn test_lock_order_consistency_across_registration_threads() {
        // This test verifies that the lock ordering is consistent:
        // All registration operations acquire system lock BEFORE registration maps.
        // This test spawns multiple threads doing concurrent registrations and
        // verify they all complete without deadlock.
        use std::sync::Arc;
        use std::thread;
        use std::time::Duration;

        let (runner, _rx) = create_test_runner();
        let runner = Arc::new(runner);

        // Initialize some baseline data
        *runner.main_cli_pid.lock() = Some(5000);

        // Spawn multiple threads doing different registration operations
        let handles: Vec<_> = (0..6)
            .map(|thread_id| {
                let runner = Arc::clone(&runner);
                thread::spawn(move || {
                    for i in 0..5 {
                        match thread_id {
                            0 => {
                                // Thread 0: Register subprocesses
                                runner
                                    .main_cli_subprocess_pids
                                    .insert(30000 + i, Some(format!("worker-{}", i)));
                            }
                            1 => {
                                // Thread 1: Create new groups
                                let _ = runner.create_new_group_info();
                            }
                            2 => {
                                // Thread 2: Access subprocess pids
                                let _ = runner.main_cli_subprocess_pids.len();
                            }
                            3 => {
                                // Thread 3: Access main_cli_pid
                                let _ = *runner.main_cli_pid.lock();
                            }
                            4 => {
                                // Thread 4: Register tasks
                                runner.individual_tasks.insert(
                                    format!("task-{}-{}", thread_id, i),
                                    IndividualTaskRegistration {
                                        task_id: format!("task-{}-{}", thread_id, i),
                                        anchor_pids: std::collections::HashSet::new(),
                                    },
                                );
                            }
                            5 => {
                                // Thread 5: Register batches
                                runner.batches.insert(
                                    format!("batch-{}-{}", thread_id, i),
                                    BatchRegistration {
                                        batch_id: format!("batch-{}-{}", thread_id, i),
                                        task_ids: Arc::new(vec![]),
                                        anchor_pid: 40000 + i,
                                    },
                                );
                            }
                            _ => {}
                        }
                        thread::sleep(Duration::from_millis(1));
                    }
                })
            })
            .collect();

        // Wait for all threads to complete
        for handle in handles {
            handle.join().unwrap();
        }

        // If we got here without deadlock or panic, the lock ordering is correct
        // Verify some data was collected
        assert!(runner.main_cli_subprocess_pids.len() > 0);
        assert!(runner.individual_tasks.len() > 0);
        assert!(runner.batches.len() > 0);
    }
}
