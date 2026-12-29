import { vi } from 'vitest'
import type * as ProcessHost from '@orca/process-host'
import type * as Os from 'node:os'
import type * as ChildProcess from 'node:child_process'
const fixture = vi.hoisted(() => ({
  items: new Map<string, string>(),
  denied: new Set<string>(),
  calls: 0,
  home: '',
  corruptNextWrite: false
}))
vi.mock('node:os', async (original) => ({
  ...(await original<typeof Os>()),
  homedir: () => fixture.home,
  userInfo: () => ({ homedir: fixture.home, username: 'synthetic' })
}))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof ChildProcess>()),
  execFile: (
    _file: string,
    args: string[],
    _options: unknown,
    finish: (error: Error | null, stdout?: string) => void
  ) => {
    fixture.calls++
    if (args[0] === '-i') {
      return {
        stdin: {
          on() {},
          end(command: string) {
            const [, account, service, hex] =
              /^add-generic-password -U -a "([^"]+)" -s "([^"]+)" -X (\w+)\n$/.exec(command)!
            fixture.items.set(
              `${service}:${account}`,
              fixture.corruptNextWrite ? '{}' : Buffer.from(hex, 'hex').toString()
            )
            fixture.corruptNextWrite = false
            finish(null, '')
          }
        }
      }
    }
    const key = `${args[2]}:${args[4]}`
    const value = fixture.items.get(key)
    if (fixture.denied.has(key) || !value) {
      finish(
        Object.assign(new Error('synthetic refusal'), { code: fixture.denied.has(key) ? 51 : 44 })
      )
    } else {
      if (args[0] === 'delete-generic-password') {
        fixture.items.delete(key)
      }
      finish(null, value)
    }
    return {}
  }
}))
vi.mock('@orca/process-host', async (original) => ({
  ...(await original<typeof ProcessHost>()),
  runProcess: async ({ args, input }: { args: string[]; input: string }) => {
    fixture.calls++
    fixture.items.set(`${args.at(-3)}:${args.at(-2)}`, input)
    return { code: 0, stdout: '0' }
  }
}))

export const store = fixture
