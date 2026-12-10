/**
 * Auto-switch leaving the shared pool for a personal account asks switchTo for the 'off_pool' restart mode (busy jobs
 * deferred like a rebalance); every other automatic switch, including entering the pool, stays 'out'.
 * The restart behaviour itself is covered in respawn-guard.test.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler } from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000
const H = 3600e3, DAY = 24 * H
const w = (used, resetsIn = 3 * H) => ({ used, resetsAt: NOW + resetsIn })

test('leaving the pool for a personal account calls switchTo with reason off_pool', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-pool-defer-'))
  const calls = []
  const list = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }]
  const account = {
    profile: async () => 'pool', lastChangeAt: async () => 0, isBusy: () => false, poolAvailable: () => true,
    async switchTo(body, _agents, opts) { calls.push({ body, opts }); return { restored: false, results: [] } },
    accounts: {
      load: async () => list, list: async () => ({ active: 'pool' }),
      usage: async () => ({ accounts: [{ id: 'A', fiveHour: w(5), weekly: w(10, 4 * DAY) }, { id: 'B', fiveHour: w(100), weekly: w(10, 4 * DAY) }] }),
    },
  }
  const sampler = createSampler({ dataDir, account, network: null, agents: async () => [], now: () => NOW, sleep: async () => {} })
  try {
    const d = await sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'A', 'off_pool'])
    assert.equal(calls[0].opts.reason, 'off_pool')
    assert.equal(calls[0].opts.auto, true)
    assert.equal(calls[0].opts.why.reason, 'off_pool')
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }) }
})
