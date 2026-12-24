import crypto from 'node:crypto'
import type {
  ApiKey,
  KeySelection,
  KeySelectionContext,
  KeyStatus,
  QuotaErrorSignal,
  RouterConfig,
  StoredApiKey,
  UpstreamName,
} from './types.js'
import { RoutingStrategy } from './types.js'
import type { StoredKeyRuntimeState } from '../storage/runtime-state-store.js'

export class KeyManager {
  private keys: ApiKey[] = []
  private roundRobinIndex = 0
  private weightedCursor = 0
  private readonly cooldownMs: number
  private readonly onChange?: () => void

  constructor(config?: Partial<RouterConfig>, onChange?: () => void) {
    this.cooldownMs = config?.cooldownMs ?? 5 * 60 * 60 * 1000
    this.onChange = onChange
  }

  getKeys(): ApiKey[] {
    return this.keys
  }

  getActiveKeys(upstream: UpstreamName = 'go'): ApiKey[] {
    const now = Date.now()
    return this.keys.filter(k => this.isAvailableFor(k, upstream, now))
  }

  // Whether the key can serve a request to this upstream right now. Only that
  // upstream's cooldown counts, and an expired one clears itself here.
  isAvailableFor(key: ApiKey, upstream: UpstreamName = 'go', now = Date.now()): boolean {
    if (!key.enabled) return false
    if (upstream === 'zen') {
      // status 'cooldown' is the Go cooldown, so it does not block Zen.
      if (key.status === 'exhausted' || key.status === 'error') return false
      if (!key.zenCooldownUntil) return true
      if (key.zenCooldownUntil > now) return false
      key.zenCooldownUntil = null
      this.onChange?.()
      return true
    }
    if (key.status === 'active') return true
    if (key.status === 'cooldown' && key.cooldownUntil && key.cooldownUntil <= now) {
      key.status = 'active'
      key.cooldownUntil = null
      this.onChange?.()
      return true
    }
    return false
  }

  getKeyById(id: string): ApiKey | undefined {
    return this.keys.find(k => k.id === id)
  }

  addKey(key: string, alias?: string, options?: Partial<StoredApiKey>): ApiKey {
    const id = options?.id || crypto.randomUUID()
    const entry: ApiKey = {
      id,
      key,
      alias: alias || `Key ${this.keys.length + 1}`,
      addedAt: options?.addedAt ?? Date.now(),
      enabled: options?.enabled ?? true,
      priority: this.normalizePriority(options?.priority),
      weight: this.normalizeWeight(options?.weight),
      status: 'active',
      cooldownUntil: null,
      zenCooldownUntil: null,
      consecutiveErrors: 0,
      tokensUsed: 0,
      costAccumulated: 0,
      quotaErrorCount: 0,
      lastQuotaError: null,
      requestCount: 0,
      successCount: 0,
      errorCount: 0,
      averageLatencyMs: 0,
      lastUsedAt: null,
      lastStatusCode: null,
      lastModel: null,
      lastSessionId: null,
    }
    this.keys.push(entry)
    this.sortKeys()
    this.onChange?.()
    return entry
  }

  loadStoredKeys(keys: StoredApiKey[]): void {
    this.keys = []
    for (const entry of keys) {
      this.addKey(entry.key, entry.alias, entry)
    }
  }

  loadRuntimeState(states: StoredKeyRuntimeState[]): void {
    const byId = new Map(states.map((entry) => [entry.id, entry]))
    for (const key of this.keys) {
      const state = byId.get(key.id)
      if (!state) continue

      key.status = this.normalizeStatus(state.status)
      key.cooldownUntil = typeof state.cooldownUntil === 'number' ? state.cooldownUntil : null
      key.zenCooldownUntil = typeof state.zenCooldownUntil === 'number' ? state.zenCooldownUntil : null
      key.consecutiveErrors = this.normalizeNumber(state.consecutiveErrors)
      key.tokensUsed = this.normalizeNumber(state.tokensUsed)
      key.costAccumulated = this.normalizeNumber(state.costAccumulated)
      key.quotaErrorCount = this.normalizeNumber(state.quotaErrorCount)
      key.lastQuotaError = this.normalizeQuotaError(state.lastQuotaError)
      key.requestCount = this.normalizeNumber(state.requestCount)
      key.successCount = this.normalizeNumber(state.successCount)
      key.errorCount = this.normalizeNumber(state.errorCount)
      key.averageLatencyMs = this.normalizeNumber(state.averageLatencyMs)
      key.lastUsedAt = typeof state.lastUsedAt === 'number' ? state.lastUsedAt : null
      key.lastStatusCode = typeof state.lastStatusCode === 'number' ? state.lastStatusCode : null
      key.lastModel = typeof state.lastModel === 'string' ? state.lastModel : null
      key.lastSessionId = typeof state.lastSessionId === 'string' ? state.lastSessionId : null
    }
  }

