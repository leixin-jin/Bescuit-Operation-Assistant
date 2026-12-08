// @vitest-environment node
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, test, vi } from 'vitest'
import { processInvoiceIntakeQueueMessage } from '@/lib/server/extraction'
import { getInvoiceDocumentPreviewResponse } from '@/lib/server/queries/document-preview'
import type { InvoiceIntakeQueueMessage } from '@/lib/server/queue'

vi.mock('@tanstack/react-start/server-entry', () => ({
  default: {
    fetch: vi.fn(async () => new Response('app ok')),
  },
}))

vi.mock('@/lib/server/queries/document-preview', () => ({
  getInvoiceDocumentPreviewResponse: vi.fn(),
}))

vi.mock('@/lib/server/extraction', () => ({
  processInvoiceIntakeQueueMessage: vi.fn(),
}))

import server from '@/server'

const ctx = {} as ExecutionContext

function createQueueMessage(input: { attempts: number; body: unknown }) {
  return {
    id: 'message-1',
    attempts: input.attempts,
    body: input.body,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

const teamDomain = 'https://team.example.test'
const env = {
  MODE: 'production',
  ACCESS_TEAM_DOMAIN: teamDomain,
  ACCESS_AUD: 'app-aud',
}

const signingKeys = await generateKeyPair('RS256')
const otherKeys = await generateKeyPair('RS256')
const jwks = { keys: [{ ...(await exportJWK(signingKeys.publicKey)), alg: 'RS256' }] }

vi.stubGlobal('fetch', vi.fn(async () => Response.json(jwks)))

function signToken(
  overrides: { aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {},
) {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(overrides.iss ?? teamDomain)
    .setAudience(overrides.aud ?? 'app-aud')
    .setExpirationTime(overrides.exp ?? '5m')
    .sign(overrides.key ?? signingKeys.privateKey)
}

function requestWithToken(token?: string, path = '/') {
  return new Request(`https://app.example.test${path}`, {
    headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {},
  })
}

describe('worker entry auth', () => {
  test('allows production requests with a valid Access token', async () => {
    const response = await server.fetch(requestWithToken(await signToken()), env, ctx)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('app ok')
  })

  test('rejects production requests without an Access token', async () => {
    const response = await server.fetch(requestWithToken(), env, ctx)

    expect(response.status).toBe(403)
  })

  test.each([
    ['another application', () => signToken({ aud: 'other-aud' })],
    ['another team', () => signToken({ iss: 'https://other.example.test' })],
    ['an expired session', () => signToken({ exp: '-1m' })],
    ['an unknown key', () => signToken({ key: otherKeys.privateKey })],
  ])('rejects a token from %s', async (_name, createToken) => {
    const response = await server.fetch(requestWithToken(await createToken()), env, ctx)

    expect(response.status).toBe(403)
  })

  test('keeps development requests open', async () => {
    const response = await server.fetch(requestWithToken(), {}, ctx)

    expect(response.status).toBe(200)
  })

  test('fails closed when production auth is not configured', async () => {
    const response = await server.fetch(requestWithToken(), { MODE: 'production' }, ctx)

    expect(response.status).toBe(500)
    expect(await response.text()).toBe('Application auth is not configured')
  })

  test('blocks invoice document previews before preview handling', async () => {
    vi.mocked(getInvoiceDocumentPreviewResponse).mockClear()

    const response = await server.fetch(
      requestWithToken(undefined, '/api/invoice-document-preview/job-1'),
      env,
      ctx,
    )

    expect(response.status).toBe(403)
    expect(getInvoiceDocumentPreviewResponse).not.toHaveBeenCalled()
  })
})

describe('worker queue handling', () => {
  test('failed valid messages are retried instead of acked at max attempts', async () => {
    vi.mocked(processInvoiceIntakeQueueMessage).mockRejectedValueOnce(
      new Error('extractor unavailable'),
    )

    const message = createQueueMessage({
      attempts: 3,
      body: {
        jobId: 'job-queue-retry',
        sourceDocumentId: 'source-document-1',
        r2Key: 'invoice-source/source-document-1.pdf',
        fileName: 'invoice.pdf',
        mimeType: 'application/pdf',
        uploadedAt: '2026-05-21T10:00:00.000Z',
      },
    })

    await server.queue(
      {
        queue: 'bescuit-operation-assistant-intake',
        messages: [message],
      } as unknown as MessageBatch<InvoiceIntakeQueueMessage>,
      {} as Env,
    )

    expect(message.ack).not.toHaveBeenCalled()
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 })
  })
})
