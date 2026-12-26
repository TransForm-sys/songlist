/**
 * 歌单站后端：静态资源 + 公开接口 + 管理接口，一个进程搞定。
 *
 *   node server/index.mjs
 *
 * 环境变量：
 *   PORT / HOST            监听地址（默认 127.0.0.1:5181）
 *   ADMIN_USER/ADMIN_PASSWORD  仅用于首次建号
 *   DATA_DIR               数据目录（默认 server/data）
 *   STATIC_DIR             前端构建产物目录（默认 dist）
 *   BACKUP_KEEP            保留备份份数（默认 60）
 *   COOKIE_SECURE=1        走 HTTPS 时把 cookie 标记为 Secure
 *   TRUST_PROXY=1          仅在明确位于可信反向代理之后时启用（默认关闭）
 */
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  countSongs,
  ensureDir,
  getSettings,
  insertSong,
  getMeta,
  setMeta,
  openDatabase,
  rebuildSearchBlobs,
  saveProfile,
  saveSettings,
} from './lib/db.mjs'
import {
  SESSION_COOKIE,
  ensureAdmin,
  generatePassword,
  getSessionUser,
  isInitialPassword,
} from './lib/auth.mjs'
import { ensureBackupDir, pruneOrphanFiles } from './lib/backup.mjs'
import { writeStaticExports } from './lib/export.mjs'
import { parseCookies, readJson, sendError, sendJson, safeJoin, serveFile } from './lib/http.mjs'
import { parseListTxt } from './lib/importList.mjs'
import { createApi } from './routes.mjs'

/* ------------------------------ 环境检查 ------------------------------ */

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(`需要 Node 22.5 及以上（当前 ${process.versions.node}）。推荐 Node 24 LTS。`)
  process.exit(1)
}
try {
  await import('node:sqlite')
} catch {
  console.error(
    '当前 Node 无法加载 node:sqlite。Node 22.x 请用 `node --experimental-sqlite server/index.mjs`，或升级到 Node 24。',
  )
  process.exit(1)
}

/* ------------------------------ 配置 ------------------------------ */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = {
  root: ROOT,
  port: Number(process.env.PORT ?? 5181),
  host: process.env.HOST ?? '127.0.0.1',
  dataDir: resolve(process.env.DATA_DIR ?? join(ROOT, 'server', 'data')),
  staticDir: resolve(process.env.STATIC_DIR ?? join(ROOT, 'dist')),
  publicDir: join(ROOT, 'public'),
  cookieSecure: process.env.COOKIE_SECURE === '1',
  trustProxy: process.env.TRUST_PROXY === '1',
  adminPath: '/admin',
}
config.exportDir = join(config.dataDir, 'exports')
ensureDir(config.exportDir)
config.uploadsDir = join(config.dataDir, 'uploads')
config.backupsDir = join(config.dataDir, 'backups')

ensureDir(config.dataDir)
ensureDir(config.uploadsDir)
ensureBackupDir(config.backupsDir)

const dbPath = join(config.dataDir, 'songlist.db')
const db = openDatabase(dbPath)

/* ------------------------------ 初始化 ------------------------------ */

const bootLines = []

// 首次启动：建管理员账号。已有账号时绝不覆盖密码（避免服务器上长期挂明文密码）
let admin
try {
  admin = ensureAdmin(db, {
    username: process.env.ADMIN_USER,
    password: process.env.ADMIN_PASSWORD,
    passwordHash: process.env.ADMIN_PASSWORD_HASH,
    generatedPassword: generatePassword(24),
  })
} catch (error) {
  console.error(`管理员账号初始化失败：${error.message}`)
  process.exit(1)
}
if (admin.created && admin.generated) {
  bootLines.push('管理员账号已创建。请在服务器上使用 scripts/reset-password.mjs 设置登录密码。')
} else if (isInitialPassword(db, admin.username)) {
  bootLines.push('首次登录需要先修改管理员密码。')
}

