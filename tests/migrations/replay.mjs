// A disposable loopback cluster lets us test row-level security as non-superusers.
// Never use the application's database URL, credentials or Supabase project.
import { execFileSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const migrations = 'supabase/migrations'
const files = readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()
const versions = files.map(name => /^(\d+)_/.exec(name)?.[1])
if (!files.length || versions.includes(undefined) || new Set(versions).size !== files.length) {
  throw new Error('Expected migrations with unique numeric versions')
}

const root = mkdtempSync(join(tmpdir(), 'buildicy-migrations-'))
const dir = join(root, 'data')
const log = join(root, 'postgres.log')
const passwordFile = join(root, 'password')
const port = String(randomInt(49152, 65536))
const password = randomBytes(32).toString('hex')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)))
const run = (program, args, options) => execFileSync(program, args, {
  env, windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'], ...options,
})

try {
  writeFileSync(passwordFile, password + '\n', { mode: 0o600 })
  run('initdb', ['-D', dir, '-U', 'replay', '--no-sync', '--locale=C', '-E', 'UTF8',
    '-A', 'scram-sha-256', '--pwfile', passwordFile])
  rmSync(passwordFile)
  try {
    run('pg_ctl', ['-D', dir, '-l', log, '-o', `-h 127.0.0.1 -p ${port} -F -c unix_socket_directories=`, '-w', 'start'])
  } catch (error) {
    if (existsSync(log)) console.error(readFileSync(log, 'utf8'))
    throw error
  }
  const inputs = ['tests/migrations/platform.sql']
  for (const file of files) {
    if (file.startsWith('20261210_')) inputs.push('tests/migrations/legacy.sql')
    inputs.push(join(migrations, file))
  }
  inputs.push('tests/migrations/check.sql')
  for (const file of inputs) {
    run('psql', ['-X', '-w', '-h', '127.0.0.1', '-p', port, '-U', 'replay', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', file], {
      env: { ...env, PGPASSWORD: password, PGOPTIONS: '-c client_min_messages=warning', PGCLIENTENCODING: 'UTF8' },
    })
  }
  console.log(`Replayed ${files.length} migrations and passed SQL checks in temporary PostgreSQL.`)
} finally {
  if (existsSync(join(dir, 'postmaster.pid'))) run('pg_ctl', ['-D', dir, '-m', 'fast', '-w', 'stop'])
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
