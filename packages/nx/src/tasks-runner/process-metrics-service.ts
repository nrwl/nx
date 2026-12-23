import { getDaemonProcessIdSync } from '../daemon/cache';
import {
  getProcessMetricsSystemInfo,
  GroupInfo,
  GroupType,
  IS_WASM,
  Metadata,
  MetricsUpdate,
  ProcessMetadata,
  ProcessMetrics,
  registerBatch,
  registerDaemonProcess,
  registerMainCliSubprocess,
  startProcessMetricsCollection,
  stopProcessMetricsCollection,
  subscribeToProcessMetrics,
  SystemInfo,
} from '../native-bindings';

export type {
  GroupInfo,
  GroupType,
  Metadata,
  MetricsUpdate,
  ProcessMetadata,
  ProcessMetrics,
  SystemInfo,
};

export type MetricsCallback = (event: MetricsUpdate) => void;

/**
 * JS access to the process's Rust metrics collector, which Nx Cloud's client
 * also reads. Metrics are optional, so nothing here throws, except `subscribe`
 * on WASM, where the collector does not exist.
 */
class ProcessMetricsService {
  private cleanupRegistered = false;

  constructor() {
    const daemonPid = getDaemonProcessIdSync();
    if (daemonPid) {
      this.registerDaemonProcess(daemonPid);
    }
  }

  /** Starts collection on the first subscription */
  subscribe(callback: MetricsCallback): void {
    if (IS_WASM) {
      throw new Error('Metrics collector not initialized');
    }
    try {
      startProcessMetricsCollection();
      if (!this.cleanupRegistered) {
        // Stops the collection thread on Ctrl+C or exit
        const cleanup = () => this.shutdown();
        process.on('SIGINT', cleanup);
        process.on('SIGTERM', cleanup);
        process.on('exit', cleanup);
        this.cleanupRegistered = true;
      }
      subscribeToProcessMetrics((err, event) => {
        if (!err) callback(event);
      });
    } catch {}
  }

  registerBatch(batchId: string, taskIds: string[], pid: number): void {
    try {
      registerBatch(batchId, taskIds, pid);
    } catch {}
  }

  registerDaemonProcess(pid: number): void {
    try {
      registerDaemonProcess(pid);
    } catch {}
  }

  /** A subprocess of the main CLI, such as a plugin worker */
  registerMainCliSubprocess(pid: number, alias?: string): void {
    try {
      registerMainCliSubprocess(pid, alias);
    } catch {}
  }

  getSystemInfo(): SystemInfo | null {
    try {
      return getProcessMetricsSystemInfo();
    } catch {
      return null;
    }
  }

  shutdown(): void {
    try {
      stopProcessMetricsCollection();
    } catch {}
  }
}

let instance: ProcessMetricsService | null = null;

export function getProcessMetricsService(): ProcessMetricsService {
  instance ??= new ProcessMetricsService();
  return instance;
}
