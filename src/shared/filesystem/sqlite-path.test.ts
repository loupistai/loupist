import { win32 } from 'node:path'
import { expect, it } from 'vitest'
import { sqlitePath } from './sqlite-path'

it('namespaces only absolute local Windows SQLite filenames and preserves sidecar names', () => {
  const root =
    'C:\\Users\\test\\AppData\\Local\\Packages\\JunhoYoon.Loupist_abcdefghijklm\\LocalCache\\Roaming\\'
  const path = win32.join(
    root,
    'loupist-desktop',
    'profiles',
    'local-default',
    'loupist',
    'lens',
    'b'.repeat(64),
    'c'.repeat(64),
    'index.sqlite'
  )
  expect(path.length).toBeGreaterThan(260)
  const extended = `\\\\?\\${path}`
  expect(sqlitePath(path, 'win32')).toBe(extended)
  for (const sidecar of ['-wal', '-shm']) {
    expect(sqlitePath(path + sidecar, 'win32')).toBe(extended + sidecar)
  }
  for (const value of [
    extended,
    ':memory:',
    '',
    'file:C:/profile/db?mode=ro',
    new URL('file:///C:/db?mode=rw'),
    Buffer.from(path),
    'C:relative.db',
    'relative.db',
    '\\\\server\\share\\db',
    'C:\\db:stream'
  ]) {
    expect(sqlitePath(value, 'win32')).toBe(value)
  }
  expect(sqlitePath(path, 'linux')).toBe(path)
  expect(sqlitePath(path, 'darwin')).toBe(path)
})
