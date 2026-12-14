/** Legacy history: one JSON blob per series. Read as a fallback until migrated. */
export function getTimeseriesKey(
  label: string,
  chainId: number,
  addressLower: string,
): string {
  return `rest:timeseries:${label}:${chainId}:${addressLower.toLowerCase()}`
}

/** Append-only history: a hash of `meta` plus one field per UTC month (see history.ts). */
export function getTimeseriesHistoryKey(
  label: string,
  chainId: number,
  addressLower: string,
): string {
  return `rest:timeseries:history:${label}:${chainId}:${addressLower.toLowerCase()}`
}

export function getTimeseriesLatestKey(
  label: string,
  chainId: number,
  addressLower: string,
): string {
  return `rest:timeseries:latest:${label}:${chainId}:${addressLower.toLowerCase()}`
}
