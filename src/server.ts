import handler from '@tanstack/react-start/server-entry'

import { requireCloudflareAccess } from '@/lib/server/access'
import { type AppBindings } from '@/lib/server/bindings'
import { processInvoiceIntakeQueueMessage } from '@/lib/server/extraction'
import { getInvoiceDocumentPreviewResponse } from '@/lib/server/queries/document-preview'
import {
  isInvoiceIntakeQueueMessage,
  QUEUE_RETRY_DELAY_SECONDS,
  type InvoiceIntakeQueueMessage,
} from '@/lib/server/queue'

export default {
  async fetch(request: Request, env: AppBindings, ctx: ExecutionContext) {
    const authResponse = await requireCloudflareAccess(request, env)

    if (authResponse) {
      return authResponse
    }

    const url = new URL(request.url)
    const documentPreviewPrefix = '/api/invoice-document-preview/'

    if (url.pathname.startsWith(documentPreviewPrefix)) {
      const jobId = decodeURIComponent(url.pathname.slice(documentPreviewPrefix.length))

      if (!jobId) {
        return new Response('Missing invoice job id', { status: 400 })
      }

      return getInvoiceDocumentPreviewResponse(env, jobId)
    }

    const handlerOptions = {
      context: {
        env,
        ctx,
      },
    } as unknown as Parameters<typeof handler.fetch>[1]

    return handler.fetch(request, handlerOptions)
  },
  async queue(
    batch: MessageBatch<InvoiceIntakeQueueMessage>,
    env: AppBindings,
  ) {
    for (const message of batch.messages) {
      if (!isInvoiceIntakeQueueMessage(message.body)) {
        console.error('Discarding malformed intake queue message.', {
          queue: batch.queue,
          messageId: message.id,
        })
        message.ack()
        continue
      }

      try {
        await processInvoiceIntakeQueueMessage(env, message.body)
        message.ack()
      } catch (error) {
        console.error('Invoice intake queue consumer failed.', {
          queue: batch.queue,
          messageId: message.id,
          jobId: message.body.jobId,
          attempts: message.attempts,
          error: error instanceof Error ? error.message : 'Unknown queue error',
        })

        message.retry({
          delaySeconds: QUEUE_RETRY_DELAY_SECONDS,
        })
      }
    }
  },
}
