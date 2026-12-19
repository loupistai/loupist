export async function* boundedInput(
  input: AsyncIterable<Uint8Array>,
  lines: boolean,
  limit = 1048576,
  isolateLines = false
) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let chunks: Buffer[] = []
  const decode = () => {
    try {
      return size > limit ? '' : decoder.decode(Buffer.concat(chunks)).trim()
    } catch (error) {
      if (isolateLines && lines) {
        return ''
      }
      throw error
    }
  }
  for await (const bytes of input) {
    let rest = Buffer.from(bytes)
    while (rest.length) {
      const end = lines ? rest.indexOf(10) : -1
      const data = end < 0 ? rest : rest.subarray(0, end)
      size += data.length
      if (size > limit) {
        if (!lines || !isolateLines) {
          throw new Error('frame_too_large')
        }
        chunks = []
      } else {
        chunks.push(data)
      }
      if (end < 0) {
        break
      }
      const line = decode()
      if (line || (isolateLines && size)) {
        yield line
      }
      chunks = []
      size = 0
      rest = rest.subarray(end + 1)
    }
  }
  const tail = decode()
  if (tail || (isolateLines && size)) {
    yield tail
  }
}

export async function rawInput(input: AsyncIterable<Uint8Array>, limit = 16 * 1024 * 1024) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('invalid_limit')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of input) {
    if (!(chunk instanceof Uint8Array)) {
      throw new Error('binary_input_required')
    }
    size += chunk.byteLength
    if (size > limit) {
      throw new Error('frame_too_large')
    }
    if (chunk.byteLength) {
      chunks.push(Buffer.from(chunk))
    }
  }
  return Buffer.concat(chunks, size)
}
