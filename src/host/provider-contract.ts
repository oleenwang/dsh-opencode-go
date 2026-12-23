/**
 * Adapter between the OpenCode Go plugin and the shared provider kit.
 *
 * The kit owns a protocol-neutral contract (accounts, quota, usage and model
 * catalog) and a process-wide registry that any consumer can read. This
 * module maps the data the plugin already owns onto that contract. It adds no
 * HTTP call site: every value comes from the `/usage` endpoint, the official
 * usage history and the model catalog the plugin already reads.
 *
 * The kit is an optional peer. It is loaded lazily, so a profile without the
 * kit keeps working: the plugin only loses the shared contract snapshot and
 * logs one warning.
 *
 * Failure policy: the registry turns a throwing contract method into a failed
 * entry for the whole provider, which would also hide the accounts and the
 * catalog. Known upstream refusals (a missing credential, an unsupported
 * gateway, an account that no longer exists) therefore degrade to an empty
 * result, while unexpected failures are rethrown so the problem stays visible.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ProviderAccount,
  ProviderContract,
  ProviderModel,
  QuotaSnapshot,
  RegistrationDisposer,
  UsageRange,
  UsageSeries,
} from 'dsh-provider-kit'
import {
  accountsOf,
  DISPLAY_NAME,
  previewRefOf,
  PROVIDER_ID,
  type AccountPoolStatus,
  type AnalyticsRange,
  type AnalyticsReport,
  type GoAccount,
  type GoUsage,
  type OpencodeGoConfig,
} from '../shared/contracts.ts'

const DAY_MS = 86_400_000

/** The cost unit of the analytics report: one unit is 1e-8 USD. */
const COST_UNITS_PER_USD = 1e8

/** Analytics refusals that mean "this provider has no data here". */
const DEGRADED_ANALYTICS_REASONS: ReadonlySet<string> = new Set([
  'missing-credential',
  'credential-unavailable',
  'unsupported-gateway',
  'unknown-account',
])

/** One model of the plugin's catalog, reduced to what the contract needs. */
export interface GoContractModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  price?: { input: number; output: number }
  input?: readonly ('text' | 'image')[]
  deprecated?: boolean
  configurationMissing?: boolean
  note?: string
}

/**
 * Everything the adapter needs from the plugin.
 *
 * The callbacks are the plugin's own data sources; the adapter never opens a
 * connection of its own.
 */
export interface GoProviderContractOptions {
  /** The current plugin configuration. */
  config(): OpencodeGoConfig
  /** The live account pool status. */
  poolStatus(): AccountPoolStatus
  /** The quota windows of one account. */
  readUsage(ref: string): Promise<GoUsage>
  /** The official usage history of one account. */
  readAnalytics(ref: string, range: AnalyticsRange, includeDays: boolean): Promise<AnalyticsReport>
  /** The model catalog of the current gateway. */
  readCatalog(): Promise<readonly GoContractModel[]>
  /** The clock, for reproducible snapshots. */
  now?(): number
}

interface FailureShape {
  code?: unknown
  details?: { reason?: unknown; missingCredential?: unknown }
}

function failureOf(error: unknown): FailureShape {
  if (typeof error !== 'object' || error === null) return {}
  return error as FailureShape
}

function isMissingCredential(error: unknown): boolean {
  const failure = failureOf(error)
  return failure.code === 'opencode-go/usage-unavailable' && failure.details?.missingCredential === true
}

function isDegradedAnalytics(error: unknown): boolean {
  const reason = failureOf(error).details?.reason
  return typeof reason === 'string' && DEGRADED_ANALYTICS_REASONS.has(reason)
}

/** The account a quota or usage question is about. */
function accountOf(options: GoProviderContractOptions, accountId?: string): GoAccount | undefined {
  const config = options.config()
  const accounts = accountsOf(config)
  if (accountId !== undefined) {
    return accounts.find(account => account.id === accountId)
      ?? accounts.find(account => account.apiKeyEnv === accountId)
  }
  const ref = previewRefOf(config)
  return accounts.find(account => account.apiKeyEnv === ref)
    ?? accounts.find(account => account.enabled !== false)
    ?? accounts[0]
}

