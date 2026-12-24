import crypto from 'node:crypto'
import http from 'node:http'
import type { KeyManager } from '../router/key-manager.js'
import type { CircuitBreaker } from '../router/circuit-breaker.js'
import type { QuotaTracker } from '../router/quota-tracker.js'
import { LogStream } from '../logging/log-stream.js'
import type { AppLogger } from '../logging/logger.js'
import { NtfyNotifier } from '../notification/ntfy.js'
import {
  CircuitState,
  RoutingStrategy,
  normalizeRoutingStrategy,
  type ApiKey,
  type KeySelection,
  type QuotaErrorSignal,
  type UpstreamName,
} from '../router/types.js'
import { isClientAuthorized } from '../auth.js'
import { deriveConversationId } from './session-id.js'
import { buildUpstreamHeaders, extractCacheHeaders } from './header-passthrough.js'
import { isChatCompletionsPath, toResponsesPath, toResponsesRequestBody } from './zen-responses.js'
import { adapterForPath, chatAdapter, type ResponsesAdapter, type StreamTranslator } from './responses-adapter.js'
import { isQuota429, resolveCooldownMs } from './quota-detector.js'
import { parseUsageData } from './response-parser.js'
import { estimateCost } from './rate-card.js'
import { SessionAffinityStore } from './session-affinity.js'

export interface ProxyServerConfig {
  port: number
  upstreamUrl: string
  upstreamUrlZen: string
  requestTimeoutMs: number
  upstreamHungTimeoutMs: number
  fallbackCooldownMs: number
  keepAliveTimeoutMs: number
  headersTimeoutMs: number
  /** When set, clients must present it; their own credentials are replaced by pooled keys anyway. */
  clientToken?: string
  /** Go models served through the Responses API; chat and Messages requests for them are translated. */
  goResponsesModels?: string[]
  /** How long the merged /v1/models catalog is reused. Default 60s. */
  modelsCacheTtlMs?: number
}

const MODELS_CACHE_TTL_MS = 60_000

interface ModelList {
  object: string
  data: unknown[]
}

interface RequestPreparation {
  body: string | undefined
  model: string | null
  stream: boolean
}

interface RoutingDecision {
  key: ApiKey
  reason: string
  strategy: RoutingStrategy
  selectedBySession: boolean
}

function buildUpstreamUrl(upstreamUrl: string, requestUrl?: string): string {
  const upstream = new URL(upstreamUrl)
  const incomingPath = requestUrl?.split('?')[0] || '/'
  const basePath = upstream.pathname.replace(/\/+$/, '')
  const needsVersionPrefix = !incomingPath.startsWith('/v1/') && incomingPath !== '/v1'
  const normalizedPath = needsVersionPrefix ? `/v1${incomingPath}` : incomingPath
  const withoutDuplicateVersion = basePath.endsWith('/v1') && normalizedPath.startsWith('/v1')
    ? normalizedPath.slice(3) || '/'
    : normalizedPath
  const upstreamPath = `${basePath}${withoutDuplicateVersion}`
  const search = requestUrl?.includes('?') ? `?${requestUrl.split('?').slice(1).join('?')}` : ''

  return `${upstream.origin}${upstreamPath}${search}`
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (!value) return undefined
  return Array.isArray(value) ? value[0] : value
}

function createProxySessionId(seed: string): string {
  return `router-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)}`
}

// No request body size limit. The proxy runs on the same machine as
// OpenCode and mirrors its behaviour: OpenCode imposes no limit on
// the request body either. The upstream provider still applies its
// own hard cap (100 MB for the Anthropic Messages API), so anything
// larger than that will be rejected upstream regardless.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'te',
  'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
])

export class ProxyServer {
  private server?: http.Server
  private readonly config: ProxyServerConfig
  private readonly sessionAffinity: SessionAffinityStore
  // Models whose native zen chat/completions route 500s and that therefore
  // must use the Responses API. Learned on the first 500 per model per
  // process; a restart forgets it and re-learns if Zen ever fixes the route.
  private readonly zenResponsesModelMemo = new Map<string, boolean>()
  private readonly modelListCache = new Map<string, { keyIds: string; expiresAt: number; list: Promise<ModelList | null> }>()
  private readonly responsesModels: Set<string>

