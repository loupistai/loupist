import { expect, it } from 'vitest'
import { canonicalSourceUrl, worldSourceUrl } from './public-source-url'

it('matches Rust canonicalSourceUrl decoded query parity', () => {
  expect(canonicalSourceUrl('https://example.org/doc?q=a+b')).toBe('https://example.org/doc?q=a+b')
  expect(canonicalSourceUrl('https://example.org/doc?q=a%20b')).toBe(
    'https://example.org/doc?q=a+b'
  )
  expect(canonicalSourceUrl('https://example.org/doc?q=a%2Bb&b=1&a=2')).toBe(
    'https://example.org/doc?a=2&b=1&q=a%2Bb'
  )
  expect(
    canonicalSourceUrl(
      'https://example.org/doc?utm_source=x&%75tm_medium=y&q=%EC%82%BC%EC%84%B1+%EC%A0%84%EC%9E%90'
    )
  ).toBe('https://example.org/doc?q=%EC%82%BC%EC%84%B1+%EC%A0%84%EC%9E%90')
  expect(canonicalSourceUrl('https://example.org/doc?fbclid=1&gclid=2&utm_=keep&flag')).toBe(
    'https://example.org/doc?flag=&utm_=keep'
  )
  expect(canonicalSourceUrl('https://www.Example.ORG:443/path///?q=%7Etest*_-.#frag')).toBe(
    'https://example.org/path?q=%7Etest*_-.'
  )
  expect(canonicalSourceUrl('https://example.org/doc?%F0%9F%94%A5=1&%EF%BC%A1=2')).toBe(
    'https://example.org/doc?%F0%9F%94%A5=1&%EF%BC%A1=2'
  )
})

it('only exempts canonical explorer paths from the World identifier guard', () => {
  const hash = '0123456789abcdef'.repeat(4)
  const url = `https://etherscan.io/tx/0x${hash}`
  for (const value of [url, `https://mempool.space/block/${hash}`]) {
    expect(worldSourceUrl.safeParse(value).success).toBe(true)
  }
  for (const value of [
    `${url}?token=foo`,
    `${url}#sig=123`,
    url.replace('.io', '.io.evil.org'),
    url.replace('tx', 'private'),
    url.replace('tx', 'secret/../tx')
  ]) {
    expect(worldSourceUrl.safeParse(value).success).toBe(false)
  }
})
