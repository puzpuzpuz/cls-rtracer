/* global describe, test, expect */
'use strict'

const { runWithId, id } = require('../index')

const UUID_V1_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

describe('runWithId', () => {
  test('runs function in scope of generated id', (done) => {
    expect(id()).toBeUndefined()

    runWithId(() => {
      const availableId = id()
      expect(availableId).toMatch(UUID_V1_REGEX)

      setTimeout(() => {
        expect(id()).toEqual(availableId)
        done()
      }, 0)
    })
  })

  test('runs function in scope of overriden id', () => {
    runWithId(() => {
      expect(id()).toEqual(42)
    }, 42)
  })

  test('supports awaiting the function', (done) => {
    async function asyncFn () {
      await runWithId(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(id()).toEqual(42)
      }, 42)
    }

    asyncFn().then(done).catch(done)
  })
})