  removeKey(id: string): boolean {
    const idx = this.keys.findIndex(k => k.id === id)
    if (idx === -1) return false
    this.keys.splice(idx, 1)
    if (this.roundRobinIndex >= this.keys.length) {
      this.roundRobinIndex = 0
    }
    this.onChange?.()
    return true
  }

  reorderKeys(orderedIds: string[]): boolean {
    if (orderedIds.length !== this.keys.length) return false
    const byId = new Map(this.keys.map((key) => [key.id, key]))
    const known = new Set(this.keys.map((key) => key.id))
    for (const id of orderedIds) {
      if (!known.has(id)) return false
    }
    const next: ApiKey[] = []
    for (let i = 0; i < orderedIds.length; i++) {
      const key = byId.get(orderedIds[i])!
      key.priority = i + 1
      next.push(key)
    }
    this.keys = next
    if (this.roundRobinIndex >= this.keys.length) {
      this.roundRobinIndex = 0
    }
    this.onChange?.()
    return true
  }

  setKeyMaterial(id: string, newKey: string): ApiKey | null {
    const key = this.getKeyById(id)
    if (!key) return null
    const trimmed = newKey.trim()
    if (!trimmed) return null
    key.key = trimmed
    this.onChange?.()
    return key
  }

  getNextKey(strategy: RoutingStrategy, context: KeySelectionContext = {}): KeySelection | null {
    const active = this.getCandidateKeys(context)
    if (active.length === 0) return null

    switch (strategy) {
      case RoutingStrategy.PRIORITY_FAILOVER: {
        const key = this.sortByPriority(active)[0]
        return { key, reason: `Priority failover selected highest priority key (${key.alias}).` }
      }
      case RoutingStrategy.ROUND_ROBIN: {
        const key = active[this.roundRobinIndex % active.length]
        this.roundRobinIndex = (this.roundRobinIndex + 1) % active.length
        return { key, reason: `Round robin advanced to ${key.alias}.` }
      }
      case RoutingStrategy.WEIGHTED_ROUND_ROBIN: {
        const weighted = this.buildWeightedPool(active)
        const key = weighted[this.weightedCursor % weighted.length]
        this.weightedCursor = (this.weightedCursor + 1) % weighted.length
        return { key, reason: `Weighted cycle selected ${key.alias} using weight ${key.weight}.` }
      }
    }
  }

  markExhausted(id: string, cooldownMs: number, signal?: QuotaErrorSignal, upstream: UpstreamName = 'go'): void {
    const key = this.getKeyById(id)
    if (!key) return
    const until = Date.now() + cooldownMs
    if (upstream === 'zen') {
      key.zenCooldownUntil = until
    } else {
      key.status = 'cooldown'
      key.cooldownUntil = until
    }
    if (signal) {
      key.quotaErrorCount += 1
      key.lastQuotaError = signal
    }
    this.onChange?.()
  }

  clearQuotaError(id: string): void {
    const key = this.getKeyById(id)
    if (!key) return
    if (key.quotaErrorCount === 0 && key.lastQuotaError === null) return
    key.quotaErrorCount = 0
    key.lastQuotaError = null
    this.onChange?.()
  }

  markError(id: string): void {
    const key = this.getKeyById(id)
    if (!key) return
    key.consecutiveErrors++
    this.onChange?.()
  }

  resetCooldown(id: string): void {
    const key = this.getKeyById(id)
    if (!key) return
    key.status = 'active'
    key.cooldownUntil = null
    key.zenCooldownUntil = null
    key.consecutiveErrors = 0
    this.clearQuotaError(id)
  }

  setEnabled(id: string, enabled: boolean): ApiKey | null {
    const key = this.getKeyById(id)
    if (!key) return null
    key.enabled = enabled
    if (!enabled) {
      key.cooldownUntil = null
      key.zenCooldownUntil = null
    } else if (key.status === 'cooldown' && key.cooldownUntil && key.cooldownUntil <= Date.now()) {
      key.status = 'active'
      key.cooldownUntil = null
    }
    this.sortKeys()
    this.onChange?.()
    return key
  }