function goAccounts(options: GoProviderContractOptions): ProviderAccount[] {
  const pool = options.poolStatus()
  const states = new Map(pool.accounts.map(account => [account.ref, account.state]))
  const cooling = new Set(pool.coolingRefs ?? [])
  return accountsOf(options.config()).map(account => {
    const state = states.get(account.apiKeyEnv)
    const status: ProviderAccount['status'] = account.enabled === false ? 'disabled'
      : cooling.has(account.apiKeyEnv) ? 'cooldown'
      : state === 'configured' ? 'active'
      : 'unknown'
    return {
      id: account.id,
      label: account.name,
      status,
      credentialSource: 'environment',
      credentialDetail: account.apiKeyEnv,
    }
  })
}

async function goQuota(options: GoProviderContractOptions, accountId?: string): Promise<QuotaSnapshot[]> {
  const account = accountOf(options, accountId)
  if (!account) return []
  let usage: GoUsage
  try {
    usage = await options.readUsage(account.apiKeyEnv)
  } catch (error) {
    if (isMissingCredential(error)) return []
    throw error
  }
  return [{
    providerId: PROVIDER_ID,
    accountId: account.id,
    windows: [
      { kind: 'cycle', label: 'Rolling', used: usage.rolling.percent, limit: 100, resetsAt: usage.rolling.resetsAt },
      { kind: 'week', label: 'Weekly', used: usage.weekly.percent, limit: 100, resetsAt: usage.weekly.resetsAt },
      { kind: 'month', label: 'Monthly', used: usage.monthly.percent, limit: 100, resetsAt: usage.monthly.resetsAt },
    ],
    capturedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
  }]
}

/** The analytics period that covers the requested range. */
function analyticsRangeOf(range: UsageRange): AnalyticsRange {
  const from = Date.parse(`${range.from}T00:00:00Z`)
  const to = Date.parse(`${range.to}T00:00:00Z`)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 'today'
  const days = Math.round((to - from) / DAY_MS) + 1
  if (days <= 1) return 'today'
  if (days <= 7) return '7d'
  if (days <= 30) return '30d'
  return '90d'
}

async function goUsage(options: GoProviderContractOptions, range: UsageRange): Promise<UsageSeries[]> {
  const account = accountOf(options)
  if (!account) return []
  let report: AnalyticsReport
  try {
    report = await options.readAnalytics(account.apiKeyEnv, analyticsRangeOf(range), true)
  } catch (error) {
    if (isDegradedAnalytics(error)) return []
    throw error
  }
  const points = (report.byDay ?? [])
    .filter(day => day.day >= range.from && day.day <= range.to)
    .map(day => ({
      date: day.day,
      requests: Number(day.requests),
      inputTokens: Number(day.inputTokens),
      outputTokens: Number(day.outputTokens),
      costUsd: Number(day.costMicroCents) / COST_UNITS_PER_USD,
    }))
  return [{ providerId: PROVIDER_ID, accountId: account.id, currency: 'USD', points }]
}

async function goCatalog(options: GoProviderContractOptions): Promise<ProviderModel[]> {
  const models = await options.readCatalog()
  return models.map(model => ({
    id: model.id,
    ...(model.name === undefined ? {} : { title: model.name }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxTokens === undefined ? {} : { maxOutputTokens: model.maxTokens }),
    ...(model.price === undefined ? {} : {
      inputPricePerMillion: model.price.input,
      outputPricePerMillion: model.price.output,
    }),
    ...(model.input === undefined ? {} : { vision: model.input.includes('image') }),
    ...(model.note === undefined ? {} : { note: model.note }),
    available: model.configurationMissing !== true && model.deprecated !== true,
  }))
}