// 升级旧库时保留空曲库。仅首次建库的 pending 状态允许自动导入。
if (getMeta(db, 'seed_status') === 'pending') {
  const listFile = [config.publicDir, config.staticDir]
    .map((dir) => join(dir, 'list.txt'))
    .find((file) => existsSync(file))
  db.exec('BEGIN IMMEDIATE')
  try {
    if (listFile && !countSongs(db) && getMeta(db, 'seed_status') === 'pending') {
      const parsed = parseListTxt(readFileSync(listFile, 'utf8'))
      for (const [index, song] of parsed.songs.entries()) insertSong(db, song, index + 1)
      const { streamerName, liveUrl } = parsed.meta
      if (streamerName) saveSettings(db, { streamerName })
      if (liveUrl) saveSettings(db, { liveUrl })
      const profileFile = join(config.publicDir, 'profile.json')
      if (existsSync(profileFile)) saveProfile(db, JSON.parse(readFileSync(profileFile, 'utf8')))
      bootLines.push(`已导入 ${parsed.songs.length} 首歌`)
    }
    setMeta(db, 'seed_status', 'done')
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

const reindexed = rebuildSearchBlobs(db)
if (reindexed) bootLines.push(`已为重排检索的 ${reindexed} 首歌补齐拼音索引`)
writeStaticExports(db, config.exportDir)
pruneOrphanFiles(db, config.backupsDir)

/* ------------------------------ HTTP ------------------------------ */

const api = createApi({ db, config })

function clientIp(req) {
  const remote = req.socket.remoteAddress ?? ''
  if (config.trustProxy) {
    const header = req.headers['x-forwarded-for']
    // nginx 的 $proxy_add_x_forwarded_for 会把真实客户端追加到最右侧；首值可由访客伪造。
    const candidate = header ? String(header).split(',').at(-1)?.trim() : ''
    if (candidate && isIP(candidate)) return candidate
  }
  return remote
}

function logRequest(req, status, startedAt, extra = '') {
  if (process.env.LOG_LEVEL === 'silent') return
  const ms = Date.now() - startedAt
  console.log(
    `${new Date().toISOString().slice(11, 19)} ${String(status).padEnd(3)} ${req.method.padEnd(6)} ${req.url} ${ms}ms${extra}`,
  )
}

function checkWriteOrigin(req) {
  const origin = req.headers.origin
  const forwarded = config.trustProxy && req.headers['x-forwarded-proto']
  const scheme = config.cookieSecure || forwarded === 'https' ? 'https' : 'http'
  const host = req.headers.host?.toLowerCase()
  const defaultPort = scheme === 'https' ? /:443$/ : /:80$/
  if (!host || origin !== `${scheme}://${host.replace(defaultPort, '')}`) {
    throw Object.assign(new Error('请求来源与本站不匹配，请刷新后台重试'), { statusCode: 403 })
  }
}

async function handleApi(req, res, url) {
  const startedAt = Date.now()
  const query = Object.fromEntries(url.searchParams)

  const cookies = parseCookies(req.headers.cookie)
  const user = getSessionUser(db, cookies[SESSION_COOKIE])
  const cookiesToSet = []
  const ctx = {
    req,
    res,
    url,
    query,
    params: {},
    // 请求体在路由命中之后再读（见下），这样打错接口的请求不会白读一遍 body
    body: {},
    user,
    ip: clientIp(req),
    userAgent: String(req.headers['user-agent'] ?? ''),
    setCookie(value) {
      cookiesToSet.push(value)
    },
  }

  const matched = api.match(req.method, url.pathname)
  if (!matched) {
    sendError(res, 404, `没有这个接口：${req.method} ${url.pathname}`)
    logRequest(req, 404, startedAt)
    return
  }
  ctx.params = matched.params
  const path = url.pathname.replace(/\/$/, '')

  if (url.pathname.startsWith('/api/admin/') && !user) {
    sendError(res, 401, '未登录或登录已过期')
    logRequest(req, 401, startedAt)
    return
  }

  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      checkWriteOrigin(req)
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (type === 'application/json') {
        const limit =
          path === '/api/auth/login' || path === '/api/admin/password'
            ? 16 * 1024
            : 12 * 1024 * 1024
        ctx.body = await readJson(req, { limit })
      } else if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
        throw Object.assign(new Error('请求体必须使用 application/json'), { statusCode: 415 })
      }
      // 读取上传内容期间可能发生退出、改密或会话过期。
      if (user) ctx.user = getSessionUser(db, cookies[SESSION_COOKIE])
    }

    if (path.startsWith('/api/admin/')) {
      if (!ctx.user) throw Object.assign(new Error('未登录或登录已过期'), { statusCode: 401 })
      if (path !== '/api/admin/password' && isInitialPassword(db, ctx.user.username)) {
        throw Object.assign(new Error('请先修改初始密码'), { statusCode: 403 })
      }
    }
    const result = await matched.handler(ctx)
    if (cookiesToSet.length) res.setHeader('Set-Cookie', cookiesToSet)
    if (result !== undefined && !res.writableEnded) sendJson(res, result)
    logRequest(req, res.statusCode, startedAt)
  } catch (error) {
    const status = error?.statusCode ?? 500
    // 4xx 是客户端问题（比如探针发了个非法 JSON），一行提示就够，别刷整段堆栈
    if (status >= 500) console.error('[api] 处理出错:', error)
    else console.warn(`[api] ${status} ${req.method} ${req.url} - ${error?.message ?? error}`)
    if (!res.writableEnded) {
      if (cookiesToSet.length) res.setHeader('Set-Cookie', cookiesToSet)
      sendError(res, status, status >= 500 ? '服务器内部错误' : error?.message ?? '请求失败')
    }
    logRequest(req, status, startedAt, status >= 500 ? ` <- ${error?.message}` : '')
  }
}

