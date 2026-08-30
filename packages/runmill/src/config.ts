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