/**
 * Build the contract for a given contract revision.
 *
 * The revision is a parameter because the kit is loaded at runtime; its
 * `PROVIDER_CONTRACT_VERSION` is only known once the import resolved.
 *
 * @param resolve - returns the options the contract reads on every call, so a
 *   remounted plugin keeps serving the current configuration.
 * @param contractVersion - the contract revision the kit implements.
 */
export function createGoProviderContract(resolve: () => GoProviderContractOptions, contractVersion: number): ProviderContract {
  return {
    identity: { id: PROVIDER_ID, title: DISPLAY_NAME },
    contractVersion,
    accounts: async () => goAccounts(resolve()),
    quota: async accountId => goQuota(resolve(), accountId),
    usage: async range => goUsage(resolve(), range),
    catalog: async () => goCatalog(resolve()),
  }
}

interface Mount {
  readonly options: GoProviderContractOptions
}

const mounts = new Map<string, Mount[]>()
const registrations = new Map<string, { contract: ProviderContract; dispose: RegistrationDisposer }>()

function activeOptions(id: string): GoProviderContractOptions | undefined {
  const stack = mounts.get(id)
  return stack?.[stack.length - 1]?.options
}

/**
 * Publish the provider contract for as long as the plugin is loaded.
 *
 * The registration is withdrawn when the last mount goes away. A second
 * mount of the plugin reuses the first registration instead of failing on the
 * duplicate provider id.
 *
 * The shared kit is an optional peer, so it is imported lazily. When the kit
 * is missing the plugin keeps working; it only loses the shared snapshot and
 * logs one warning.
 *
 * @param ctx - the plugin context the registration is bound to.
 * @param options - the plugin data sources the contract reads.
 * The registration is withdrawn when the last mount goes away.
 */
export function installGoProviderContract(ctx: Context, options: GoProviderContractOptions): void {
  ctx.effect(() => {
    const mount: Mount = { options }
    const stack = mounts.get(PROVIDER_ID) ?? []
    stack.push(mount)
    mounts.set(PROVIDER_ID, stack)
    let cancelled = false
    void loadProviderKit().then(kit => {
      if (cancelled) return
      if (kit === undefined) {
        ctx.logger.info('llm-opencode-go: the shared provider kit is not installed; the provider contract is not published')
        return
      }
      // A second mount keeps the first registration; it does not publish twice.
      if (registrations.has(PROVIDER_ID)) return
      const contract = createGoProviderContract(() => {
        const active = activeOptions(PROVIDER_ID)
        if (!active) throw new Error('The OpenCode Go provider contract is not mounted')
        return active
      }, kit.PROVIDER_CONTRACT_VERSION)
      try {
        registrations.set(PROVIDER_ID, { contract, dispose: kit.registerProvider(contract) })
      } catch (error) {
        if (error instanceof kit.ProviderRegistrationError && /already registered/.test(error.message)) return
        ctx.logger.warn(`llm-opencode-go: could not publish the shared provider contract: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    return () => {
      cancelled = true
      const active = mounts.get(PROVIDER_ID)
      if (active) {
        const index = active.indexOf(mount)
        if (index >= 0) active.splice(index, 1)
        if (active.length === 0) mounts.delete(PROVIDER_ID)
      }
      if (mounts.has(PROVIDER_ID)) return
      const registration = registrations.get(PROVIDER_ID)
      registrations.delete(PROVIDER_ID)
      registration?.dispose()
    }
  })
}

/**
 * The shared kit, loaded at runtime.
 *
 * The kit is an OPTIONAL peer: a profile that has not installed it must
 * still boot this provider. The module is therefore fetched lazily and a
 * failure is reported as "no kit", never as a broken plugin.
 */
export type ProviderKitModule = typeof import('dsh-provider-kit')

let kitPromise: Promise<ProviderKitModule | undefined> | undefined

/**
 * Fetch the shared kit, or report that it is absent.
 *
 * @returns the kit module, or `undefined` when it cannot be loaded.
 */
export async function loadProviderKit(): Promise<ProviderKitModule | undefined> {
  kitPromise ??= import('dsh-provider-kit').then(kit => kit as ProviderKitModule).catch(() => undefined)
  return kitPromise
}
