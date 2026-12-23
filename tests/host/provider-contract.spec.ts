/**
 * Contract tests for the shared provider-kit adapter.
 *
 * The adapter is the only place where this plugin's own facts meet the
 * protocol-neutral contract of `dsh-provider-kit`. These tests pin the
 * translation: which status a pool state becomes, how a quota window is
 * expressed, how an analytics day becomes a usage point, and -- just as
 * important -- that a refusal by the upstream degrades to an empty result
 * instead of failing the whole provider.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PROVIDER_CONTRACT_VERSION, providerRegistry } from 'dsh-provider-kit'
import {
  createGoProviderContract,
  installGoProviderContract,
  type GoContractModel,
  type GoProviderContractOptions,
} from '../../src/host/provider-contract.ts'
import type {
  AccountPoolStatus,
  AnalyticsReport,
  AnalyticsTotals,
  GoUsage,
  OpencodeGoConfig,
} from '../../src/shared/contracts.ts'

const NOW = Date.parse('2024-05-01T12:00:00Z')

const config = {
  apiKeyEnv: 'GO_PRIMARY',
  accounts: [
    { id: 'primary', name: 'Primary', apiKeyEnv: 'GO_PRIMARY' },
    { id: 'backup', name: 'Backup', apiKeyEnv: 'GO_BACKUP', enabled: false },
    { id: 'spare', name: 'Spare', apiKeyEnv: 'GO_SPARE' },
  ],
} as unknown as OpencodeGoConfig

const pool: AccountPoolStatus = {
  accounts: [
    { ref: 'GO_PRIMARY', state: 'configured' },
    { ref: 'GO_BACKUP', state: 'unavailable' },
    { ref: 'GO_SPARE', state: 'configured' },
  ],
  eligibleRefs: ['GO_PRIMARY', 'GO_SPARE'],
  configuredCount: 2,
  ready: true,
  coolingRefs: ['GO_SPARE'],
}

const usage: GoUsage = {
  rolling: { status: 'ok', percent: 12.5, resetsAt: '2024-05-01T18:00:00Z' },
  weekly: { status: 'ok', percent: 40, resetsAt: '2024-05-05T00:00:00Z' },
  monthly: { status: 'rate-limited', percent: 99, resetsAt: '2024-06-01T00:00:00Z' },
}

const emptyTotals: AnalyticsTotals = {
  requests: '0',
  inputTokens: '0',
  outputTokens: '0',
  cacheReadTokens: '0',
  cacheWrite5mTokens: '0',
  cacheWrite1hTokens: '0',
  cacheWriteTokens: '0',
  tokens: '0',
  costMicroCents: '0',
}

const report: AnalyticsReport = {
  accountRef: 'GO_PRIMARY',
  source: 'fixture',
  generatedAt: NOW,
  period: '7d',
  range: { from: 0, to: 0 },
  timeZone: 'UTC',
  totals: emptyTotals,
  byModel: [],
  byDay: [
    { day: '2024-05-01', ...emptyTotals, requests: '2', inputTokens: '10', outputTokens: '4', tokens: '14', costMicroCents: '250000000' },
    { day: '2024-05-05', ...emptyTotals, requests: '3', costMicroCents: '100000000' },
  ],
}

const models: GoContractModel[] = [
  {
    id: 'go-fast',
    name: 'Go Fast',
    contextWindow: 262144,
    maxTokens: 65536,
    price: { input: 1.5, output: 6 },
    input: ['text', 'image'],
  },
  { id: 'go-retired', name: 'Go Retired', deprecated: true },
  { id: 'go-unconfigured', name: 'go-unconfigured', configurationMissing: true, note: 'no configuration' },
]

function options(overrides: Partial<GoProviderContractOptions> = {}): GoProviderContractOptions {
  return {
    config: () => config,
    poolStatus: () => pool,
    readUsage: async () => usage,
    readAnalytics: async () => report,
    readCatalog: async () => models,
    now: () => NOW,
    ...overrides,
  }
}

function contract(overrides: Partial<GoProviderContractOptions> = {}) {
  return createGoProviderContract(() => options(overrides), PROVIDER_CONTRACT_VERSION)
}

describe('the OpenCode Go provider contract', () => {
  it('publishes the plugin identity and the contract revision of the loaded kit', () => {
    const published = contract()
    expect(published.identity).toEqual({ id: 'dsh-opencode-go', title: 'DSH OpenCode Go' })
    expect(published.contractVersion).toBe(PROVIDER_CONTRACT_VERSION)
  })

  it('maps every configured account onto a lifecycle status', async () => {
    const accounts = await contract().accounts!()
    expect(accounts).toEqual([
      { id: 'primary', label: 'Primary', status: 'active', credentialSource: 'environment', credentialDetail: 'GO_PRIMARY' },
      { id: 'backup', label: 'Backup', status: 'disabled', credentialSource: 'environment', credentialDetail: 'GO_BACKUP' },
      { id: 'spare', label: 'Spare', status: 'cooldown', credentialSource: 'environment', credentialDetail: 'GO_SPARE' },
    ])
  })

  it('expresses the three Go allowance windows as a percentage of a hundred', async () => {
    const snapshots = await contract().quota!()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({
      providerId: 'dsh-opencode-go',
      accountId: 'primary',
      capturedAt: '2024-05-01T12:00:00.000Z',
    })
    expect(snapshots[0]!.windows).toEqual([
      { kind: 'cycle', label: 'Rolling', used: 12.5, limit: 100, resetsAt: '2024-05-01T18:00:00Z' },
      { kind: 'week', label: 'Weekly', used: 40, limit: 100, resetsAt: '2024-05-05T00:00:00Z' },
      { kind: 'month', label: 'Monthly', used: 99, limit: 100, resetsAt: '2024-06-01T00:00:00Z' },
    ])
  })

  it('scopes a quota question to one account', async () => {
    const requested: string[] = []
    const snapshots = await contract({
      readUsage: async ref => {
        requested.push(ref)
        return usage
      },
    }).quota!('backup')
    expect(requested).toEqual(['GO_BACKUP'])
    expect(snapshots[0]?.accountId).toBe('backup')
  })

  it('turns the analytics days inside the requested range into usage points', async () => {
    const ranges: string[] = []
    const series = await contract({
      readAnalytics: async (_ref, range) => {
        ranges.push(range)
        return report
      },
    }).usage!({ from: '2024-05-01', to: '2024-05-03' })
    expect(ranges).toEqual(['7d'])
    expect(series).toEqual([{
      providerId: 'dsh-opencode-go',
      accountId: 'primary',
      currency: 'USD',
      points: [{ date: '2024-05-01', requests: 2, inputTokens: 10, outputTokens: 4, costUsd: 2.5 }],
    }])
  })

  it.each([
    ['2024-05-01', '2024-05-01', 'today'],
    ['2024-05-01', '2024-05-07', '7d'],
    ['2024-05-01', '2024-05-30', '30d'],
    ['2024-05-01', '2024-07-01', '90d'],
  ])('reads the analytics period that covers %s..%s', async (from, to, expected) => {
    const ranges: string[] = []
    await contract({
      readAnalytics: async (_ref, range) => {
        ranges.push(range)
        return report
      },
    }).usage!({ from, to })
    expect(ranges).toEqual([expected])
  })

  it('maps the catalog and marks the models the plugin cannot offer', async () => {
    const catalog = await contract().catalog!()
    expect(catalog).toEqual([
      {
        id: 'go-fast',
        title: 'Go Fast',
        contextWindow: 262144,
        maxOutputTokens: 65536,
        inputPricePerMillion: 1.5,
        outputPricePerMillion: 6,
        vision: true,
        available: true,
      },
      { id: 'go-retired', title: 'Go Retired', available: false },
      { id: 'go-unconfigured', title: 'go-unconfigured', note: 'no configuration', available: false },
    ])
  })

  it('degrades a missing credential to an empty quota instead of failing the provider', async () => {
    const snapshots = await contract({
      readUsage: async () => {
        throw Object.assign(new Error('usage unavailable'), {
          code: 'opencode-go/usage-unavailable',
          details: { missingCredential: true },
        })
      },
    }).quota!()
    expect(snapshots).toEqual([])
  })

  it('degrades a known analytics refusal to an empty series', async () => {
    const series = await contract({
      readAnalytics: async () => {
        throw Object.assign(new Error('analytics unavailable'), {
          details: { reason: 'missing-credential' },
        })
      },
    }).usage!({ from: '2024-05-01', to: '2024-05-07' })
    expect(series).toEqual([])
  })

  it('keeps an unexpected upstream failure visible', async () => {
    await expect(contract({
      readUsage: async () => { throw new Error('upstream exploded') },
    }).quota!()).rejects.toThrow('upstream exploded')
  })
})

describe('publishing the OpenCode Go contract into the shared registry', () => {
  const contexts: Context[] = []

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    providerRegistry().clear()
  })

  it('registers the provider while the plugin is loaded and withdraws it on unload', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    installGoProviderContract(ctx, options())
    await expect.poll(() => providerRegistry().has('dsh-opencode-go')).toBe(true)
    expect(providerRegistry().get('dsh-opencode-go')?.identity.title).toBe('DSH OpenCode Go')
    await ctx.fiber.dispose()
    expect(providerRegistry().has('dsh-opencode-go')).toBe(false)
  })

  it('keeps the first registration when the plugin is mounted twice', async () => {
    const first = new Context()
    const second = new Context()
    contexts.push(first, second)
    installGoProviderContract(first, options())
    await expect.poll(() => providerRegistry().has('dsh-opencode-go')).toBe(true)
    installGoProviderContract(second, options())
    await new Promise<void>(done => setImmediate(done))
    expect(providerRegistry().size).toBe(1)
    await first.fiber.dispose()
    expect(providerRegistry().has('dsh-opencode-go')).toBe(true)
    await second.fiber.dispose()
    expect(providerRegistry().has('dsh-opencode-go')).toBe(false)
  })
})
