import { strict as assert } from 'node:assert'
import { delegate, perRequest, requestScope } from './request-scope'

function inRequest<T>(run: () => T): T {
  return requestScope.run({ env: {} }, run)
}

describe('perRequest', () => {
  it('shares one instance outside a Workers request', () => {
    const current = perRequest(() => ({}))
    assert.equal(current(), current())
  })

  it('gives each Workers request its own instance and reuses it within the request', () => {
    const current = perRequest(() => ({}))
    const first = inRequest(() => [current(), current()])
    const second = inRequest(() => current())

    assert.equal(first[0], first[1])
    assert.notEqual(first[0], second)
    assert.notEqual(first[0], current())
  })
})

describe('delegate', () => {
  it('creates nothing until the first call', () => {
    let created = 0
    const client = delegate(perRequest(() => {
      created++
      return { id: () => created }
    }))

    assert.equal(created, 0)
    assert.equal(client.id(), 1)
  })

  it('forwards calls to the instance of the current request', () => {
    let created = 0
    const client = delegate(perRequest(() => {
      const id = created++
      return { id: () => id }
    }))

    assert.equal(client.id(), 0)
    assert.equal(inRequest(() => client.id()), 1)
    assert.equal(client.id(), 0)
  })
})
