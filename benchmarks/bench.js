'use strict'

const http = require('http')
const path = require('path')
const { performance } = require('perf_hooks')
const express = require('express')
const fastify = require('fastify')
const Koa = require('koa')
const Hapi = require('@hapi/hapi')

const rTracerPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(__dirname, '../index')
const rTracer = require(rTracerPath)

const RUNS = 5
const SYNC_WARMUP = 50000
const SYNC_ITERATIONS = 500000
const HTTP_WARMUP = 2000
const HTTP_REQUESTS = 10000
const HTTP_CONCURRENCY = 16

function median (values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid]
}

function verifyResponse (port, agent) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/test',
      agent
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`Unexpected status code: ${res.statusCode}`))
          return
        }
        if (!body) {
          reject(new Error('Expected non-empty request id in HTTP response'))
          return
        }
        resolve()
      })
      res.on('error', reject)
    })

    req.on('error', reject)
    req.end()
  })
}

function sendRequests (port, total, concurrency, agent) {
  return new Promise((resolve, reject) => {
    let sent = 0
    let completed = 0
    let failed = false

    const fail = (err) => {
      if (!failed) {
        failed = true
        reject(err)
      }
    }

    const next = () => {
      if (failed || sent >= total) {
        return
      }
      sent++
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/test',
        agent
      }, (res) => {
        res.on('error', fail)
        res.resume()
        res.on('end', () => {
          if (failed) {
            return
          }
          if (res.statusCode !== 200) {
            fail(new Error(`Unexpected status code: ${res.statusCode}`))
            return
          }
          completed++
          if (completed === total) {
            resolve()
          } else {
            next()
          }
        })
      })

      req.on('error', fail)
      req.end()
    }

    const initial = Math.min(concurrency, total)
    for (let i = 0; i < initial; i++) {
      next()
    }
  })
}

function benchRunWithId () {
  let sink = ''
  for (let i = 0; i < SYNC_WARMUP; i++) {
    sink = rTracer.runWithId(() => rTracer.id())
  }

  const samples = []
  for (let run = 0; run < RUNS; run++) {
    const start = performance.now()
    for (let i = 0; i < SYNC_ITERATIONS; i++) {
      sink = rTracer.runWithId(() => rTracer.id())
    }
    const elapsedMs = performance.now() - start
    samples.push((SYNC_ITERATIONS / elapsedMs) * 1000)
  }

  if (!sink) {
    throw new Error('Expected non-empty request id')
  }

  return samples
}

async function benchHttp (setupServer) {
  const { port, close } = await setupServer()
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: HTTP_CONCURRENCY
  })
  try {
    await verifyResponse(port, agent)
    await sendRequests(port, HTTP_WARMUP, HTTP_CONCURRENCY, agent)

    const samples = []
    for (let run = 0; run < RUNS; run++) {
      const start = performance.now()
      await sendRequests(port, HTTP_REQUESTS, HTTP_CONCURRENCY, agent)
      const elapsedMs = performance.now() - start
      samples.push((HTTP_REQUESTS / elapsedMs) * 1000)
    }
    return samples
  } finally {
    agent.destroy()
    await close()
  }
}

function startExpress () {
  const app = express()
  app.use(rTracer.expressMiddleware())
  app.get('/test', (req, res) => {
    res.send(rTracer.id())
  })

  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((resolve) => server.close(resolve))
      })
    })
    server.on('error', reject)
  })
}

async function startFastify () {
  const app = fastify()
  app.register(rTracer.fastifyPlugin)
  app.get('/test', (req, reply) => {
    reply.send(rTracer.id())
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  return {
    port: app.server.address().port,
    close: () => app.close()
  }
}

function startKoa () {
  const app = new Koa()
  app.use(rTracer.koaMiddleware())
  app.use((ctx) => {
    ctx.body = rTracer.id()
  })

  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((resolve) => server.close(resolve))
      })
    })
    server.on('error', reject)
  })
}

async function startHapi () {
  const server = Hapi.server({
    host: '127.0.0.1',
    port: 0
  })
  await server.register({ plugin: rTracer.hapiPlugin })
  server.route({
    method: 'GET',
    path: '/test',
    handler: () => rTracer.id()
  })

  await server.start()
  return {
    port: server.info.port,
    close: () => server.stop()
  }
}

function formatResult (name, samples, unit) {
  const med = median(samples)
  const min = Math.min(...samples)
  const max = Math.max(...samples)
  const usPerOp = 1e6 / med
  const latency = usPerOp < 1
    ? `${(usPerOp * 1000).toFixed(1)} ns`
    : `${usPerOp.toFixed(2)} us`

  return {
    name,
    median: med,
    min,
    max,
    unit,
    latency
  }
}

async function main () {
  console.log(`Benchmarking ${rTracerPath} on Node ${process.version}`)
  console.log(`Runs per case: ${RUNS} | sync iters: ${SYNC_ITERATIONS} | http reqs: ${HTTP_REQUESTS} (concurrency ${HTTP_CONCURRENCY})`)
  console.log('')

  const results = [
    formatResult('runWithId()', benchRunWithId(), 'ops/sec'),
    formatResult('expressMiddleware()', await benchHttp(startExpress), 'req/sec'),
    formatResult('fastifyPlugin', await benchHttp(startFastify), 'req/sec'),
    formatResult('koaMiddleware()', await benchHttp(startKoa), 'req/sec'),
    formatResult('hapiPlugin', await benchHttp(startHapi), 'req/sec')
  ]

  for (const r of results) {
    const medStr = Math.round(r.median).toLocaleString('en-US').padStart(11)
    const minStr = Math.round(r.min).toLocaleString('en-US')
    const maxStr = Math.round(r.max).toLocaleString('en-US')
    console.log(
      `${r.name.padEnd(22)} ${medStr} ${r.unit}  (${r.latency.padStart(9)}/op)  [min ${minStr}, max ${maxStr}]`
    )
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
