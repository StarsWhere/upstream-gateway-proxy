import http from 'node:http'
import https from 'node:https'
import { ProxyAgent } from 'proxy-agent'

const port = Number.parseInt(process.env.PORT || '9000', 10)
const prefixRaw = (process.env.PROXY_PREFIX || '/request').trim() || '/request'
const allowTargetsRaw = (process.env.ALLOW_TARGETS || 'sit.edu.cn,*.sit.edu.cn').trim()
const forwardProxyUrlRaw = (process.env.FORWARD_PROXY_URL || '').trim()
const secure = String(process.env.SECURE || 'false').toLowerCase() === 'true'

const normalizePrefix = (value) => {
  const withSlash = value.startsWith('/') ? value : `/${value}`
  return withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
}

const prefix = normalizePrefix(prefixRaw)

const escapeRegExp = (input) => input.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')

const toHostPattern = (pattern) => {
  const normalized = pattern.trim().toLowerCase()
  if (!normalized) return null
  const regexText = `^${escapeRegExp(normalized).replace(/\\\*/g, '.*')}$`
  return new RegExp(regexText, 'i')
}

const hostPatterns = allowTargetsRaw
  .split(',')
  .map((item) => toHostPattern(item))
  .filter(Boolean)

const allowTarget = (url) => {
  if (hostPatterns.length === 0) return true
  return hostPatterns.some((pattern) => pattern.test(url.hostname))
}

const PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:'
])

const normalizeForwardProxyUrl = (input) => {
  const trimmed = input.trim()
  if (!trimmed) return ''

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`

  let parsed
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error(`Invalid FORWARD_PROXY_URL: ${input}`)
  }

  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported proxy protocol "${parsed.protocol}". Supported: ${Array.from(PROXY_PROTOCOLS).join(', ')}`
    )
  }

  return parsed.toString()
}

let forwardProxyUrl = ''
let forwardProxyAgent
if (forwardProxyUrlRaw) {
  try {
    forwardProxyUrl = normalizeForwardProxyUrl(forwardProxyUrlRaw)
    forwardProxyAgent = new ProxyAgent(forwardProxyUrl)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`[gateway] ${reason}`)
    process.exit(1)
  }
}

const rewriteSetCookie = (cookie) => {
  const segments = cookie
    .split(';')
    .map((segment) => segment.trim())
    .filter(Boolean)

  if (segments.length === 0) return cookie

  const [nameValue, ...attributes] = segments
  const rewrittenAttributes = ['Path=/']

  for (const attribute of attributes) {
    const lower = attribute.toLowerCase()

    if (lower.startsWith('domain=')) {
      continue
    }

    if (lower.startsWith('path=')) {
      continue
    }

    // Local dev gateway is http://localhost, Secure cookies may be dropped by browser.
    if (lower === 'secure') {
      continue
    }

    // SameSite=None requires Secure; when Secure is stripped, downgrade to Lax.
    if (lower === 'samesite=none') {
      rewrittenAttributes.push('SameSite=Lax')
      continue
    }

    rewrittenAttributes.push(attribute)
  }

  return [nameValue, ...rewrittenAttributes].join('; ')
}

const rewriteSetCookieHeader = (value) => {
  if (!value) return undefined
  if (Array.isArray(value)) {
    const rewritten = value
      .filter((cookie) => typeof cookie === 'string' && cookie.trim().length > 0)
      .map((cookie) => rewriteSetCookie(cookie))
    return rewritten.length > 0 ? rewritten : undefined
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    return undefined
  }
  return rewriteSetCookie(value)
}

const getTargetFromPath = (requestUrl) => {
  if (!requestUrl.pathname.startsWith(prefix)) return null
  const encodedTarget = requestUrl.pathname.slice(prefix.length).replace(/^\/+/, '')
  if (!encodedTarget) return { error: 'Missing target' }

  let targetString
  try {
    targetString = decodeURIComponent(encodedTarget)
  } catch {
    return { error: 'Invalid encoded target' }
  }

  let targetUrl
  try {
    targetUrl = new URL(targetString)
  } catch {
    return { error: 'Invalid target URL' }
  }

  // Compatibility: when an upstream caller passes a raw nested URL in path
  // and puts query on the outer URL, merge it back to target.
  if (!targetUrl.search && requestUrl.search) {
    targetUrl.search = requestUrl.search
  }

  if (!['http:', 'https:'].includes(targetUrl.protocol)) {
    return { error: `Unsupported protocol: ${targetUrl.protocol}` }
  }

  if (!allowTarget(targetUrl)) {
    return { error: `Target not allowed: ${targetUrl.hostname}` }
  }

  return { targetUrl }
}

console.log('[gateway] starting with config:')
console.log(`  - port: ${port}`)
console.log(`  - prefix: ${prefix}`)
console.log(`  - secure TLS upstream check: ${secure}`)
console.log(`  - allow targets: ${allowTargetsRaw || '(all)'}`)
console.log(`  - forward proxy: ${forwardProxyUrl || '(disabled)'}`)

const server = http.createServer((req, res) => {
  const reqMethod = req.method || 'GET'
  const reqUrlRaw = req.url || '/'
  const requestUrl = new URL(reqUrlRaw, `http://${req.headers.host || 'localhost'}`)

  const resolution = getTargetFromPath(requestUrl)
  if (!resolution) {
    res.statusCode = 404
    res.end('Not Found')
    return
  }

  if ('error' in resolution) {
    res.statusCode = 400
    res.end(`Proxy Error: ${resolution.error}`)
    return
  }

  const { targetUrl } = resolution
  const targetPath = `${targetUrl.pathname}${targetUrl.search}`
  const isHttps = targetUrl.protocol === 'https:'
  const requestLib = isHttps ? https : http

  const headers = { ...req.headers }
  delete headers.host
  delete headers.connection
  delete headers['proxy-connection']
  delete headers['xy-proxy-target']

  const options = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    method: reqMethod,
    path: targetPath,
    headers,
    agent: forwardProxyAgent,
    rejectUnauthorized: secure
  }

  console.log(`[gateway] ${reqMethod} ${reqUrlRaw}`)
  console.log(`[gateway] -> ${targetUrl.toString()}`)

  const proxyReq = requestLib.request(options, (proxyRes) => {
    const responseHeaders = { ...proxyRes.headers }
    const location = responseHeaders.location

    if (typeof location === 'string' && location.length > 0) {
      try {
        const absoluteLocation = new URL(location, targetUrl).toString()
        responseHeaders.location = `${prefix}/${encodeURIComponent(absoluteLocation)}`
      } catch {
        // keep original location when parse fails
      }
    }

    const rewrittenSetCookie = rewriteSetCookieHeader(responseHeaders['set-cookie'])
    if (typeof rewrittenSetCookie === 'undefined') {
      delete responseHeaders['set-cookie']
    } else {
      responseHeaders['set-cookie'] = rewrittenSetCookie
    }

    res.writeHead(proxyRes.statusCode || 502, responseHeaders)
    proxyRes.pipe(res)
  })

  proxyReq.on('error', (error) => {
    console.error(`[gateway] proxy error: ${error.message}`)
    if (!res.headersSent) {
      res.statusCode = 502
      res.end('Proxy Error')
      return
    }
    res.end()
  })

  req.pipe(proxyReq)
})

server.listen(port, () => {
  console.log(`> Upstream gateway running at http://localhost:${port}`)
})
