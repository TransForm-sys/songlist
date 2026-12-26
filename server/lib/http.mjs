/**
 * 极简 HTTP 工具：路由、JSON 读写、cookie、静态文件。
 * 不引第三方框架，服务器上零安装成本。
 */
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { extname, join, normalize, resolve, sep } from 'node:path'

/* ------------------------------ cookie ------------------------------ */

export function parseCookies(header = '') {
  const out = {}
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (!key) continue
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      // 单个畸形 cookie 不影响其他 cookie，也不应让请求变成 500
      continue
    }
  }
  return out
}

export function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`]
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge / 1000)}`)
  if (options.path) parts.push(`Path=${options.path}`)
  if (options.httpOnly !== false) parts.push('HttpOnly')
  if (options.sameSite) parts.push(`SameSite=${options.sameSite}`)
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

/* ------------------------------ 请求体 ------------------------------ */

export function readBody(req, { limit = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    let draining = false

    const rejectOnce = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const rejectTooLarge = () => {
      if (settled) return
      draining = true
      chunks.length = 0
      rejectOnce(Object.assign(new Error('请求体过大'), { statusCode: 413 }))
      // 继续读并丢弃剩余数据，让上层可以正常写回 413，而不是重置连接
      req.resume()
    }

    req.on('data', (chunk) => {
      if (draining) return
      size += chunk.length
      if (size > limit) {
        rejectTooLarge()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', rejectOnce)

    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > limit) rejectTooLarge()
  })
}

export async function readJson(req, options) {
  const raw = await readBody(req, options)
  if (!raw.length) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 })
  }
}

/* ------------------------------ 响应 ------------------------------ */

export function sendJson(res, data, status = 200) {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

export function sendText(res, text, status = 200, type = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8')
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': body.length,
  })
  res.end(body)
}

export function sendError(res, status, message) {
  sendJson(res, { error: message, status }, status)
}

const gzipCache = new Map()

function cachedGzip(key, source, maxEntries) {
  const cached = gzipCache.get(key)
  if (cached) {
    gzipCache.delete(key)
    gzipCache.set(key, cached)
    return cached
  }
  const compressed = gzipSync(source)
  gzipCache.set(key, compressed)
  while (gzipCache.size > maxEntries) {
    gzipCache.delete(gzipCache.keys().next().value)
  }
  return compressed
}

function acceptsGzip(header) {
  if (!header) return false
  let gzipQ = null
  let wildcardQ = null
  for (const part of String(header).split(',')) {
    const [coding, ...params] = part.trim().toLowerCase().split(';')
    const qParam = params.map((value) => value.trim()).find((value) => value.startsWith('q='))
    const q = qParam ? Number(qParam.slice(2)) : 1
    const weight = Number.isFinite(q) && q > 0 ? q : 0
    if (coding.trim() === 'gzip') gzipQ = weight
    else if (coding.trim() === '*') wildcardQ = weight
  }
  return (gzipQ ?? wildcardQ ?? 0) > 0
}

function etagMatches(header, etag) {
  if (!header) return false
  const target = etag.replace(/^W\//, '')
  return String(header)
    .split(',')
    .some((value) => {
      const candidate = value.trim()
      return candidate === '*' || candidate.replace(/^W\//, '') === target
    })
}

/** 公开读接口：允许浏览器/网关缓存，但每次用 ETag 协商，数据没变就回 304 */
export function prepareJson(data, etagPayload = data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  const etag = `W/"${createHash('sha1').update(JSON.stringify(etagPayload)).digest('base64url')}"`
  return { body, etag }
}

export function sendCacheableJson(req, res, { body, etag }) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, no-cache',
    ETag: etag,
    Vary: 'Accept-Encoding',
  }
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  let payload = body
  if (acceptsGzip(req.headers['accept-encoding']) && body.length > 1024) {
    const compressed = cachedGzip(`api:${etag}`, body, 32)
    if (compressed.length < body.length) {
      payload = compressed
      headers['Content-Encoding'] = 'gzip'
    }
  }
  headers['Content-Length'] = payload.length
  res.writeHead(200, headers)
  res.end(payload)
}

/* ------------------------------ 路由 ------------------------------ */

function compile(pattern) {
  const names = []
  const source = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      names.push(segment.slice(1))
      return '([^/]+)'
    })
    .join('/')
  return { regex: new RegExp(`^${source}/?$`), names }
}

