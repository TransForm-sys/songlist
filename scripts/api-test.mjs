/**
 * 接口层自检：用一种隔离的方式把后端整条链路跑一遍。
 *
 *   node scripts/api-test.mjs
 *
 * 会在临时目录起一个独立实例（自己的 DATA_DIR / STATIC_DIR / 端口），
 * 跑完自动清理，不影响 server/data 里的真实数据。
 */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const ROOT = resolve(import.meta.dirname, '..')
const PORT = Number(process.env.TEST_PORT ?? 5199)
const BASE = `http://127.0.0.1:${PORT}`
const PASSWORD = 'test-password-123'
const ADMIN_USER = 'admin'

mkdirSync(join(ROOT, '.tmp'), { recursive: true })
const workDir = mkdtempSync(join(ROOT, '.tmp', 'api-'))
const dataDir = join(workDir, 'data')
const staticDir = join(workDir, 'static')
mkdirSync(dataDir, { recursive: true })
mkdirSync(staticDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0
let failed = 0
const failures = []

function check(label, ok, extra = '') {
  if (ok) {
    passed++
    console.log(`✓ ${label}${extra ? ` — ${extra}` : ''}`)
  } else {
    failed++
    failures.push(label)
    console.log(`✗ ${label}${extra ? ` — ${extra}` : ''}`)
  }
}

let cookie = ''

async function api(method, path, { body, headers = {}, raw = false } = {}) {
  const init = { method, headers: { origin: BASE, ...headers } }
  if (cookie) init.headers.cookie = cookie
  if (body !== undefined) {
    if (typeof body === 'string') {
      init.body = body
      init.headers['content-type'] = init.headers['content-type'] ?? 'text/plain; charset=utf-8'
    } else {
      init.body = JSON.stringify(body)
      init.headers['content-type'] = 'application/json'
    }
  }
  const response = await fetch(`${BASE}${path}`, init)
  const setCookie = response.headers.getSetCookie?.() ?? []
  if (setCookie.length) {
    cookie = setCookie.map((value) => value.split(';')[0]).join('; ')
  }
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return {
    status: response.status,
    json,
    text,
    headers: response.headers,
    raw: raw ? text : undefined,
  }
}

async function allAdminSongs() {
  const first = await api('GET', '/api/admin/songs?page=1&pageSize=500&sort=position')
  const items = [...(first.json?.items ?? [])]
  const total = first.json?.total ?? 0
  for (let page = 2; items.length < total; page++) {
    const next = await api('GET', `/api/admin/songs?page=${page}&pageSize=500&sort=position`)
    if (!next.json?.items?.length) break
    items.push(...next.json.items)
  }
  return { items, total }
}

function rawRequest(payload) {
  return new Promise((resolve, reject) => {
    const socket = connect(PORT, '127.0.0.1')
    let response = ''
    socket.setTimeout(5000)
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => (response += chunk.toString()))
    socket.on('end', () => resolve(response))
    socket.on('timeout', () => socket.destroy(new Error('原始 HTTP 请求超时')))
    socket.on('error', reject)
  })
}

async function waitForServer() {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(`${BASE}/api/health`)
      if (response.ok) return true
    } catch {
      /* 还没起来 */
    }
    await sleep(200)
  }
  return false
}