  constructor(
    config: ProxyServerConfig,
    private keyManager: KeyManager,
    private circuitBreaker: CircuitBreaker,
    private quotaTracker: QuotaTracker,
    private logStream: LogStream,
    private logger: AppLogger,
    private getStrategy: () => RoutingStrategy,
    private notifier: NtfyNotifier = new NtfyNotifier(),
  ) {
    this.config = config
    this.responsesModels = new Set(config.goResponsesModels ?? [])
    this.sessionAffinity = new SessionAffinityStore()
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleRequest(req, res))
      this.server.keepAliveTimeout = this.config.keepAliveTimeoutMs
      this.server.headersTimeout = this.config.headersTimeoutMs
      this.server.requestTimeout = this.config.requestTimeoutMs > 0
        ? this.config.requestTimeoutMs
        : 0
      this.server.on('error', (err) => reject(err))
      // Loopback only: the proxy injects pooled keys and has no client auth.
      this.server.listen(this.config.port, '127.0.0.1', () => resolve())
    })
  }

  // One slow or dead key must not delay every catalog request, so the union is
  // reused for a short TTL. Concurrent misses share one fetch, and a fetch that
  // fails on every key is not cached.
  private mergedModelList(
    upstreamName: UpstreamName,
    upstreamUrl: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<ModelList | null> {
    const keys = this.keyManager.getActiveKeys(upstreamName)
    // Compared on read so an added, removed or drained key shows up at once.
    const keyIds = keys.map((key) => key.id).join(',')
    const cached = this.modelListCache.get(upstreamUrl)
    const forceRefresh = /\bno-cache\b/i.test(getHeader(headers, 'cache-control') ?? '')
    if (cached && !forceRefresh && cached.keyIds === keyIds && cached.expiresAt > Date.now()) return cached.list

    const entry = { keyIds, expiresAt: Infinity, list: this.fetchMergedModelList(keys, upstreamUrl, headers) }
    this.modelListCache.set(upstreamUrl, entry)
    void entry.list.then((list) => {
      if (list) entry.expiresAt = Date.now() + (this.config.modelsCacheTtlMs ?? MODELS_CACHE_TTL_MS)
      else if (this.modelListCache.get(upstreamUrl) === entry) this.modelListCache.delete(upstreamUrl)
    })
    return entry.list
  }

  private async fetchMergedModelList(
    keys: ApiKey[],
    upstreamUrl: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<ModelList | null> {
    const byId = new Map<string, unknown>()
    const host = new URL(upstreamUrl).host
    await Promise.all(keys.map(async (key) => {
      try {
        const url = buildUpstreamUrl(upstreamUrl, '/v1/models')
        const r = await fetch(url, {
          method: 'GET',
          headers: buildUpstreamHeaders(headers, key.key, host),
          signal: AbortSignal.timeout(15000),
        })
        if (!r.ok) return
        const j = (await r.json()) as { data?: Array<Record<string, unknown>> }
        for (const m of j.data ?? []) {
          const id = m.id as string | undefined
          if (id && !byId.has(id)) byId.set(id, m)
        }
      } catch {
        // One key failing must not empty the catalog; the others still serve.
      }
    }))
    if (!byId.size) return null
    return { object: 'list', data: [...byId.values()] }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isClientAuthorized(req.headers, this.config.clientToken)) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      req.resume()
      return
    }

    const targetPath = req.url?.split('?')[0] || '/'
    const isZenRequest = targetPath === '/zen' || targetPath.startsWith('/zen/')
    const upstreamName: UpstreamName = isZenRequest ? 'zen' : 'go'
    const upstreamUrl = isZenRequest ? this.config.upstreamUrlZen : this.config.upstreamUrl
    const upstream = new URL(upstreamUrl)
    if (isZenRequest && req.url) {
      req.url = req.url.replace(/^\/zen(\/|$)/, '/')
    }
    // Zen's free models are split: some serve only chat/completions (laguna,
    // nemotron), others only the Responses API (the muse contributor models).
    // Unknown models start native and are switched to /responses only when the
    // upstream proves their chat/completions route is dead; a model remembered
    // here is translated up front so it pays no second round trip.
    let translateZenResponses: boolean = false
    // The adapter that serves this request from the upstream Responses API, set
    // for Zen's Responses-only models and for the configured Go models.
    let adapter: ResponsesAdapter | null = null
    const headers = req.headers as Record<string, string | string[] | undefined>
    const body = await this.readBody(req)
    if (body === null) {
      // readBody returns null only when the client disconnected or the
      // request stream errored before the body was received. The
      // proxy no longer rejects oversized bodies; the upstream
      // provider's own hard cap (e.g. 100 MB for Anthropic) is the
      // de-facto ceiling.
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Client closed request before body was received' }))
      return
    }

    let requestBody = body
    const isZenChatCompletions = isZenRequest && req.method === 'POST' && req.url && isChatCompletionsPath(req.url.split('?')[0])
    const requestModel = this.extractModelName(body)
    if (isZenChatCompletions && requestModel && req.url && this.zenResponsesModelMemo.has(requestModel)) {
      const translatedBody = toResponsesRequestBody(body)
      if (translatedBody) {
        requestBody = translatedBody
        req.url = toResponsesPath(req.url)
        translateZenResponses = true
        adapter = chatAdapter({ native: false })
      }
    }
    // Go models served through the Responses API so the per-message `phase` tag
    // reaches them; `*` in the list means every model. A request that cannot be
    // translated is forwarded untouched.
    const servedViaResponses = Boolean(requestModel) && (this.responsesModels.has('*') || this.responsesModels.has(requestModel as string))
    if (!isZenRequest && req.method === 'POST' && req.url && requestModel && servedViaResponses) {
      const goAdapter = adapterForPath(targetPath)
      const translatedBody = goAdapter?.translateRequest(body)
      if (goAdapter && translatedBody) {
        requestBody = translatedBody
        req.url = goAdapter.upstreamUrl(req.url)
        adapter = goAdapter
      } else if (goAdapter) {
        // Without the translation the model loses its phase tags, so a request
        // that falls back to pass-through is worth a log line.
        this.logStream.emit(this.logger, 'warn', `Translation skipped for "${requestModel}": request has content with no Responses equivalent`, {
          method: req.method,
          path: targetPath,
          model: requestModel,
          upstream: 'go',
        })
      }
    }
    const isGoTranslated = adapter !== null && !isZenRequest

    // Model catalogs are per-workspace: a model enabled on one pooled key may be
    // absent from another key's catalog. Serve the models list as the union
    // across keys, so newly enabled or released models appear without a restart.
    // Falls through to single-key forwarding if every catalog fetch fails.
    if (req.method === 'GET' && (targetPath === '/v1/models' || targetPath === '/zen/v1/models')) {
      const merged = await this.mergedModelList(upstreamName, upstreamUrl, headers)
      if (merged) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(merged))
        return
      }
    }

    // A translated Go body is a Responses request: stream_options does not exist there.
    let prepared = this.prepareRequest(requestBody, isGoTranslated ? '/responses' : targetPath)
    const cacheHeaders = extractCacheHeaders(headers)
    const sessionKey = this.sessionAffinity.extractSessionKey(headers)
    const upstreamSessionId = getHeader(headers, 'x-session-id')
      ?? (getHeader(headers, 'prompt-cache-key') ? createProxySessionId(getHeader(headers, 'prompt-cache-key')!) : undefined)

    const attemptedKeyIds = new Set<string>()
    // A 5xx that repeats on a second key is a property of the request or the
    // upstream, not of the key: the same body failed the same way with
    // different credentials. Only the first 5xx of a request counts against a
    // key's circuit breaker, so one unroutable model cannot open every breaker
    // in the pool and take healthy keys out of rotation for unrelated traffic.
    let upstreamServerErrorSeen = false
    const totalKeys = this.keyManager.getActiveKeys(upstreamName).length
    const maxAttempts = totalKeys || 1
    let lastError = 'All API keys exhausted'

    const upstreamAbortController = new AbortController()
    let upstreamClientCloseHandler: (() => void) | null = null
    const onClientClose = () => {
      if (!upstreamAbortController.signal.aborted) {
        upstreamAbortController.abort(new Error('client disconnected'))
      }
    }
    if (!res.closed) {
      res.once('close', onClientClose)
      upstreamClientCloseHandler = onClientClose
    } else {
      onClientClose()
    }
    if (this.config.requestTimeoutMs > 0) {
      const requestTimeoutSignal = AbortSignal.timeout(this.config.requestTimeoutMs)
      requestTimeoutSignal.addEventListener('abort', () => {
        if (!upstreamAbortController.signal.aborted) {
          upstreamAbortController.abort(requestTimeoutSignal.reason)
        }
      })
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (upstreamAbortController.signal.aborted) {
        return
      }
      const decision = this.selectKey(sessionKey, attemptedKeyIds, upstreamName)

      if (!decision) {
        if (this.keyManager.getKeys().some((key) => key.enabled)) {
          await this.notifier.allKeysExhausted(this.keyManager.getKeys().filter((key) => key.enabled).length)
        }
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'No active API keys available' }))
        return
      }

      const { key, reason, strategy, selectedBySession } = decision

      if (!this.circuitBreaker.isAvailable(key.id)) {
        attemptedKeyIds.add(key.id)
        continue
      }

      const upstreamHeaders = buildUpstreamHeaders(headers, key.key, upstream.host)
      Object.assign(upstreamHeaders, cacheHeaders)
      if (upstreamSessionId) {
        upstreamHeaders['x-session-id'] = upstreamSessionId
      }
      // Go refuses POSTs without x-opencode-session; fill it in for clients that do not send one.
      if (!isZenRequest && req.method === 'POST' && !getHeader(headers, 'x-opencode-session')) {
        upstreamHeaders['x-opencode-session'] = upstreamSessionId ?? deriveConversationId(body)
      }

      const startTime = Date.now()
      let upstreamHungTimer = this.config.upstreamHungTimeoutMs > 0
        ? setTimeout(() => {
            if (!upstreamAbortController.signal.aborted) {
              upstreamAbortController.abort(new Error('upstream hung (no response within UPSTREAM_HUNG_TIMEOUT_MS)'))
            }
          }, this.config.upstreamHungTimeoutMs)
        : undefined

      try {
        const fetchUrl = buildUpstreamUrl(upstreamUrl, req.url)
        let upstreamRes = await fetch(fetchUrl, {
          method: req.method ?? 'GET',
          headers: upstreamHeaders,
          body: req.method !== 'GET' && req.method !== 'HEAD' ? prepared.body : undefined,
          signal: upstreamAbortController.signal,
        })
        if (upstreamHungTimer) clearTimeout(upstreamHungTimer)

        let duration = Date.now() - startTime
        let responseTextPromise = upstreamRes.clone().text().catch(() => '')

        // A zen chat/completions request that 500s on its native endpoint may
        // belong to a model only the Responses API can serve (the free
        // contributor models). Retry ONCE in translated form on the SAME key:
        // a protocol switch is not a key failure, so it must not consume a
        // key-failover attempt. The per-model memo makes this a one-time cost
        // per model per process. Only an exact 500 triggers this: 502/503/504
        // are transient infra failures that fail over to the next key.
        if (upstreamRes.status === 500 && isZenChatCompletions && !translateZenResponses && requestModel && req.url) {
          const translatedBody = toResponsesRequestBody(body)
          if (translatedBody) {
            // Per-attempt snapshot: if the translated attempt also fails, the
            // next key must start native again, not inherit the /responses URL.
            const attemptUrl: string = req.url
            const attemptBody: Buffer = requestBody
            const attemptPrepared: RequestPreparation = prepared
            const attemptTranslated: boolean = translateZenResponses
            const attemptAdapter: ResponsesAdapter | null = adapter
            requestBody = translatedBody
            req.url = toResponsesPath(req.url)
            translateZenResponses = true
            adapter = chatAdapter({ native: false })
            prepared = this.prepareRequest(requestBody, targetPath)
            upstreamRes.body?.cancel().catch(() => {})
            this.logStream.emit(this.logger, 'warn',
              `Zen chat/completions 500 for "${requestModel}" - retrying via /responses on "${key.alias}"`, {
                method: req.method,
                path: targetPath,
                statusCode: 500,
                keyAlias: key.alias,
                keyId: key.id,
                model: requestModel,
                strategy,
                routeReason: reason,
                upstream: 'zen',
              })
            if (this.config.upstreamHungTimeoutMs > 0) {
              upstreamHungTimer = setTimeout(() => {
                if (!upstreamAbortController.signal.aborted) {
                  upstreamAbortController.abort(new Error('upstream hung (no response within UPSTREAM_HUNG_TIMEOUT_MS)'))
                }
              }, this.config.upstreamHungTimeoutMs)
            }
            const translatedFetchUrl = buildUpstreamUrl(upstreamUrl, req.url)
            const translatedRes = await fetch(translatedFetchUrl, {
              method: req.method ?? 'GET',
              headers: upstreamHeaders,
              body: req.method !== 'GET' && req.method !== 'HEAD' ? prepared.body : undefined,
              signal: upstreamAbortController.signal,
            })
            if (upstreamHungTimer) clearTimeout(upstreamHungTimer)
            // Only a translated 2xx proves the model needs the Responses
            // endpoint. A 4xx (translation bug, bad key, quota) or a further
            // 5xx must not pin the model: the next request starts native
            // again. On a 5xx the per-attempt state is restored so the next
            // key is tried natively, not forced down the translated path.
            if (translatedRes.ok) {
              this.zenResponsesModelMemo.set(requestModel, true)
            } else if (translatedRes.status >= 500) {
              req.url = attemptUrl
              requestBody = attemptBody
              prepared = attemptPrepared
              translateZenResponses = attemptTranslated
              adapter = attemptAdapter
            }
            upstreamRes = translatedRes
            duration = Date.now() - startTime
            responseTextPromise = translatedRes.clone().text().catch(() => '')
          }
        }

        if (upstreamRes.status === 402 || upstreamRes.status === 429) {
          const responseBody = await responseTextPromise
          const isQuota = isQuota429(upstreamRes.status, Object.fromEntries(upstreamRes.headers), responseBody)
          if (isQuota) {
            const remainingKeys = this.keyManager.getActiveKeys(upstreamName).filter((entry) => entry.id !== key.id && !attemptedKeyIds.has(entry.id)).length
            const now = Date.now()
            const headerCooldownMs = resolveCooldownMs(Object.fromEntries(upstreamRes.headers), responseBody, now, this.config.fallbackCooldownMs)
            const resetAt = now + headerCooldownMs
            const signal: QuotaErrorSignal = {
              statusCode: upstreamRes.status,
              occurredAt: now,
              cooldownMs: headerCooldownMs,
              resetAt,
              message: this.extractQuotaMessage(responseBody, upstreamRes.status),
            }
            this.keyManager.markExhausted(key.id, headerCooldownMs, signal, upstreamName)
            this.keyManager.recordRequest(key.id, {
              statusCode: upstreamRes.status,
              durationMs: duration,
              model: prepared.model,
              sessionId: upstreamSessionId ?? sessionKey ?? null,
              successful: false,
            })
            attemptedKeyIds.add(key.id)

            const cooldownHours = (headerCooldownMs / 3_600_000).toFixed(1)
            await this.notifier.keyExhausted(key.alias, upstreamRes.status, remainingKeys)
            this.logStream.emit(
              this.logger,
              'warn',
              `Key "${key.alias}" quota exhausted on ${upstreamName} (HTTP ${upstreamRes.status}), ${upstreamName} cooldown ${cooldownHours}h, failing over`,
              {
                method: req.method,
                path: targetPath,
                statusCode: upstreamRes.status,
                keyAlias: key.alias,
                keyId: key.id,
                duration,
                model: prepared.model,
                strategy,
                routeReason: reason,
                selectedBySession,
                sessionId: upstreamSessionId ?? sessionKey ?? null,
                cooldownMs: headerCooldownMs,
                quotaError: signal,
                attempt: attempt + 1,
                upstream: upstreamName,
              },
            )

            if (remainingKeys === 0) {
              await this.notifier.allKeysExhausted(this.keyManager.getKeys().filter((entry) => entry.enabled).length)
            }
            continue
          }
        }

        // Model access is per-workspace: one pooled key's workspace may have a
        // model disabled while another's has it enabled. A 403 saying so is a
        // property of this key, not of the request, so fail over to the next
        // key instead of returning the denial. When every key denies the
        // model, the last response falls through to the normal return below.
        if (upstreamRes.status === 403 && attempt < maxAttempts - 1) {
          const deniedBody = await responseTextPromise
          if (/model access is disabled/i.test(deniedBody)) {
            this.keyManager.recordRequest(key.id, {
              statusCode: upstreamRes.status,
              durationMs: duration,
              model: prepared.model,
              sessionId: upstreamSessionId ?? sessionKey ?? null,
              successful: false,
            })
            attemptedKeyIds.add(key.id)
            this.logStream.emit(this.logger, 'warn',
              `Key "${key.alias}" denied model ${prepared.model ?? '?'} on ${upstreamName} (HTTP 403), failing over`, {
                method: req.method, path: targetPath, statusCode: 403, keyAlias: key.alias, keyId: key.id,
                model: prepared.model, strategy, routeReason: reason, upstream: upstreamName,
              })
            upstreamRes.body?.cancel().catch(() => {})
            continue
          }
        }

        if (upstreamRes.status >= 500) {
          const repeatedServerError = upstreamServerErrorSeen
          upstreamServerErrorSeen = true
          const circuitState = repeatedServerError
            ? this.circuitBreaker.getState(key.id)
            : this.circuitBreaker.recordFailure(key.id)
          if (!repeatedServerError) {
            this.keyManager.markError(key.id)
          }
          this.keyManager.recordRequest(key.id, {
            statusCode: upstreamRes.status,
            durationMs: duration,
            model: prepared.model,
            sessionId: upstreamSessionId ?? sessionKey ?? null,
            successful: false,
          })
          attemptedKeyIds.add(key.id)

          if (circuitState === CircuitState.OPEN) {
            await this.notifier.circuitTripped(key.alias, key.consecutiveErrors)
            this.logStream.emit(this.logger, 'error', `Circuit breaker OPEN for key "${key.alias}"`, {
              method: req.method,
              path: targetPath,
              keyAlias: key.alias,
              keyId: key.id,
              statusCode: upstreamRes.status,
              model: prepared.model,
              strategy,
              routeReason: reason,
              upstream: isZenRequest ? 'zen' : 'go',
            })
          }

          if (attempt < maxAttempts - 1) {
            continue
          }
        } else {
          this.circuitBreaker.recordSuccess(key.id)
          key.consecutiveErrors = 0
        }

        const responseHeaders = this.buildResponseHeaders(upstreamRes)
        if (adapter && upstreamRes.status < 400 && upstreamRes.body) {
          res.writeHead(upstreamRes.status, responseHeaders)
          if (prepared.stream) {
            await this.pipeTranslatedStream(upstreamRes.body, res, adapter.createStream(body))
          } else {
            const translatedBody = await responseTextPromise
            res.end(adapter.translateJson(translatedBody, body))
            responseTextPromise = Promise.resolve(translatedBody)
          }
        } else {
          res.writeHead(upstreamRes.status, responseHeaders)
          if (upstreamRes.body) {
            await this.pipeResponseBody(upstreamRes.body, res)
          } else {
            res.end()
          }
        }

        const responseBody = await responseTextPromise
        const usageData = parseUsageData(responseBody, prepared.model ?? undefined)
        const tokens = usageData?.tokens ?? null
        let cost: number | null = tokens ? (usageData?.cost ?? null) : null
        let costEstimated = false
        if (tokens && cost == null) {
          const estimated = estimateCost(prepared.model, tokens)
          if (estimated != null) {
            cost = estimated
            costEstimated = true
          }
        }
        if (tokens) {
          this.quotaTracker.recordUsage(key.id, tokens, cost)
        }

        this.keyManager.recordRequest(key.id, {
          statusCode: upstreamRes.status,
          durationMs: duration,
          model: prepared.model,
          sessionId: upstreamSessionId ?? sessionKey ?? null,
          successful: upstreamRes.status < 400,
        })

        if (sessionKey) {
          this.sessionAffinity.setPreferredKey(sessionKey, key.id)
        }

        const level = upstreamRes.status >= 500 ? 'error' : upstreamRes.status >= 400 ? 'warn' : 'info'
        this.logStream.emit(this.logger, level, `${req.method} ${targetPath} -> ${upstreamRes.status}`, {
          method: req.method,
          path: targetPath,
          statusCode: upstreamRes.status,
          keyAlias: key.alias,
          keyId: key.id,
          duration,
          model: prepared.model,
          strategy,
          routeReason: reason,
          selectedBySession,
          sessionId: upstreamSessionId ?? sessionKey ?? null,
          tokens: tokens || null,
          cost,
          costEstimated,
          upstream: isZenRequest ? 'zen' : 'go',
          ...(adapter ? { translation: `${adapter.name}->responses` } : {}),
        })
        return
      } catch (err) {
        if (upstreamHungTimer) clearTimeout(upstreamHungTimer)
        lastError = err instanceof Error ? err.message : String(err)
        this.keyManager.recordRequest(key.id, {
          statusCode: 0,
          durationMs: Date.now() - startTime,
          model: prepared.model,
          sessionId: upstreamSessionId ?? sessionKey ?? null,
          successful: false,
        })
        attemptedKeyIds.add(key.id)
        this.logStream.emit(this.logger, 'error', `Upstream error for key "${key.alias}": ${lastError}`, {
          method: req.method,
          path: targetPath,
          keyAlias: key.alias,
          keyId: key.id,
          model: prepared.model,
          strategy,
          routeReason: reason,
          upstream: isZenRequest ? 'zen' : 'go',
        })
      }
    }

    if (upstreamClientCloseHandler) {
      res.removeListener('close', upstreamClientCloseHandler)
    }
    if (!upstreamAbortController.signal.aborted) {
      upstreamAbortController.abort()
    }

    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'All API keys failed', detail: lastError }))
  }

  private selectKey(sessionKey: string | undefined, attemptedKeyIds: Set<string>, upstream: UpstreamName): RoutingDecision | null {
    const strategy = normalizeRoutingStrategy(this.getStrategy())

    if (sessionKey) {
      const preferredId = this.sessionAffinity.getPreferredKey(sessionKey)
      if (preferredId && !attemptedKeyIds.has(preferredId)) {
        const preferredKey = this.keyManager.getKeyById(preferredId)
        if (preferredKey && this.keyManager.isAvailableFor(preferredKey, upstream) && this.circuitBreaker.isAvailable(preferredId)) {
          return {
            key: preferredKey,
            reason: `Sticky session reused warm account ${preferredKey.alias}.`,
            strategy,
            selectedBySession: true,
          }
        }
      }
    }

    const selection = this.keyManager.getNextKey(strategy, {
      excludeKeyIds: attemptedKeyIds,
      upstream,
    })
    if (!selection) return null

    return {
      key: selection.key,
      reason: selection.reason,
      strategy,
      selectedBySession: false,
    }
  }

  private extractQuotaMessage(bodyText: string, statusCode: number): string {
    try {
      const json = JSON.parse(bodyText)
      const error = (json && typeof json === 'object' ? json.error : null) ?? json
      if (error && typeof error === 'object') {
        const code = typeof error.code === 'string' ? error.code : ''
        const type = typeof error.type === 'string' ? error.type : ''
        const message = typeof error.message === 'string' ? error.message : ''
        const parts = [code, type, message].filter(Boolean)
        if (parts.length > 0) return parts.join(' · ')
      }
    } catch {
      // fall through
    }
    return `HTTP ${statusCode}`
  }

  private prepareRequest(body: Buffer, targetPath: string): RequestPreparation {
    if (!body.length) {
      return { body: undefined, model: null, stream: false }
    }

    const raw = body.toString('utf8')
    try {
      const json = JSON.parse(raw)
      const model = typeof json?.model === 'string' ? json.model : null
      const stream = Boolean(json?.stream)

      if ((targetPath === '/chat/completions' || targetPath === '/v1/chat/completions') && stream && json && typeof json === 'object') {
        const streamOptions = typeof json.stream_options === 'object' && json.stream_options !== null
          ? json.stream_options as Record<string, unknown>
          : {}
        json.stream_options = { ...streamOptions, include_usage: true }
        return {
          body: JSON.stringify(json),
          model,
          stream,
        }
      }

      return { body: raw, model, stream }
    } catch {
      return { body: raw, model: null, stream: false }
    }
  }

  private extractModelName(body: Buffer): string | null {
    try {
      const json = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      return typeof json.model === 'string' && json.model.length > 0 ? json.model : null
    } catch {
      return null
    }
  }

  private buildResponseHeaders(upstreamRes: Response): Record<string, string> {
    const responseHeaders: Record<string, string> = {}
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (
        !HOP_BY_HOP.has(lower) &&
        lower !== 'transfer-encoding' &&
        lower !== 'content-encoding' &&
        lower !== 'content-length'
      ) {
        responseHeaders[key] = value
      }
    })
    return responseHeaders
  }

  /** Pipe an upstream Responses SSE stream to the client in the client's own protocol. */
  private async pipeTranslatedStream(body: ReadableStream<Uint8Array>, res: http.ServerResponse, translator: StreamTranslator): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffered = ''

    const processEvent = (rawEvent: string) => {
      let eventName = ''
      const dataLines: string[] = []
      for (const line of rawEvent.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
      }
      // Multiple data: lines in one event are concatenated with '\n' per the
      // SSE spec; a JSON payload split across lines reconstructs correctly.
      const data = dataLines.join('\n')
      if (eventName && data) {
        const out = translator.translate(eventName, data)
        if (out) res.write(out)
      }
    }

    const processBuffer = () => {
      let boundary = buffered.indexOf('\n\n')
      while (boundary !== -1) {
        const rawEvent = buffered.slice(0, boundary)
        buffered = buffered.slice(boundary + 2)
        processEvent(rawEvent)
        boundary = buffered.indexOf('\n\n')
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        // Normalise CRLF before splitting on \n\n so a \r\n-stream frames the
        // same way as an \n-stream.
        buffered += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        processBuffer()
      }
      // Flush any remaining multi-byte sequence from the decoder, then treat
      // whatever is still in the buffer (no trailing blank line) as a final
      // event. A response.completed that arrives at stream end without \n\n
      // would otherwise be silently dropped, leaving the client without
      // finish_reason or [DONE].
      buffered += decoder.decode()
      processBuffer()
      if (buffered.trim()) processEvent(buffered)
      res.end()
    } catch {
      res.end()
    }
  }

  private async pipeResponseBody(body: ReadableStream<Uint8Array>, res: http.ServerResponse): Promise<void> {
    const reader = body.getReader()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          res.end()
          return
        }
        res.write(value)
      }
    } catch {
      res.end()
    }
  }

  private readBody(req: http.IncomingMessage): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      const finish = (value: Buffer | null) => {
        if (settled) return
        settled = true
        req.removeListener('data', onData)
        req.removeListener('end', onEnd)
        req.removeListener('error', onError)
        req.removeListener('aborted', onAborted)
        req.removeListener('close', onClose)
        resolve(value)
      }
      const onData = (chunk: Buffer) => {
        total += chunk.length
        chunks.push(chunk)
      }
      const onEnd = () => finish(Buffer.concat(chunks))
      const onError = () => finish(null)
      const onAborted = () => finish(null)
      const onClose = () => finish(total > 0 ? Buffer.concat(chunks) : null)
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
      req.on('aborted', onAborted)
      req.on('close', onClose)
    })
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve())
      } else {
        resolve()
      }
    })
  }
}
