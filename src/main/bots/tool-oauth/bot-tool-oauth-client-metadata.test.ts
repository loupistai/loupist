import { expect, it } from 'vitest'
import { documentClient } from './bot-tool-oauth-document'

it('does not use a hosted client when the issuer supports only a metadata document', async () => {
  const metadata = {
    issuer: 'https://example.test',
    authorization_endpoint: 'https://example.test/authorize',
    token_endpoint: 'https://example.test/token',
    response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true
  }
  await expect(documentClient(metadata)).resolves.toBeUndefined()
})