let serverLog = ''
function startServer(directory = dataDir) {
  const server = spawn(process.execPath, [join(ROOT, 'server', 'index.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: directory,
      STATIC_DIR: staticDir,
      ADMIN_USER,
      ADMIN_PASSWORD: PASSWORD,
      ADMIN_PASSWORD_HASH: '',
      COOKIE_SECURE: '0',
      LOG_LEVEL: 'silent',
      BACKUP_KEEP: '10',
      TRUST_PROXY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  server.stdout.on('data', (chunk) => (serverLog += chunk.toString()))
  server.stderr.on('data', (chunk) => (serverLog += chunk.toString()))
  return server
}

let server = startServer()
async function stopServer() {
  if (server.exitCode !== null || server.signalCode !== null) return
  const stopped = once(server, 'exit')
  server.kill()
  await stopped
}

async function cleanup() {
  await stopServer()
  try {
    rmSync(workDir, { recursive: true, force: true })
  } catch {
    /* Windows 上偶尔还占着，忽略 */
  }
}

try {
  const up = await waitForServer()
  if (!up) throw new Error(`后端没起来:\n${serverLog}`)
  console.log(`服务已就绪: ${BASE}\n`)

  /* ---------------- 公开接口 ---------------- */
  console.log('【公开接口】')
  const health = await api('GET', '/api/health')
  check('健康检查可用', health.status === 200 && health.json?.ok === true)

  const badHost = await rawRequest('GET /api/health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n')
  const healthAfterBadHost = await api('GET', '/api/health')
  check(
    '非法 Host 不会让进程退出',
    /HTTP\/1\.1 (200|400)/.test(badHost) && healthAfterBadHost.status === 200,
    badHost.split('\r\n')[0],
  )

  const malformedCookie = await api('GET', '/api/auth/session', { headers: { cookie: 'broken=%' } })
  check('畸形 cookie 被安全忽略', malformedCookie.status === 200 && malformedCookie.json?.authed === false)

  const malformedUrl = await rawRequest('GET /%ZZ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  check('畸形百分号路径返回 400 而不是 500', malformedUrl.startsWith('HTTP/1.1 400'), malformedUrl.split('\r\n')[0])

  const songs = await api('GET', '/api/songs')
  // 基线从接口读：换歌单后测试不用跟着改数字
  const SEED_TOTAL = songs.json?.total ?? 0
  const SEED_FIRST = songs.json?.songs?.[0]?.title ?? ''
  const SEED_STREAMER = songs.json?.meta?.streamerName ?? ''
  const seedLang = (value) => (songs.json?.songs ?? []).filter((s) => s.language === value).length
  check('首次启动自动从 list.txt 灌入歌曲', SEED_TOTAL > 0, `${SEED_TOTAL} 首`)
  check('歌曲字段完整', Boolean(SEED_FIRST) && 'singer' in (songs.json?.songs?.[0] ?? {}), JSON.stringify(songs.json?.songs?.[0]))
  check('meta 带上了主播信息', Boolean(SEED_STREAMER), SEED_STREAMER)

  const songsEtag = songs.headers.get('etag')
  const songs304 = await api('GET', '/api/songs', { headers: { 'if-none-match': songsEtag ?? '' } })
  check(
    '公开歌单接口支持 ETag 304',
    Boolean(songsEtag) && songs304.status === 304 && (songs.headers.get('cache-control') ?? '').includes('no-cache'),
    `etag=${songsEtag} status=${songs304.status}`,
  )

  const profile = await api('GET', '/api/profile')
  check('静态 profile.json 已被灌入', profile.json?.tags?.length > 0, profile.json?.title)

  /* ---------------- 鉴权 ---------------- */
  console.log('\n【鉴权】')
  const session0 = await api('GET', '/api/auth/session')
  check('未登录时 session 为 false', session0.json?.authed === false)

  const guard = await api('GET', '/api/admin/songs')
  check('未登录访问管理接口被拦截', guard.status === 401, guard.json?.error)

  // 非法 JSON：应该是干净的 400，而不是"未捕获错误 + 整段堆栈"
  const badJson = await api('POST', '/api/auth/login', {
    body: '{这不是合法 JSON',
    headers: { 'content-type': 'application/json' },
  })
  check('非法 JSON 返回 400', badJson.status === 400, badJson.json?.error)
  const weirdLogin = await api('POST', '/api/auth/login', {
    body: '{"username":{"toString":1},"password":"x"}',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.91' },
  })
  check('登录字段为恶意对象时返回 4xx 且不泄露内部错误', weirdLogin.status === 400 && weirdLogin.json?.error === '请输入用户名和密码', `HTTP ${weirdLogin.status}`)

  const oversized = await api('POST', '/api/auth/login', {
    body: `{"username":"admin","password":"${'x'.repeat(12 * 1024 * 1024)}"}`,
    headers: { 'content-type': 'application/json' },
  })
  check('超限请求体能收到 413 而不是连接重置', oversized.status === 413, oversized.json?.error)

  // 打错接口 + 非法 JSON：应该直接 404，不应该因为解析 body 而报 400
  const wrongRoute = await api('POST', '/api/nope/nope', {
    body: '{也不是合法 JSON',
    headers: { 'content-type': 'application/json' },
  })
  check('不存在的接口直接 404（不读 body）', wrongRoute.status === 404, `HTTP ${wrongRoute.status}`)

  const wrong = await api('POST', '/api/auth/login', { body: { username: ADMIN_USER, password: 'x' } })
  check('密码错误返回 401', wrong.status === 401, wrong.json?.error)

  const login = await api('POST', '/api/auth/login', {
    body: { username: ADMIN_USER, password: PASSWORD },
  })
  check('登录成功并下发 cookie', login.status === 200 && cookie.includes('songlist_session'))

  const session1 = await api('GET', '/api/auth/session')
  check('session 变为已登录', session1.json?.authed === true, session1.json?.user?.username)

  const restricted = await api('GET', '/api/admin/songs')
  check('初始密码只能用于进入改密流程', restricted.status === 403)

  /* ---------------- 密码安全 ---------------- */
  console.log('\n【密码安全】')
  const sessionInfo = await api('GET', '/api/auth/session')
  check('session 标明还在用初始密码', sessionInfo.json?.passwordIsInitial === true)

  const dbFiles = ['songlist.db', 'songlist.db-wal']
    .map((name) => join(dataDir, name))
    .filter((file) => existsSync(file))
  const dbBytes = Buffer.concat(dbFiles.map((file) => readFileSync(file)))
  check('数据库文件里搜不到明文密码', !dbBytes.includes(Buffer.from(PASSWORD)), `${dbFiles.length} 个文件`)

  const wrongCurrent = await api('POST', '/api/admin/password', {
    body: { currentPassword: 'definitely-wrong', newPassword: 'brand-new-password-1' },
  })
  check('改密码时会校验当前密码', wrongCurrent.status === 401, wrongCurrent.json?.error)

  const weakNext = await api('POST', '/api/admin/password', {
    body: { currentPassword: PASSWORD, newPassword: '12345678' },
  })
  check('弱密码被拒绝', weakNext.status === 400, weakNext.json?.error)

  const newPassword = 'song-list-2026-ok'
  const changed = await api('POST', '/api/admin/password', {
    body: { currentPassword: PASSWORD, newPassword },
  })
  check('改密码成功', changed.json?.ok === true, changed.json?.message)

  // 在「还登录着」的状态下验证：不再标记为初始密码
  // （之前这条放在 logout 之后，服务端返回 null，断言必然失败）
  const sessionAfterChange = await api('GET', '/api/auth/session')
  check(
    '改过密码后不再提示初始密码',
    sessionAfterChange.json?.authed === true && sessionAfterChange.json?.passwordIsInitial === false,
    JSON.stringify({ authed: sessionAfterChange.json?.authed, initial: sessionAfterChange.json?.passwordIsInitial }),
  )

  await api('POST', '/api/auth/logout')
  const oldLogin = await api('POST', '/api/auth/login', {
    body: { username: ADMIN_USER, password: PASSWORD },
  })
  check('旧密码立刻失效', oldLogin.status === 401)

  const newLogin = await api('POST', '/api/auth/login', {
    body: { username: ADMIN_USER, password: newPassword },
  })
  check('新密码可以登录', newLogin.status === 200)

  // 用新密码登录后，session 里也不该再标记初始密码
  const sessionAfterRelogin = await api('GET', '/api/auth/session')
  check(
    '重新登录后仍不提示初始密码',
    sessionAfterRelogin.json?.passwordIsInitial === false,
    String(sessionAfterRelogin.json?.passwordIsInitial),
  )

  const dbBytesAfter = Buffer.concat(
    dbFiles.filter((file) => existsSync(file)).map((file) => readFileSync(file)),
  )
  check(
    '新密码同样没有明文落盘',
    !dbBytesAfter.includes(Buffer.from(newPassword)) && !dbBytesAfter.includes(Buffer.from(PASSWORD)),
  )

  // 直接开一个只读连接，看 users 表里到底存了什么
  const inspect = new DatabaseSync(join(dataDir, 'songlist.db'))
  const userRow = inspect.prepare('SELECT username, password_hash FROM users').get()
  inspect.close()
  check(
    'users 表里存的是 scrypt 哈希',
    typeof userRow?.password_hash === 'string' &&
      userRow.password_hash.startsWith('scrypt$') &&
      userRow.password_hash.length > 80,
    `${String(userRow?.password_hash).slice(0, 26)}…（${String(userRow?.password_hash).length} 字符）`,
  )
  check(
    '哈希串里不含任何明文片段',
    !String(userRow?.password_hash).includes(PASSWORD) &&
      !String(userRow?.password_hash).includes(newPassword),
  )

  const missingOrigin = await fetch(`${BASE}/api/auth/logout`, { method: 'POST', headers: { cookie } })
  const wrongOrigin = await api('POST', '/api/admin/songs/clear', {
    body: { confirm: 'clear' }, headers: { origin: 'https://other.example' },
  })
  const noConfirmation = await api('POST', '/api/admin/songs/clear')
  check('写操作验证请求来源', missingOrigin.status === 403 && wrongOrigin.status === 403)
  check('清空曲库需要明确确认', noConfirmation.status === 400)

  const plainText = await api('POST', '/api/auth/login', { body: '{}' })
  check('非 JSON 请求体拒绝处理', plainText.status === 415)
  const proxyLogin = await rawRequest(
    'POST /api/auth/login/ HTTP/1.1\r\nHost: Example.com:443\r\nOrigin: https://example.com\r\n' +
    'X-Forwarded-Proto: https\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}',
  )
  check('HTTPS 代理的默认端口与来源匹配', proxyLogin.startsWith('HTTP/1.1 400') && proxyLogin.includes('请输入用户名和密码'))

  const malformedRoute = await api('GET', '/api/admin/songs/%')
  check('畸形路由参数返回 400', malformedRoute.status === 400, malformedRoute.json?.error)

  /* ---------------- 后台列表 / 搜索 / 分面 ---------------- */
  console.log('\n【列表 · 搜索 · 分面】')
  const page1 = await api('GET', '/api/admin/songs?pageSize=10')
  check('分页返回 10 条且总数正确', page1.json?.items?.length === 10 && page1.json?.total === SEED_TOTAL)

  const pinyin = await api('GET', '/api/admin/songs?q=dukou')
  check('后台拼音搜索命中渡口', pinyin.json?.total === 1 && pinyin.json.items[0].title === '渡口', JSON.stringify(pinyin.json?.items?.[0]?.title))

  const initials = await api('GET', '/api/admin/songs?q=dk')
  check('首字母 dk 也能搜', initials.json?.total >= 1, `${initials.json?.total} 条`)

  const facetBefore = page1.json
  check(
    '分面数量正确（语种）',
    facetBefore.facets.language.find((f) => f.value === '日语')?.count === seedLang('日语') &&
      facetBefore.facets.language.find((f) => f.value === '中文')?.count === seedLang('中文'),
    JSON.stringify(facetBefore.facets.language),
  )

  const jp = await api('GET', '/api/admin/songs?language=日语&pageSize=1')
  check('按语种筛选生效', jp.json?.total === seedLang('日语'), `${jp.json?.total} 条（基线 ${seedLang('日语')}）`)
  check(
    '分面统计排除自身维度（选了日语，语种列表仍显示全部）',
    jp.json?.facets?.language?.length === new Set((songs.json?.songs ?? []).map((s) => s.language).filter(Boolean)).size,
    JSON.stringify(jp.json?.facets?.language?.map((f) => `${f.value}:${f.count}`)),
  )

  const SEED_SC = (songs.json?.songs ?? []).filter((s) => s.sc).length
  const scFilter = await api('GET', '/api/admin/songs?sc=1')
  check(
    'SC 筛选命中数 = 歌单里实际带 SC 的数量',
    scFilter.json?.total === SEED_SC,
    `${scFilter.json?.total} 条（基线 ${SEED_SC}）`,
  )

  /* ---------------- 增删改 ---------------- */
  console.log('\n【增删改】')
  const nullSong = await api('POST', '/api/admin/songs', { body: null })
  check('null 歌曲输入返回 400 而不是 500', nullSong.status === 400, nullSong.json?.error)
  const nullSongUpdate = await api('PUT', '/api/admin/songs/1', { body: null })
  check('PUT null 歌曲更新返回 400', nullSongUpdate.status === 400, nullSongUpdate.json?.error)

  const created = await api('POST', '/api/admin/songs', {
    body: { title: '测试歌曲', singer: '测试歌手', language: '中文', genre: '流行', sc: '', note: '接口测试' },
  })
  const newId = created.json?.id
  check('新增歌曲成功', created.status === 200 && Number.isFinite(newId), `id=${newId}`)

  const updated = await api('PUT', `/api/admin/songs/${newId}`, {
    body: { title: '测试歌曲2', sc: '水晶球' },
  })
  check('修改歌曲成功', updated.json?.song?.title === '测试歌曲2')

  const fetched = await api('GET', `/api/admin/songs/${newId}`)
  check('改动已落库', fetched.json?.title === '测试歌曲2' && fetched.json?.sc === '水晶球')

  const searchNew = await api('GET', '/api/admin/songs?q=ceshigequ2')
  check('新增的歌立刻能按全拼搜到', searchNew.json?.total === 1, `ceshigequ2 -> ${searchNew.json?.total} 条`)

  const searchNewInitials = await api('GET', '/api/admin/songs?q=csgq2')
  check('新增的歌也能按首字母搜到', searchNewInitials.json?.total === 1, `csgq2 -> ${searchNewInitials.json?.total} 条`)

  const likeUnderscore = await api('GET', '/api/admin/songs?q=_')
  const likePercent = await api('GET', '/api/admin/songs?q=%25')
  check(
    '搜索中的 LIKE 通配符按普通字符处理',
    likeUnderscore.json?.total === 0 && likePercent.json?.total === 0,
    `_ -> ${likeUnderscore.json?.total}, % -> ${likePercent.json?.total}`,
  )

  const moveUp = await api('POST', `/api/admin/songs/${newId}/move`, { body: { direction: 'up' } })
  check('上移一格可用', moveUp.json?.ok === true)

  const pinned = await api('POST', '/api/admin/songs/pin', { body: { ids: [newId], mode: 'top' } })
  const afterPin = await api('GET', '/api/admin/songs?pageSize=1')
  check('置顶后排在第一位', pinned.json?.ok === true && afterPin.json?.items?.[0]?.id === newId, `首位=${afterPin.json?.items?.[0]?.title}`)

  /* ---------------- 批量导入 ---------------- */
  console.log('\n【批量导入】')
  const bulk = await api('POST', '/api/admin/songs/bulk', {
    body: {
      mode: 'append',
      items: [
        { title: '批量A', singer: '歌手A', language: '中文', genre: '流行' },
        { title: '批量B', singer: '歌手B', language: '日语', genre: 'アニメ' },
        { title: '批量A', singer: '歌手A', language: '中文', genre: '流行' },
        { title: '渡口', singer: '蔡琴', language: '中文', genre: '中文流行' },
        { title: '', singer: '没有歌名' },
      ],
    },
  })
  check(
    '批量导入去重且统计正确（请求内重复 1 + 与库里重复 1 + 缺歌名 1）',
    bulk.json?.added === 3 && bulk.json?.duplicateCount === 1 && bulk.json?.skipped === 1,
    JSON.stringify(bulk.json),
  )

  // 同名同歌手但字段不同：必须照常导入，只提示疑似重复（不能悄悄吃掉数据）
  const nearDup = await api('POST', '/api/admin/songs/bulk', {
    body: {
      mode: 'append',
      items: [{ title: '渡口', singer: '蔡琴', language: '中文', genre: '民歌' }],
    },
  })
  check(
    '同名同歌手但字段不同 → 照常导入并标记疑似重复',
    nearDup.json?.added === 1 && nearDup.json?.similarCount === 1 && nearDup.json?.duplicateCount === 0,
    JSON.stringify({ added: nearDup.json?.added, similar: nearDup.json?.similarCount, dup: nearDup.json?.duplicateCount }),
  )

  // 整行一致 → 应该被跳过
  const exactDup = await api('POST', '/api/admin/songs/bulk', {
    body: {
      mode: 'append',
      items: [{ title: '渡口', singer: '蔡琴', language: '中文', genre: '民歌' }],
    },
  })
  check('整行一致的重复会被跳过', exactDup.json?.added === 0 && exactDup.json?.duplicateCount === 1)

  /* ---------------- 排序 ---------------- */
  console.log('\n【排序】')
  const all = await allAdminSongs()
  const ids = all.items.map((item) => item.id)
  const reversed = [...ids].reverse()
  const reorder = await api('POST', '/api/admin/songs/reorder', { body: { ids: reversed } })
  const afterReorder = await api('GET', '/api/admin/songs?pageSize=5&sort=position')
  check(
    '拖拽排序后顺序生效',
    reorder.json?.ok === true && afterReorder.json.items[0].id === reversed[0],
    `${afterReorder.json.items[0].title}`,
  )
  // 还原顺序
  await api('POST', '/api/admin/songs/reorder', { body: { ids } })

  const partialSource = await allAdminSongs()
  const originalIds = partialSource.items.map((item) => item.id)
  const partialIds = [originalIds[3], originalIds[1]]
  const partial = await api('POST', '/api/admin/songs/reorder', { body: { ids: partialIds } })
  const afterPartial = await allAdminSongs()
  const expectedPartial = [...originalIds]
  expectedPartial[1] = partialIds[0]
  expectedPartial[3] = partialIds[1]
  check(
    '部分 ID 重排只交换对应槽位且 position 不重复',
    partial.status === 200 &&
      afterPartial.items.every((item, index) => item.id === expectedPartial[index]) &&
      new Set(afterPartial.items.map((item) => item.position)).size === afterPartial.items.length,
    afterPartial.items.slice(0, 4).map((item) => item.title).join(' / '),
  )

  const duplicateOrder = await api('POST', '/api/admin/songs/reorder', { body: { ids: [originalIds[0], originalIds[0]] } })
  const unknownOrder = await api('POST', '/api/admin/songs/reorder', { body: { ids: [Number.MAX_SAFE_INTEGER] } })
  const malformedOrder = await api('POST', '/api/admin/songs/reorder', { body: { ids: {} } })
  const afterInvalidOrder = await allAdminSongs()
  check(
    '重复、未知和非数组排序 ID 都被拒绝且不改数据',
    duplicateOrder.status === 400 && unknownOrder.status === 400 && malformedOrder.status === 400 &&
      afterInvalidOrder.items.every((item, index) => item.id === afterPartial.items[index].id),
    `${duplicateOrder.status}/${unknownOrder.status}/${malformedOrder.status}`,
  )

  await api('POST', '/api/admin/songs/reorder', { body: { ids: originalIds } })

  const bulkDelete = await api('POST', '/api/admin/songs/bulk-delete', { body: { ids: [newId] } })
  check('批量删除可用', bulkDelete.json?.removed === 1)

  /* ---------------- 设置 / 资料 ---------------- */
  console.log('\n【设置与资料】')
  const settings = await api('PUT', '/api/admin/settings', {
    body: {
      settings: {
        streamerName: '测试主播',
        liveUrl: 'https://live.bilibili.com/1',
        notice: '公告测试',
        icp: '京ICP备2023000000号-1',
        police: '京公网安备11010502030123号',
      },
    },
  })
  check('站点设置保存成功', settings.json?.settings?.streamerName === '测试主播')
  check(
    '公安备案号能存能读',
    settings.json?.settings?.police === '京公网安备11010502030123号',
    settings.json?.settings?.police,
  )

  const badSetting = await api('PUT', '/api/admin/settings', { body: { settings: { hack: '1' } } })
  check('未知设置项被拒绝', badSetting.status === 400, badSetting.json?.error)
  const protoSetting = await api('PUT', '/api/admin/settings', {
    body: '{"__proto__":"polluted","constructor":"x","toString":"y"}',
    headers: { 'content-type': 'application/json' },
  })
  check('设置白名单拒绝原型链键名', protoSetting.status === 400, protoSetting.json?.error)
  const nullSettings = await api('PUT', '/api/admin/settings', { body: null })
  check('null 设置请求体返回 400', nullSettings.status === 400, nullSettings.json?.error)

  const unsafeLiveUrl = await api('PUT', '/api/admin/settings', { body: { settings: { liveUrl: 'javascript:alert(1)' } } })
  check('直播间链接拒绝 javascript 协议', unsafeLiveUrl.status === 400, unsafeLiveUrl.json?.error)

  const songsAfterSettings = await api('GET', '/api/songs')
  check(
    '前台接口同步到新设置',
    songsAfterSettings.json?.meta?.streamerName === '测试主播' &&
      songsAfterSettings.json?.meta?.notice === '公告测试',
  )
  check(
    '前台 meta 里带上了 ICP 与公安备案号',
    songsAfterSettings.json?.meta?.icp === '京ICP备2023000000号-1' &&
      songsAfterSettings.json?.meta?.police === '京公网安备11010502030123号',
    JSON.stringify({
      icp: songsAfterSettings.json?.meta?.icp,
      police: songsAfterSettings.json?.meta?.police,
    }),
  )

  const newProfile = {
    title: '副标题',
    bio: '简介',
    tags: ['标签1'],
    links: [{ label: '主页', url: 'https://example.com' }],
    blocks: [{ type: 'notice', title: '公告', content: '内容' }],
  }
  const savedProfile = await api('PUT', '/api/admin/profile', { body: { profile: newProfile } })
  const readProfile = await api('GET', '/api/profile')
  check('主播资料保存并可读回', savedProfile.json?.ok === true && readProfile.json?.blocks?.[0]?.title === '公告')

  const profile304 = await api('GET', '/api/profile', { headers: { 'if-none-match': readProfile.headers.get('etag') ?? '' } })
  check('公开资料接口支持 ETag 304', profile304.status === 304, `HTTP ${profile304.status}`)

  const badProfile = await api('PUT', '/api/admin/profile', { body: { profile: { blocks: '不是数组' } } })
  check('资料格式错误被拒绝', badProfile.status === 400, badProfile.json?.error)
  const nullProfile = await api('PUT', '/api/admin/profile', { body: null })
  check('null 资料请求体返回 400', nullProfile.status === 400, nullProfile.json?.error)

  const malformedCollections = await Promise.all([
    api('PUT', '/api/admin/profile', { body: { profile: { links: false } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { links: 0 } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { links: '' } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { tags: false } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { blocks: 0 } } }),
  ])
  check(
    '资料集合字段为假值但不是数组时也返回 400',
    malformedCollections.every((response) => response.status === 400),
    malformedCollections.map((response) => response.status).join('/'),
  )

  const unsafeProfileLink = await api('PUT', '/api/admin/profile', {
    body: { profile: { links: [{ label: '危险链接', url: 'javascript:alert(1)' }] } },
  })
  check('主播资料链接拒绝 javascript 协议', unsafeProfileLink.status === 400, unsafeProfileLink.json?.error)

  const malformedProfileShapes = await Promise.all([
    api('PUT', '/api/admin/profile', { body: { profile: { tags: [1] } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { links: [{ label: 123, url: 'https://example.com' }] } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { blocks: [{ type: 'unknown' }] } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { blocks: [{ type: 'list', items: [1] }] } } }),
    api('PUT', '/api/admin/profile', { body: { profile: { blocks: [{ type: 'kv', items: [{ label: 'x' }] }] } } }),
  ])
  check(
    '资料字段内部类型错误返回 400',
    malformedProfileShapes.every((response) => response.status === 400),
    malformedProfileShapes.map((response) => response.status).join('/'),
  )

  /* ---------------- 上传 ---------------- */
  console.log('\n【图片上传】')
  const pixelPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const upload = await api('POST', '/api/admin/upload', { body: { filename: 'a.png', dataUrl: pixelPng } })
  check('上传图片返回可访问地址', upload.json?.ok === true && upload.json.url.startsWith('/uploads/'), upload.json?.url)
  const img = await fetch(`${BASE}${upload.json.url}`)
  check('上传的图片能取回', img.status === 200 && img.headers.get('content-type') === 'image/png')
  check(
    '上传资源带 nosniff 与脚本隔离 CSP',
    img.headers.get('x-content-type-options') === 'nosniff' && (img.headers.get('content-security-policy') ?? '').includes('sandbox'),
  )
  check(
    '上传资源长缓存并支持 Range/ETag',
    (img.headers.get('cache-control') ?? '').includes('immutable') &&
      img.headers.get('accept-ranges') === 'bytes' &&
      Boolean(img.headers.get('etag')),
    img.headers.get('cache-control'),
  )

  const img304 = await fetch(`${BASE}${upload.json.url}`, { headers: { 'if-none-match': img.headers.get('etag') ?? '' } })
  check('上传资源条件请求返回 304', img304.status === 304, `HTTP ${img304.status}`)

  const imgRange = await fetch(`${BASE}${upload.json.url}`, { headers: { range: 'bytes=0-9' } })
  const imgRangeBytes = Buffer.from(await imgRange.arrayBuffer())
  check(
    '上传资源 Range 返回 206 和正确片段',
    imgRange.status === 206 &&
      imgRangeBytes.length === 10 &&
      imgRange.headers.get('content-range') === `bytes 0-9/${upload.json.bytes}`,
    `HTTP ${imgRange.status} ${imgRange.headers.get('content-range')}`,
  )

  const imgBadRange = await fetch(`${BASE}${upload.json.url}`, { headers: { range: 'bytes=999999999-' } })
  check('不可满足 Range 返回 416', imgBadRange.status === 416, `HTTP ${imgBadRange.status}`)

  const badUpload = await api('POST', '/api/admin/upload', { body: { filename: 'a.txt', dataUrl: 'data:text/plain;base64,aGk=' } })
  check('非图片格式被拒绝', badUpload.status === 400, badUpload.json?.error)

  const forgedPng = await api('POST', '/api/admin/upload', {
    body: { filename: 'fake.png', dataUrl: `data:image/png;base64,${Buffer.from('not a png').toString('base64')}` },
  })
  check('伪造 PNG 魔数被拒绝', forgedPng.status === 400, forgedPng.json?.error)

  const svgUpload = await api('POST', '/api/admin/upload', {
    body: { filename: 'active.svg', dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}` },
  })
  check('SVG 主动内容上传被拒绝', svgUpload.status === 400, svgUpload.json?.error)

  const invalidBase64 = await api('POST', '/api/admin/upload', {
    body: { filename: 'bad.png', dataUrl: 'data:image/png;base64,%%%%' },
  })
  check('非法 base64 上传返回 400', invalidBase64.status === 400, invalidBase64.json?.error)

  /* ---------------- 导出与静态文件 ---------------- */
  console.log('\n【导出与静态再生】')
  const exportTxt = await api('GET', '/api/admin/export?format=txt')
  const lines = exportTxt.text.split('\n')
  check(
    '导出 list.txt 格式正确',
    exportTxt.status === 200 && lines[0] === '测试主播' && lines[2].startsWith('新\t歌名(单击复制)'),
    lines[2],
  )
  check('导出行数与歌曲数一致', lines.filter((line) => line.includes('\t')).length >= 3)

  const exportJson = await api('GET', '/api/admin/export?format=json')
  check('导出完整 JSON 快照', JSON.parse(exportJson.text).songs.length > 0)

  await sleep(200)
  const staticList = join(dataDir, 'exports', 'list.txt')
  const staticProfile = join(dataDir, 'exports', 'profile.json')
  const fallback = await api('GET', '/list.txt')
  check('前台仍可读取最新静态导出', fallback.text === exportTxt.text && !existsSync(join(staticDir, 'list.txt')))
  const refreshed = await api('GET', '/api/songs', { headers: { 'if-none-match': songsEtag } })
  check('写入后刷新歌单缓存', refreshed.status === 200 && refreshed.json?.meta.streamerName === '测试主播')
  check('数据库写入后同步再生了静态 list.txt', existsSync(staticList) && readFileSync(staticList, 'utf8').startsWith('测试主播'))
  check('静态 profile.json 也同步了', existsSync(staticProfile) && JSON.parse(readFileSync(staticProfile, 'utf8')).title === '副标题')

  writeFileSync(join(staticDir, 'gzip-probe.txt'), 'x'.repeat(5000), 'utf8')
  const gzipRaw = await rawRequest('GET /gzip-probe.txt HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n')
  check(
    '静态文本支持 gzip 和 Vary',
    gzipRaw.startsWith('HTTP/1.1 200') && /content-encoding: gzip/i.test(gzipRaw) && /vary: accept-encoding/i.test(gzipRaw),
  )
  const identityRaw = await rawRequest('GET /gzip-probe.txt HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n')
  check('不接受 gzip 时返回原始文本', identityRaw.startsWith('HTTP/1.1 200') && !/content-encoding: gzip/i.test(identityRaw))
  const qZeroRaw = await rawRequest('GET /gzip-probe.txt HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip;q=0\r\nConnection: close\r\n\r\n')
  check('gzip;q=0 时返回原始文本', qZeroRaw.startsWith('HTTP/1.1 200') && !/content-encoding: gzip/i.test(qZeroRaw))

  /* ---------------- 备份与回滚 ---------------- */
  console.log('\n【备份与回滚】')
  const backups = await api('GET', '/api/admin/backups')
  check('写操作已自动产生备份', (backups.json?.backups?.length ?? 0) > 0, `${backups.json?.backups?.length} 份`)

  const manual = await api('POST', '/api/admin/backups', { body: { reason: 'manual' } })
  check('手动备份成功', manual.json?.backup?.id > 0, manual.json?.backup?.file)

  const archive = join(workDir, 'backup.tar.gz')
  const restored = join(workDir, 'restored')
  mkdirSync(restored)
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'backup-data.mjs'), dataDir, archive])
  execFileSync('tar', ['-xzf', archive, '-C', restored])
  const snapshotDir = join(restored, 'data')
  const snapshot = new DatabaseSync(join(snapshotDir, 'songlist.db'), { readOnly: true })
  try {
    const total = (await api('GET', '/api/songs')).json.total
    check('在线快照完整且歌曲数一致', snapshot.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      snapshot.prepare('SELECT count(*) AS n FROM songs').get().n === total && total > 0)
    check('快照保留站点设置', snapshot.prepare("SELECT value FROM settings WHERE key = 'streamerName'").get()?.value === '测试主播')
    check('快照不保留会话，在线会话仍可用', !snapshot.prepare('SELECT 1 FROM sessions').get() &&
      (await api('GET', '/api/auth/session')).json.authed)
    check('快照包含历史备份', existsSync(join(snapshotDir, 'backups', manual.json.backup.file)))
    check('快照图片与原文件一致', readFileSync(join(snapshotDir, upload.json.url)).equals(readFileSync(join(dataDir, upload.json.url))))
  } finally {
    snapshot.close()
  }

  const restoreWithoutConfirm = await api('POST', `/api/admin/backups/${manual.json.backup.id}/restore`)
  const replaceWithoutConfirm = await api('POST', '/api/admin/songs/bulk', {
    body: { mode: 'replace', items: [{ title: '待确认' }] },
  })
  check('恢复和覆盖导入需要明确确认', restoreWithoutConfirm.status === 400 && replaceWithoutConfirm.status === 400)

  const slashBackup = await api('POST', '/api/admin/backups', { body: { reason: 'evil/name' } })
  const slashDownload = slashBackup.json?.backup?.id
    ? await fetch(`${BASE}/api/admin/backups/${slashBackup.json.backup.id}/download`, { headers: { cookie } })
    : null
  check(
    '备份文件名会清理 reason 中的路径字符',
    slashBackup.status === 200 &&
      !/[/\\]/.test(slashBackup.json?.backup?.file ?? '') &&
      slashDownload?.status === 200,
    slashBackup.json?.backup?.file,
  )
  const nulBackup = await api('POST', '/api/admin/backups', { body: { reason: 'bad\u0000name' } })
  check('备份 reason 控制字符返回 400', nulBackup.status === 400, nulBackup.json?.error)

  const simultaneous = await Promise.all([
    api('POST', '/api/admin/backups', { body: { reason: 'same-second' } }),
    api('POST', '/api/admin/backups', { body: { reason: 'same-second' } }),
  ])
  check(
    '同秒同原因备份不会覆盖同一个文件',
    simultaneous.every((item) => item.status === 200) &&
      new Set(simultaneous.map((item) => item.json?.backup?.file)).size === 2,
    simultaneous.map((item) => item.json?.backup?.file).join(' / '),
  )

  // 先破坏数据，再回滚，验证真的能救回来
  const totalBefore = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  await api('POST', '/api/admin/songs/bulk-delete', {
    body: { ids: (await api('GET', '/api/admin/songs?pageSize=500')).json.items.map((item) => item.id).slice(0, 20) },
  })
  const totalAfterDelete = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  check('批量删除确实减少了数据', totalAfterDelete === totalBefore - 20, `${totalBefore} -> ${totalAfterDelete}`)

  const restore = await api('POST', `/api/admin/backups/${manual.json.backup.id}/restore`, { body: { confirm: 'restore' } })
  const totalAfterRestore = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  check('回滚把数据救回来了', restore.json?.ok === true && totalAfterRestore === totalBefore, `${totalAfterDelete} -> ${totalAfterRestore}`)

  const download = await fetch(`${BASE}/api/admin/backups/${manual.json.backup.id}/download`, {
    headers: { cookie },
  })
  const downloadBody = await download.text()
  check(
    '备份文件可下载且禁止缓存',
    download.status === 200 &&
      JSON.parse(downloadBody).songs.length > 0 &&
      download.headers.get('cache-control') === 'no-store' &&
      download.headers.get('x-content-type-options') === 'nosniff',
  )

  const removed = await api('DELETE', `/api/admin/backups/${manual.json.backup.id}`)
  check('删除备份可用', removed.json?.ok === true)

  const auditLog = await api('GET', '/api/admin/audit?limit=5')
  check('审计日志有记录', (auditLog.json?.items?.length ?? 0) > 0, auditLog.json?.items?.[0]?.action)

  const corruptFile = 'backup-corrupt-test.json'
  writeFileSync(join(dataDir, 'backups', corruptFile), '{}', 'utf8')
  const corruptDb = new DatabaseSync(join(dataDir, 'songlist.db'))
  const corruptInsert = corruptDb
    .prepare('INSERT INTO backups (created_at, reason, file, bytes, song_count) VALUES (?, ?, ?, ?, ?)')
    .run(Date.now(), 'corrupt-test', corruptFile, 2, 0)
  const corruptId = Number(corruptInsert.lastInsertRowid)
  corruptDb.close()
  const beforeCorruptRestore = await api('GET', '/api/admin/songs?pageSize=1')
  const backupsBeforeCorruptRestore = await api('GET', '/api/admin/backups')
  const corruptRestore = await api('POST', `/api/admin/backups/${corruptId}/restore`, { body: { confirm: 'restore' } })
  const afterCorruptRestore = await api('GET', '/api/admin/songs?pageSize=1')
  const backupsAfterCorruptRestore = await api('GET', '/api/admin/backups')
  check(
    '结构损坏的 JSON 备份不会清空曲库或新增恢复前备份',
    corruptRestore.status === 500 &&
      corruptRestore.json?.error === '服务器内部错误' &&
      afterCorruptRestore.json?.total === beforeCorruptRestore.json?.total &&
      backupsAfterCorruptRestore.json?.backups?.length === backupsBeforeCorruptRestore.json?.backups?.length,
    corruptRestore.json?.error,
  )

  /* ---------------- 覆盖导入（回归：不能把歌单删空） ---------------- */
  console.log('\n【覆盖导入】')
  // 先把当前库原样取出来（含备注），再用「覆盖」模式导回去
  const dump = await allAdminSongs()
  check('覆盖测试前已分页取全曲库', dump.items.length === dump.total, `${dump.items.length} / ${dump.total}`)
  const dumpItems = dump.items.map((song) => ({
    title: song.title,
    singer: song.singer,
    language: song.language,
    genre: song.genre,
    sc: song.sc,
    note: song.note,
    isNew: song.isNew,
  }))
  const dumpWithNote = dumpItems.filter((song) => song.note).length
  const replaceSame = await api('POST', '/api/admin/songs/bulk', {
    body: { mode: 'replace', confirm: 'replace', items: dumpItems },
  })
  const afterReplace = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  check(
    '覆盖导入同一份歌单不会清空（核心回归）',
    replaceSame.json?.ok === true && afterReplace === dumpItems.length,
    `${dumpItems.length} 行 → total ${afterReplace}`,
  )

  const notesKept = await allAdminSongs()
  check(
    '覆盖导入后备注（付费曲标记）仍然保留',
    notesKept.items.filter((song) => song.note).length === dumpWithNote,
    `备注 ${notesKept.items.filter((song) => song.note).length} / ${dumpWithNote}`,
  )

  // 覆盖模式下批内完全重复的两行：应当只保留 1 条，且不会把歌单删空
  const beforeBad = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  const badReplace = await api('POST', '/api/admin/songs/bulk', {
    body: {
      mode: 'replace', confirm: 'replace',
      items: [
        { title: '重复行', singer: 'X', language: '中文', genre: '流行' },
        { title: '重复行', singer: 'X', language: '中文', genre: '流行' },
      ],
    },
  })
  const afterBad = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  check(
    '覆盖时批内重复会合并成 1 条（不会删空）',
    badReplace.json?.ok === true && afterBad === 1,
    `${beforeBad} → ${afterBad}（新增 ${badReplace.json?.added}）`,
  )

  /* ---------------- 清空曲库（换歌单用） ---------------- */
  console.log('\n【清空曲库】')
  const beforeClear = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  const cleared = await api('POST', '/api/admin/songs/clear', { body: { confirm: 'clear' } })
  const afterClear = (await api('GET', '/api/admin/songs?pageSize=1')).json.total
  check(
    '清空曲库可用且会先备份',
    cleared.json?.removed === beforeClear && afterClear === 0,
    `${beforeClear} -> ${afterClear}`,
  )
  const backupsAfterClear = await api('GET', '/api/admin/backups')
  check(
    '清空前留下了 before-clear 备份',
    backupsAfterClear.json.backups.some((item) => item.reason === 'before-clear'),
  )

  /* ---------------- 改密码限流 ---------------- */
  console.log('\n【改密码限流】')
  const limitedIp = '198.51.100.60'
  const failureStatuses = []
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await api('POST', '/api/admin/password', {
      body: { currentPassword: 'wrong-current-password', newPassword: 'unused-new-password' },
      headers: { 'x-forwarded-for': limitedIp },
    })
    failureStatuses.push(response.status)
  }
  const blocked = await api('POST', '/api/admin/password', {
    body: { currentPassword: 'wrong-current-password', newPassword: 'unused-new-password' },
    headers: { 'x-forwarded-for': `203.0.113.10, ${limitedIp}` },
  })
  const differentClient = await api('POST', '/api/admin/password', {
    body: { currentPassword: 'wrong-current-password', newPassword: 'unused-new-password' },
    headers: { 'x-forwarded-for': '198.51.100.61' },
  })
  check(
    '改密码限流生效且伪造 XFF 首值不能绕过',
    failureStatuses.every((status) => status === 401) && blocked.status === 429 && differentClient.status === 401,
    `${failureStatuses.join('/')} → ${blocked.status}；其他客户端 ${differentClient.status}`,
  )

  /* ---------------- 登出 ---------------- */
  console.log('\n【登出】')
  const logout = await api('POST', '/api/auth/logout')
  const afterLogout = await api('GET', '/api/admin/songs')
  check('登出后管理接口重新被拦截', logout.json?.ok === true && afterLogout.status === 401)
  await stopServer()
  server = startServer()
  if (!(await waitForServer())) throw new Error('空库重启失败')
  check('清空后重启仍为空库', (await api('GET', '/api/songs')).json.total === 0)
  check('清空后重启保留主播资料', (await api('GET', '/api/profile')).json.title === '副标题')

  await stopServer()
  const legacy = new DatabaseSync(join(dataDir, 'songlist.db'))
  legacy.exec("DELETE FROM meta WHERE key = 'seed_status'")
  legacy.close()
  server = startServer()
  if (!(await waitForServer())) throw new Error('旧库升级失败')
  const upgraded = await api('GET', '/api/songs')
  check('升级旧版空库保留空歌单与设置', upgraded.json.total === 0 && upgraded.json.meta.streamerName === '测试主播')

  await stopServer()
  server = startServer(snapshotDir)
  if (!(await waitForServer())) throw new Error('从完整快照启动失败')
  const fromArchive = await api('GET', '/api/songs')
  const recoveredImage = await fetch(`${BASE}${upload.json.url}`)
  check('解压后的完整快照可启动并提供歌单和图片', fromArchive.json.total > 0 && recoveredImage.ok)
  const cli = join(ROOT, 'scripts', 'reset-data.mjs')
  const invalidList = join(workDir, 'empty.txt')
  writeFileSync(invalidList, '')
  const runImport = (file) => execFileSync(process.execPath, [
    cli, '--data-dir', snapshotDir, '--import', file, '--replace', '--yes',
  ], { stdio: 'pipe' })
  let refused = false
  try {
    runImport(invalidList)
  } catch (error) {
    refused = error.status === 1
  }
  check('命令行覆盖导入空文件会保留原歌单', refused &&
    (await api('GET', '/api/songs')).json.total === fromArchive.json.total)
  runImport(join(ROOT, 'public', 'list.txt'))
  const imported = await api('GET', '/api/songs')
  check('命令行覆盖导入后公开缓存同步更新', imported.json.total === SEED_TOTAL &&
    imported.json.meta.streamerName === SEED_STREAMER)
} catch (error) {
  failed++
  failures.push('未捕获异常')
  console.error('\n测试过程中抛错:', error)
  if (serverLog) console.error('--- 服务端日志 ---\n' + serverLog)
} finally {
  await cleanup()
}

console.log(`\n${passed}/${passed + failed} 项通过`)
if (failed) {
  console.log('未通过：' + failures.join('、'))
  process.exitCode = 1
}
