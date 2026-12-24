import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

/**
 * Optional access control for running the router somewhere other than a
 * single-user laptop (a shared server, a public tunnel). Both settings are
 * off by default, so local use is unchanged.
 */
export interface AuthSettings {
  /** Secret that proxy clients must present as `Authorization: Bearer` or `x-api-key`. */
  clientToken?: string
  /** Dashboard password, checked via HTTP Basic auth (any username). */
  dashboardPassword?: string
}

export function readAuthSettings(env: NodeJS.ProcessEnv = process.env): AuthSettings {
  const clean = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim()
    return trimmed ? trimmed : undefined
  }
  return {
    clientToken: clean(env.ROUTER_CLIENT_TOKEN),
    dashboardPassword: clean(env.DASHBOARD_PASSWORD),
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

/** Constant-time comparison. Both sides are hashed first so length never leaks. */
export function secretsMatch(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected))
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

/** True when no token is configured, or the request carries the configured one. */
export function isClientAuthorized(headers: IncomingHttpHeaders, expectedToken?: string): boolean {
  if (!expectedToken) return true
  const authorization = firstValue(headers.authorization)
  const bearer = authorization ? /^Bearer\s+(.+)$/i.exec(authorization)?.[1] : undefined
  const apiKey = firstValue(headers['x-api-key'])
  return [bearer, apiKey].some(
    (candidate) => typeof candidate === 'string' && candidate.trim() !== '' && secretsMatch(candidate.trim(), expectedToken),
  )
}

/** True when no password is configured, or the request carries it via HTTP Basic. */
export function isDashboardAuthorized(headers: IncomingHttpHeaders, expectedPassword?: string): boolean {
  if (!expectedPassword) return true
  const authorization = firstValue(headers.authorization)
  const encoded = authorization ? /^Basic\s+(.+)$/i.exec(authorization)?.[1] : undefined
  if (!encoded) return false
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const separator = decoded.indexOf(':')
  if (separator < 0) return false
  return secretsMatch(decoded.slice(separator + 1), expectedPassword)
}

/**
 * Browsers re-send cached Basic credentials on cross-site requests, so a state
 * change must also come from the dashboard's own origin. Requests with no
 * Origin header (curl, scripts) are not browser-driven and pass.
 */
export function isSameOrigin(headers: IncomingHttpHeaders): boolean {
  const origin = firstValue(headers.origin)
  if (!origin) return true
  try {
    return new URL(origin).host === firstValue(headers.host)
  } catch {
    return false
  }
}
