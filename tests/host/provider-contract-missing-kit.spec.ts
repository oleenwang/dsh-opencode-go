/**
 * Negative probe: the shared kit is an OPTIONAL peer.
 *
 * When the kit is not installed the plugin must still boot. This file mocks
 * the kit module away and asserts that the plugin neither throws nor logs an
 * error -- it only notes that the shared contract is not published.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

vi.mock('dsh-provider-kit', () => {
  throw new Error('dsh-provider-kit is not installed')
})

const { installGoProviderContract } = await import('../../src/host/provider-contract.ts')

describe('the plugin without the shared provider kit', () => {
  const contexts: Context[] = []

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  })

  it('keeps working and only notes that the contract is not published', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const infos: string[] = []
    const errors: string[] = []
    ctx.logger.info = ((message: string) => { infos.push(message) }) as typeof ctx.logger.info
    ctx.logger.error = ((message: string) => { errors.push(message) }) as typeof ctx.logger.error

    expect(() => installGoProviderContract(ctx, {
      config: () => ({ apiKeyEnv: 'GO_PRIMARY', accounts: [] }) as never,
      poolStatus: () => ({ accounts: [], eligibleRefs: [], configuredCount: 0, ready: false }),
      readUsage: async () => { throw new Error('not used') },
      readAnalytics: async () => { throw new Error('not used') },
      readCatalog: async () => [],
    })).not.toThrow()

    await new Promise<void>(done => setTimeout(done, 50))
    expect(infos.some(message => message.includes('shared provider kit is not installed'))).toBe(true)
    expect(errors).toEqual([])
  })
})
