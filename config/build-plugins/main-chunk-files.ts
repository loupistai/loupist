import {
  PACKED_BACKEND_LAZY_CHUNK_PREFIX,
  PACKED_LAZY_CHUNK_PREFIX,
  UNPACKED_CHUNK_PREFIX
} from './main-chunk-groups'

export function isMainChunkFile(fileName: string): boolean {
  return fileName.startsWith('chunks/') && fileName.endsWith('.js')
}

export function isUnpackedMainChunkFile(fileName: string): boolean {
  return fileName.startsWith(`chunks/${UNPACKED_CHUNK_PREFIX}`) && fileName.endsWith('.js')
}

export function isMainLazyChunkFile(fileName: string): boolean {
  return fileName.startsWith(`chunks/${PACKED_LAZY_CHUNK_PREFIX}`) && fileName.endsWith('.js')
}

export function isAnyPackedLazyChunkFile(fileName: string): boolean {
  return (
    isMainLazyChunkFile(fileName) ||
    (fileName.startsWith(`chunks/${PACKED_BACKEND_LAZY_CHUNK_PREFIX}`) && fileName.endsWith('.js'))
  )
}
