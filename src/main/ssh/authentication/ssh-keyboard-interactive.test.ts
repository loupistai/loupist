import { describe, expect, it } from 'vitest'
import { SshConnectionAttempt } from '../connection/ssh-connection-attempt'
import type { SshCachedCredentials } from '../connection/ssh-connection-base'

// Drive the same challenge and acceptance callbacks as ssh2 without starting a transport.
class OfflineLogin extends SshConnectionAttempt {
  handshake() {
    this.setState('connecting')
    const login = this.beginSsh2Login(this.getConnectGeneration())
    return {
      ask: async (prompt: string) => {
        const answers = await login.answerKeyboardInteractive(
          'fixture.invalid',
          '',
          '',
          [{ prompt, echo: false }],
          () => {}
        )
        return answers?.[0]
      },
      accept: login.onConnected
    }
  }
}

function startLogin(answers: string[], credentials?: SshCachedCredentials) {
  const prompts: string[] = []
  const connection = new OfflineLogin(
    { id: 'target-1', label: 'host', host: 'fixture.invalid', port: 22, username: 'user' },
    {
      onStateChange: () => {},
      onCredentialRequest: async (_targetId, kind, detail) => {
        prompts.push(kind === 'password' ? 'login password' : detail)
        return answers.shift() ?? null
      }
    },
    credentials
  )
  return { connection, prompts }
}

describe('keyboard-interactive password handling', () => {
  it('signs in again with a new password only after the host accepted it', async () => {
    const { connection, prompts } = startLogin(['old', 'new', 'typo', 'old', 'new', 'new'])
    for (const confirmation of ['typo', 'new']) {
      const round = connection.handshake()
      expect(await round.ask('Password: ')).toBe('old')
      expect(await round.ask('New UNIX password: ')).toBe('new')
      expect(connection.isAwaitingCredential()).toBe(true)
      expect(await round.ask('Retype new UNIX password: ')).toBe(confirmation)
      expect(connection.getReusableCredentials()).toBeNull()
      if (confirmation === 'new') {
        round.accept()
      }
    }
    expect(prompts).toEqual([
      'login password',
      'New UNIX password:',
      'Retype new UNIX password:',
      'login password',
      'New UNIX password:',
      'Retype new UNIX password:'
    ])
    const credentials = connection.getReusableCredentials()
    expect(credentials).toEqual({ password: 'new', passphrase: null })
    const replacement = startLogin([], credentials ?? undefined)
    const retry = replacement.connection.handshake()
    expect(await retry.ask('Password: ')).toBe('new')
    retry.accept()
    expect(replacement.connection.getState().status).toBe('connected')
    expect(replacement.prompts).toEqual([])
  })

  it('never saves the answers of a rejected password change', async () => {
    const { connection, prompts } = startLogin(['old', 'new', 'typo', 'old'])
    const rejected = connection.handshake()
    expect(await rejected.ask('Password: ')).toBe('old')
    expect(await rejected.ask('New password: ')).toBe('new')
    expect(await rejected.ask('Confirm password: ')).toBe('typo')
    expect(connection.getReusableCredentials()).toBeNull()
    const retry = connection.handshake()
    expect(await retry.ask('Password: ')).toBe('old')
    retry.accept()
    expect(prompts).toEqual([
      'login password',
      'New password:',
      'Confirm password:',
      'login password'
    ])
    expect(connection.getReusableCredentials()).toEqual({ password: 'old', passphrase: null })
  })

  it('discards unverified answers when another handshake succeeds without asking for a password', async () => {
    const { connection } = startLogin(['new'], { password: 'old', passphrase: null })
    const rejected = connection.handshake()
    expect(await rejected.ask('Password: ')).toBe('old')
    expect(await rejected.ask('New password: ')).toBe('new')
    connection.handshake().accept()
    expect(connection.getReusableCredentials()).toBeNull()
  })

  it.each([
    'New password: ',
    'Enter new password. Minimum 8 characters: ',
    'New password required. New UNIX password: ',
    'New password required. Confirm password: '
  ])('never answers %j with the saved password', async (prompt) => {
    const { connection, prompts } = startLogin(['new'], { password: 'old', passphrase: null })
    expect(await connection.handshake().ask(prompt)).toBe('new')
    expect(prompts).toEqual([prompt.trim()])
    expect(connection.getReusableCredentials()).toBeNull()
  })
})
