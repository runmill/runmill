// Formatting helpers adapted from workbench (MIT, © Pontus Abrahamsson).
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) return `${(ms / 60000).toFixed(1)}m`;
  return `${(ms / 3600000).toFixed(1)}h`;
}

export function truncate(str: string, length: number): string {
  if (str.length <= length) return str;
  return `${str.slice(0, length)}...`;
}

export function formatRelativeTime(timestamp: number): string {
  const now = Date.now();
  const diff = now - timestamp;
  // Render future timestamps, such as a schedule's next tick, as "in Xs".
  const future = diff < 0;
  const abs = Math.abs(diff);
  const label = (value: number, unit: string) =>
    future ? `in ${value}${unit}` : `${value}${unit} ago`;

  if (abs < 60000) return label(Math.max(0, Math.floor(abs / 1000)), "s");
  if (abs < 3600000) return label(Math.floor(abs / 60000), "m");
  if (abs < 86400000) return label(Math.floor(abs / 3600000), "h");
  return label(Math.floor(abs / 86400000), "d");
}

/** Time of day only, for stamps the surrounding view already dates. */
export function formatClockTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatAbsoluteTime(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