function handleStatic(req, res, pathname) {
  const startedAt = Date.now()

  // 运行期导出与只读构建目录分开，公开 URL 保持兼容。
  if (pathname === '/list.txt' || pathname === '/profile.json') {
    if (!serveFile(req, res, join(config.exportDir, pathname.slice(1)))) {
      sendError(res, 503, '静态导出暂不可用')
    }
    return
  }

  // 上传的图片
  if (pathname.startsWith('/uploads/')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'none'; sandbox")
    const file = safeJoin(config.uploadsDir, pathname.slice('/uploads'.length))
    if (file && serveFile(req, res, file, { immutable: true })) return
    sendError(res, 404, '图片不存在')
    return logRequest(req, 404, startedAt)
  }

  // 后台页面
  if (pathname === config.adminPath || pathname === `${config.adminPath}/`) {
    const adminHtml = join(config.staticDir, 'admin.html')
    if (existsSync(adminHtml) && serveFile(req, res, adminHtml)) return
    sendError(
      res,
      404,
      '还没有构建后台页面。开发时用 http://127.0.0.1:5180/admin.html ，部署时先跑 pnpm build',
    )
    return logRequest(req, 404, startedAt)
  }

  // 构建产物
  if (existsSync(config.staticDir)) {
    const file = safeJoin(config.staticDir, pathname)
    if (file) {
      try {
        const stat = statSync(file)
        if (stat.isFile() && serveFile(req, res, file)) return
        // 目录请求（/ 或 /foo/）要返回它下面的 index.html，
        // 否则 curl、不带 Accept 头的客户端请求 / 会拿到 404
        if (stat.isDirectory()) {
          const index = join(file, 'index.html')
          if (existsSync(index) && serveFile(req, res, index)) return
        }
      } catch {
        /* 路径不存在，继续往下走 SPA 回退 */
      }
    }

    // SPA 回退：无扩展名的路径都交给 index.html（不限制 Accept，
    // curl / 接口调试工具请求深层路径时也该拿到页面）
    if (!extname(pathname)) {
      const index = join(config.staticDir, 'index.html')
      if (serveFile(req, res, index)) return
    }
  }

  sendError(res, 404, '资源不存在（前端还没构建？先跑 pnpm build）')
  logRequest(req, 404, startedAt)
}

const server = createServer((req, res) => {
  let url
  try {
    url = new URL(req.url ?? '/', 'http://localhost')
    decodeURIComponent(url.pathname)
  } catch {
    sendError(res, 400, '请求 URL 不合法')
    return
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((error) => {
      const status = error?.statusCode ?? 500
      console.error('[api] 未捕获错误:', error)
      if (!res.writableEnded) sendError(res, status, status >= 500 ? '服务器内部错误' : error?.message ?? '请求失败')
    })
    return
  }
  try {
    handleStatic(req, res, url.pathname)
  } catch (error) {
    console.error('[static] 处理出错:', error)
    if (!res.writableEnded) sendError(res, 500, '服务器内部错误')
  }
})

server.listen(config.port, config.host, () => {
  const base = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`
  console.log('')
  console.log('  歌单站后端已启动')
  console.log(`    前台      ${base}/`)
  console.log(`    后台      ${base}${config.adminPath}`)
  console.log(`    健康检查  ${base}/api/health`)
  console.log(`    数据目录  ${config.dataDir}`)
  console.log(`    静态目录  ${existsSync(config.staticDir) ? config.staticDir : config.staticDir + '（还没构建）'}`)
  console.log(`    当前歌曲  ${countSongs(db)} 首`)
  if (bootLines.length) {
    console.log('')
    for (const line of bootLines) console.log(`  · ${line}`)
  }
  console.log('')
})

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭…`)
  server.close(() => {
    try {
      writeStaticExports(db, config.exportDir)
      db.close()
    } catch {
      /* 忽略 */
    }
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 3000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

export { config, db, server }