export function createRouter() {
  const routes = []
  const add = (method, pattern, handler) => {
    const { regex, names } = compile(pattern)
    routes.push({ method, regex, names, handler })
  }
  return {
    get: (p, h) => add('GET', p, h),
    post: (p, h) => add('POST', p, h),
    put: (p, h) => add('PUT', p, h),
    delete: (p, h) => add('DELETE', p, h),
    match(method, pathname) {
      for (const route of routes) {
        if (route.method !== method) continue
        const match = route.regex.exec(pathname)
        if (!match) continue
        const params = {}
        try {
          route.names.forEach((name, index) => {
            params[name] = decodeURIComponent(match[index + 1])
          })
        } catch {
          throw Object.assign(new Error('路由参数编码不合法'), { statusCode: 400 })
        }
        return { handler: route.handler, params }
      }
      return null
    },
  }
}

/* ------------------------------ 静态文件 ------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  // 背景视频：不给正确的 Content-Type，浏览器会把 <video> 当成不支持而拒绝播放
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
}

export function mimeOf(path) {
  return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/** 把 URL 路径安全地解析到 root 下，防目录穿越 */
export function safeJoin(root, urlPath) {
  let decoded
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0])
  } catch {
    return null
  }
  const target = resolve(join(root, normalize(decoded).replace(/^([/\\])+/, '')))
  const rootResolved = resolve(root)
  if (target !== rootResolved && !target.startsWith(rootResolved + sep)) return null
  return target
}

function parseRange(header, size) {
  if (!header || size === 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!match || (match[1] === '' && match[2] === '')) return null

  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
    if (start >= size || start > end) return 'unsatisfiable'
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  return { start, end }
}

function fileNotModified(req, stat, etag) {
  const inm = req.headers['if-none-match']
  if (inm) return etagMatches(inm, etag)
  const ims = req.headers['if-modified-since']
  if (!ims) return false
  const since = Date.parse(ims)
  return Number.isFinite(since) && since >= Math.floor(stat.mtimeMs / 1000) * 1000
}

export function serveFile(req, res, filePath, { download = null, immutable = false } = {}) {
  let stat
  try {
    stat = statSync(filePath)
  } catch {
    return false
  }
  if (!stat.isFile()) return false

  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
  // 带 hash 的构建产物和文件名唯一的上传资源都可以长缓存；下载备份不缓存。
  const cacheControl = download
    ? 'no-store'
    : immutable || /-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(filePath)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache'
  const contentType = mimeOf(filePath)
  const compressible = /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/.test(contentType)
  const baseHeaders = {
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  }
  if (compressible) baseHeaders.Vary = 'Accept-Encoding'

  if (fileNotModified(req, stat, etag)) {
    res.writeHead(304, baseHeaders)
    res.end()
    return true
  }

  const headers = { ...baseHeaders, 'Content-Type': contentType }
  if (download) {
    headers['Content-Disposition'] = `attachment; filename="${download}"; filename*=UTF-8''${encodeURIComponent(download)}`
  }

  let start = 0
  let end = stat.size - 1
  let status = 200
  const range = req.method === 'GET' ? parseRange(req.headers.range, stat.size) : null
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 })
    res.end()
    return true
  }
  if (range) {
    start = range.start
    end = range.end
    status = 206
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`
  }

  // 文本资源 gzip：Range 请求和 HEAD 不压缩，图片/视频本身已压缩也不重复压。
  const useGzip = acceptsGzip(req.headers['accept-encoding'])
  if (status === 200 && req.method === 'GET' && compressible && useGzip && stat.size > 1024) {
    try {
      const compressed = cachedGzip(`${filePath}:${stat.mtimeMs}:${stat.size}`, readFileSync(filePath), 64)
      if (compressed.length < stat.size) {
        headers['Content-Encoding'] = 'gzip'
        headers['Content-Length'] = compressed.length
        res.writeHead(200, headers)
        res.end(compressed)
        return true
      }
    } catch {
      sendError(res, 500, '文件读取失败')
      return true
    }
  }

  headers['Content-Length'] = end - start + 1

  res.writeHead(status, headers)
  if (req.method === 'HEAD' || stat.size === 0) {
    res.end()
  } else {
    const stream = createReadStream(filePath, { start, end })
    stream.on('error', () => {
      if (res.headersSent) {
        // 响应头或部分内容已经发出，无法再改状态码，只安全终止当前响应
        res.destroy()
        return
      }
      sendError(res, 500, '文件读取失败')
    })
    stream.pipe(res)
  }
  return true
}
