/**
 * 在线备份。示例：node scripts/backup-data.mjs /opt/songlist/data /srv/backup/songlist.tar.gz
 * 在目标目录内生成并校验独立快照，成功后才发布压缩包。
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [source, destination] = process.argv.slice(2)
if (!source || !destination?.endsWith('.tar.gz')) {
  console.error('用法：node scripts/backup-data.mjs <数据目录> <目标文件.tar.gz>')
  process.exit(1)
}

function copyRegularFile(from, to, name) {
  if (basename(name) !== name || name === '.' || name === '..') throw new Error('无效的文件名')
  const file = join(from, name)
  if (!lstatSync(file).isFile()) throw new Error(`需要普通文件：${file}`)
  copyFileSync(file, join(to, name))
}

function snapshot(dataDir, output) {
  for (const name of ['uploads', 'backups']) {
    if (!lstatSync(join(dataDir, name)).isDirectory()) throw new Error(`目录无效：${name}`)
  }
  if (!lstatSync(join(dataDir, 'songlist.db')).isFile()) throw new Error('数据库文件无效')
  const database = new DatabaseSync(join(dataDir, 'songlist.db'), { readOnly: true })
  const file = join(output, 'songlist.db')
  try {
    database.exec('PRAGMA busy_timeout = 5000')
    database.prepare('VACUUM INTO ?').run(file)
  } finally {
    database.close()
  }

  const copy = new DatabaseSync(file)
  try {
    copy.exec('PRAGMA journal_mode = DELETE')
    copy.exec('PRAGMA secure_delete = ON')
    copy.exec('DELETE FROM sessions')
    const result = copy.prepare('PRAGMA integrity_check').get()
    if (result.integrity_check !== 'ok' || copy.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('SQLite 快照校验失败')
    }
    const backups = join(output, 'backups')
    mkdirSync(backups)
    for (const { file } of copy.prepare('SELECT file FROM backups').all()) {
      copyRegularFile(join(dataDir, 'backups'), backups, file)
    }
  } finally {
    copy.close()
  }

  const uploads = join(output, 'uploads')
  mkdirSync(uploads)
  for (const entry of readdirSync(join(dataDir, 'uploads'), { withFileTypes: true })) {
    if (entry.isFile()) copyRegularFile(join(dataDir, 'uploads'), uploads, entry.name)
  }
}

process.umask(0o077)
const target = resolve(destination)
mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
const dataDir = realpathSync(source)
const outputPath = relative(dataDir, join(realpathSync(dirname(target)), basename(target)))
if (!isAbsolute(outputPath) && !outputPath.startsWith('..' + sep)) {
  throw new Error('请在数据目录外保存完整备份，避免归档被公开访问或重复打包')
}
const work = mkdtempSync(join(dirname(target), '.songlist-backup-'))
try {
  const data = join(work, 'data')
  const archive = join(work, 'snapshot.tar.gz')
  mkdirSync(data)
  snapshot(dataDir, data)
  execFileSync('tar', ['-czf', archive, '-C', work, 'data'])
  execFileSync('tar', ['-tzf', archive], { stdio: ['ignore', 'ignore', 'inherit'] })
  renameSync(archive, target)
  console.log(`备份已生成：${target}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
