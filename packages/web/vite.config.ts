import { createHash } from 'node:crypto'
import path from 'node:path'
import { cloudflare } from '@cloudflare/vite-plugin'
import vinext from 'vinext'
import { defineConfig } from 'vite'
import { patchCssModules } from 'vite-css-modules'

export default defineConfig(({ command }) => ({
  plugins: [
    patchCssModules({ exportMode: 'default' }),
    vinext(),
    cloudflare({
      config(worker) {
        // Dev connects with the POSTGRES_* values from .env, as before the move to vinext.
        if (command === 'serve') worker.hyperdrive = []
        return { main: './worker/index.ts' }
      },
      viteEnvironment: { name: 'rsc', childEnvironments: ['ssr'] },
    }),
  ],
  // vinext scans every file under app/ in dev, including db.containers.spec.ts.
  optimizeDeps: { exclude: ['testcontainers'] },
  css: {
    modules: {
      generateScopedName(name: string, filename: string) {
        const relativePath = path.relative(import.meta.dirname, filename.replace(/\?.*$/, '')).replaceAll('\\', '/')
        return `_${name}_${createHash('sha256').update(relativePath).digest('hex').slice(0, 7)}`
      },
    },
  },
}))
