import { strict as assert } from 'node:assert'
import { postgresOptions } from './config'

const CONTEXT = Symbol.for('__cloudflare-context__')

function inRequest<T>(env: object, run: () => T): T {
  const global = globalThis as Record<symbol, unknown>
  global[CONTEXT] = { env, cf: {}, ctx: {} }
  try {
    return run()
  } finally {
    delete global[CONTEXT]
  }
}

describe('postgresOptions', () => {
  it('connects through Hyperdrive in a Workers request when the binding exists', () => {
    const options = inRequest({ HYPERDRIVE: { connectionString: 'postgres://hyperdrive' } }, () => postgresOptions(40))
    assert.deepEqual(options, { connectionString: 'postgres://hyperdrive', max: 4 })
  })

  it('connects directly without the binding', () => {
    assert.equal(inRequest({}, () => postgresOptions(40)).max, 4)
    assert.equal('connectionString' in inRequest({}, () => postgresOptions(40)), false)
    assert.equal(postgresOptions(40).max, 40)
  })
})
