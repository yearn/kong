// CI boots the same ts-node production command and exits before external services.
if (process.env.KONG_COMPILER_SMOKE === 'true') {
  const compiler = require('typescript') as typeof import('typescript')
  for (const name of ['transpileModule', 'parseJsonConfigFileContent'] as const) {
    if (typeof compiler[name] !== 'function') throw new Error(`Missing compiler API: ${name}`)
  }
  console.info('Production ts-node compiler initialized', compiler.version)
  process.exit(0)
}

import 'lib/global'

import path from 'path'
import dotenv from 'dotenv'
const envPath = path.join(__dirname, '../..', '.env')
dotenv.config({ path: envPath })

import fs from 'fs'
import { rpcs } from './rpcs'
import { Processor, ProcessorPool } from 'lib/processor'
import { cache, chains, abisConfig, crons as cronsConfig, mq, sentry } from 'lib'
import db from './db'
import { camelToSnake } from 'lib/strings'
import { assertPriceSourceConfig } from './prices'

async function fatal(phase: string, error: unknown) {
  console.error('🤬', phase, error)
  sentry.captureException(error, { tags: { component: 'ingest', phase } })
  await sentry.flush(2000)
  process.exit(1)
}

async function start() {
  // Report configuration failures before constructing pools or scheduling jobs.
  try {
    assertPriceSourceConfig()
  } catch (error) {
    await fatal('price_source_config', error)
    return
  }

  // Workers can claim queued jobs immediately. Initialize Redis before any cache-backed reads.
  await Promise.all([rpcs.up(), cache.up()])

  const exportsProcessor = (filePath: string): boolean => {
    const fileContent = fs.readFileSync(filePath, 'utf8')
    const regex = /export default class \S+ implements Processor/
    return regex.test(fileContent)
  }

  console.log('🔗', 'chain', `[${chains.map(c => c.name.toLowerCase()).join(' x ')}]`)
  console.log('🎯', 'abi target', `[${abisConfig.abis.map(c => c.abiPath).join(' x ')}]`)

  const pools = fs.readdirSync(__dirname, { withFileTypes: true }).map(dirent => {
    const tenMinutes = 10 * 60 * 1000
    if (dirent.isDirectory()) {
      const indexPath = path.join(__dirname, dirent.name, 'index.ts')
      if (fs.existsSync(indexPath) && exportsProcessor(indexPath)) {
        console.log('⬆', 'processor up', dirent.name)
        const ProcessorClass = require(indexPath).default
        return new ProcessorPool(ProcessorClass, 1, tenMinutes)
      }
    }
  }).filter(p => p) as Processor[]

  const crons = cronsConfig.default
    .filter(cron => cron.start)
    .map(async cron => {
      const job = mq.job[cron.queue][cron.job]
      const register = async (chainId?: number) => {
        await mq.add(job, { id: camelToSnake(cron.name), ...(chainId === undefined ? {} : { chainId }) }, {
          repeat: { pattern: cron.schedule }
        })
        console.log('⬆', 'cron up', cron.name, ...(chainId === undefined ? [] : [chainId]))
      }
      if (job.bychain) await Promise.all(chains.map(chain => register(chain.id)))
      else await register()
    })

  const abis = abisConfig.cron.start
    ? mq.add(mq.job.fanout.abis, { id: 'mq.job.fanout.abis' }, {
      repeat: { pattern: abisConfig.cron.schedule }
    }).then(() => {
      console.log('⬆', 'abis up')
    }) : Promise.resolve(null)

  function up() {
    Promise.all([
      ...pools.map(pool => pool.up()),
      ...crons,
      abis,
    ]).then(() => {

      console.log('🐒 ingest up')

    }).catch(error => fatal('up', error))
  }

  function down() {
    Promise.all([
      ...pools.map(pool => pool.down()),
      rpcs.down(),
      cache.down(),
      db.end()
    ]).then(() => mq.down()).then(() => {

      console.log('🐒 ingest down')
      process.exit(0)

    }).catch(error => fatal('down', error))
  }

  up()
  process.on('SIGINT', down)
  process.on('SIGTERM', down)
  process.on('unhandledRejection', reason => fatal('unhandledRejection', reason))
  process.on('uncaughtException', error => fatal('uncaughtException', error))
}

void start().catch(error => fatal('startup', error))