  updateKeySettings(id: string, updates: Partial<Pick<ApiKey, 'alias' | 'enabled' | 'priority' | 'weight'>>): ApiKey | null {
    const key = this.getKeyById(id)
    if (!key) return null

    if (typeof updates.alias === 'string' && updates.alias.trim()) {
      key.alias = updates.alias.trim()
    }
    if (typeof updates.enabled === 'boolean') {
      key.enabled = updates.enabled
    }
    if (typeof updates.priority === 'number') {
      key.priority = this.normalizePriority(updates.priority)
    }
    if (typeof updates.weight === 'number') {
      key.weight = this.normalizeWeight(updates.weight)
    }

    this.sortKeys()
    this.onChange?.()
    return key
  }

  recordRequest(id: string, details: {
    statusCode: number
    durationMs: number
    model?: string | null
    sessionId?: string | null
    successful: boolean
  }): void {
    const key = this.getKeyById(id)
    if (!key) return

    key.requestCount++
    if (details.successful) {
      key.successCount++
    } else {
      key.errorCount++
    }
    key.averageLatencyMs = key.requestCount === 1
      ? details.durationMs
      : ((key.averageLatencyMs * (key.requestCount - 1)) + details.durationMs) / key.requestCount
    key.lastUsedAt = Date.now()
    key.lastStatusCode = details.statusCode
    key.lastModel = details.model ?? key.lastModel
    key.lastSessionId = details.sessionId ?? key.lastSessionId
    this.onChange?.()
  }

  toStoredEntries(): StoredApiKey[] {
    return this.keys.map((key) => ({
      id: key.id,
      key: key.key,
      alias: key.alias,
      addedAt: key.addedAt,
      enabled: key.enabled,
      priority: key.priority,
      weight: key.weight,
    }))
  }

  exportRuntimeState(): StoredKeyRuntimeState[] {
    return this.keys.map((key) => ({
      id: key.id,
      status: key.status,
      cooldownUntil: key.cooldownUntil,
      zenCooldownUntil: key.zenCooldownUntil,
      consecutiveErrors: key.consecutiveErrors,
      tokensUsed: key.tokensUsed,
      costAccumulated: key.costAccumulated,
      quotaErrorCount: key.quotaErrorCount,
      lastQuotaError: key.lastQuotaError,
      requestCount: key.requestCount,
      successCount: key.successCount,
      errorCount: key.errorCount,
      averageLatencyMs: key.averageLatencyMs,
      lastUsedAt: key.lastUsedAt,
      lastStatusCode: key.lastStatusCode,
      lastModel: key.lastModel,
      lastSessionId: key.lastSessionId,
    }))
  }

  private getCandidateKeys(context: KeySelectionContext): ApiKey[] {
    const excluded = context.excludeKeyIds ?? new Set<string>()
    return this.getActiveKeys(context.upstream).filter((key) => !excluded.has(key.id))
  }

  private sortKeys(): void {
    this.keys.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority
      return a.addedAt - b.addedAt
    })
  }

  private sortByPriority(keys: ApiKey[]): ApiKey[] {
    return [...keys].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority
      return a.addedAt - b.addedAt
    })
  }

  private buildWeightedPool(keys: ApiKey[]): ApiKey[] {
    const sorted = this.sortByPriority(keys)
    const pool: ApiKey[] = []
    for (const key of sorted) {
      for (let i = 0; i < key.weight; i++) {
        pool.push(key)
      }
    }
    return pool.length ? pool : sorted
  }

  private normalizePriority(value?: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 1
    return Math.max(1, Math.round(value))
  }

  private normalizeWeight(value?: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 1
    return Math.max(1, Math.round(value))
  }

  private normalizeNumber(value?: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0
    return value
  }

  private normalizeStatus(value?: string): KeyStatus {
    if (value === 'active' || value === 'cooldown' || value === 'exhausted' || value === 'error') {
      return value
    }
    return 'active'
  }

  private normalizeQuotaError(value: unknown): QuotaErrorSignal | null {
    if (!value || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    const statusCode = Number(v.statusCode)
    const occurredAt = Number(v.occurredAt)
    const cooldownMs = Number(v.cooldownMs)
    if (!Number.isFinite(statusCode) || !Number.isFinite(occurredAt) || !Number.isFinite(cooldownMs)) return null
    const resetAtRaw = Number(v.resetAt)
    const resetAt = Number.isFinite(resetAtRaw) && resetAtRaw > 0 ? resetAtRaw : null
    return {
      statusCode,
      occurredAt,
      cooldownMs,
      resetAt,
      message: typeof v.message === 'string' ? v.message : '',
    }
  }
}
