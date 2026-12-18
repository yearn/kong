import { bindings, defineConfig, defineWorker, triggers } from 'cf/config'
import { loadEnv } from 'vite'

export default defineConfig({
  worker: defineWorker(({ mode }) => ({
    name: 'kong',
    entrypoint: './worker/index.ts',
    compatibilityDate: '2026-11-10',
    compatibilityFlags: ['nodejs_compat'],
    assets: { htmlHandling: 'none', notFoundHandling: 'none' },
    workersDev: mode === 'preview',
    placement: { region: 'aws:us-east-2' },
    limits: { cpuMs: 300_000 },
    env: {
      ASSETS: bindings.assets(),
      // Dev reads .env into process.env and connects with its POSTGRES_* values; deployed Workers get Doppler secrets.
      ...(mode === 'development'
        ? Object.fromEntries(Object.entries(loadEnv(mode, import.meta.dirname, '')).map(([key, value]) => [key, bindings.text(value)]))
        : { HYPERDRIVE: bindings.hyperdrive({ id: 'd944d6b5e44047898dbb753636509578' }) }),
    },
    // cron-triggers.ts maps each schedule to its routes. Previews share production's Redis and Postgres, so they run no crons.
    triggers: mode === 'preview' ? [] : ['*/30 * * * *', '0 * * * *', '45 * * * *', '15 2 * * *', '10 3 * * *'].map((schedule) => triggers.scheduled({ schedule })),
  })),
})
