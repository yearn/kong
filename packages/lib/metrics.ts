import { metrics, type Counter } from '@opentelemetry/api'
import { AggregationTemporalityPreference, OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { defaultResource, detectResources, envDetector } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { boundedEnvInt } from './env'

const ENDPOINT = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT
const DEFAULT_EXPORT_INTERVAL_MS = 60_000
const MIN_EXPORT_INTERVAL_MS = 10_000
const MAX_EXPORT_INTERVAL_MS = 5 * 60_000

let provider: MeterProvider | undefined
const counters = new Map<string, Counter>()

export function metricExportIntervalMillis(
  value = process.env.OTEL_METRIC_EXPORT_INTERVAL ?? process.env.OTEL_METRIC_EXPORT_INTERVAL_MS
) {
  return boundedEnvInt(value, DEFAULT_EXPORT_INTERVAL_MS, MAX_EXPORT_INTERVAL_MS, MIN_EXPORT_INTERVAL_MS)
}

function meter() {
  if (!ENDPOINT) return null
  if (!provider) {
    const exporter = new OTLPMetricExporter({ temporalityPreference: AggregationTemporalityPreference.DELTA })
    provider = new MeterProvider({
      resource: defaultResource().merge(detectResources({ detectors: [envDetector] })),
      readers: [new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: metricExportIntervalMillis()
      })]
    })
    metrics.setGlobalMeterProvider(provider)
  }
  return provider.getMeter('kong')
}

export function countMetric(name: string, value: number, attributes: Record<string, string>) {
  const m = meter()
  if (!m) return
  let counter = counters.get(name)
  if (!counter) counters.set(name, counter = m.createCounter(name))
  counter.add(value, attributes)
}

export async function flush() {
  await provider?.forceFlush()
}
