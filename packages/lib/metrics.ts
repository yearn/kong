import { metrics, type Counter } from '@opentelemetry/api'
import { ExportResultCode, type ExportResult } from '@opentelemetry/core'
import { AggregationTemporalityPreference, OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { defaultResource, detectResources, envDetector } from '@opentelemetry/resources'
import { DataPointType, MeterProvider, PeriodicExportingMetricReader, type ResourceMetrics } from '@opentelemetry/sdk-metrics'
import { boundedEnvInt } from './env'

const ENDPOINT = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT
const DEFAULT_EXPORT_INTERVAL_MS = 60_000
const MIN_EXPORT_INTERVAL_MS = 10_000
const MAX_EXPORT_INTERVAL_MS = 5 * 60_000

let provider: MeterProvider | undefined
const counters = new Map<string, Counter>()

// Preserve a bounded summary of this interval in worker logs if the collector is down.
// Exporter errors can contain the endpoint or headers. Log only Kong's RPC dimensions.
class KongMetricExporter extends OTLPMetricExporter {
  override export(batch: ResourceMetrics, callback: (result: ExportResult) => void) {
    super.export(batch, result => {
      if (result.code === ExportResultCode.FAILED) {
        const groups = new Map<string, number>()
        let attempts = 0
        for (const scope of batch.scopeMetrics) {
          for (const metric of scope.metrics) {
            if (metric.descriptor.name !== 'rpc.attempt' || metric.dataPointType !== DataPointType.SUM) continue
            for (const { attributes, value } of metric.dataPoints) {
              const key = `${attributes.chainId}/${attributes.caller}/${attributes.method}`
              groups.set(key, (groups.get(key) ?? 0) + value)
              attempts += value
            }
          }
        }
        const top = [...groups].sort((a, b) => b[1] - a[1]).slice(0, 8)
        console.warn('OTLP metrics export failed', { rpcAttempts: attempts, topChainCallerMethod: Object.fromEntries(top) })
      }
      callback(result)
    })
  }
}

export function metricExportIntervalMillis(
  value = process.env.OTEL_METRIC_EXPORT_INTERVAL ?? process.env.OTEL_METRIC_EXPORT_INTERVAL_MS
) {
  return boundedEnvInt(value, DEFAULT_EXPORT_INTERVAL_MS, MAX_EXPORT_INTERVAL_MS, MIN_EXPORT_INTERVAL_MS)
}

function meter() {
  if (!ENDPOINT) return null
  if (!provider) {
    const exporter = new KongMetricExporter({ temporalityPreference: AggregationTemporalityPreference.DELTA })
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
