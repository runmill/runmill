/** Settings registered by `createRunmill`. */
import type { QueueConfig } from "@runmill/engine";

export interface AlertChannelInfo {
  name: string;
  type: string;
}

export interface SdkConfig {
  /** Durable Object namespace binding name in the Wrangler config. */
  binding: string;
  /** Alert channel names and types shown in the dashboard. Contains no secrets. */
  alertChannels: AlertChannelInfo[];
  /** Handler mount path used when building waitpoint URLs. */
  basePath: string;
  /** Queue names allowed as trigger-time overrides. */
  queues: string[];
  /** Resolved limits by queue name, with durations already in milliseconds. */
  queueConfigs: Record<string, QueueConfig>;
  /**
   * How the Worker reaches apps that serve task code: for fetching a manifest
   * from an app's route. Defaults to the global fetch; tests route it in
   * process.
   */
  appsFetch?: (url: string, init: RequestInit) => Promise<Response>;
}

let config: SdkConfig = {
  binding: "RUNMILL",
  alertChannels: [],
  basePath: "/admin/runmill",
  queues: [],
  queueConfigs: {},
};

export function configureSdk(next: Partial<SdkConfig>): void {
  config = { ...config, ...next };
}

export function sdkConfig(): SdkConfig {
  return config;
}
