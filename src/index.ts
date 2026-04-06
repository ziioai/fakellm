import { Hono } from 'hono'
import type { Context } from 'hono'
import responses from '../data/responses.json'

type ThinkingMode = 'enabled' | 'disabled'

interface ChatMessageParam {
  role?: string
  content?: unknown
}

interface ChatCompletionRequestBody {
  model?: string
  messages?: ChatMessageParam[]
  stream?: boolean
  temperature?: number
  thinking?: {
    type?: ThinkingMode | string
  }
}

interface CompletionMessage {
  role: 'assistant'
  content: string
  reasoning_content?: string
}

interface ChatCompletionResponse {
  id: string
  object: 'chat.completion'
  created: number
  model: string
  choices: Array<{
    index: 0
    message: CompletionMessage
    finish_reason: 'stop'
  }>
  usage: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

interface ChatCompletionChunk {
  id: string
  object: 'chat.completion.chunk'
  created: number
  model: string
  choices: Array<{
    index: 0
    delta: {
      role?: 'assistant'
      content?: string
      reasoning_content?: string
    }
    finish_reason: 'stop' | null
  }>
}

const app = new Hono()

const DEFAULT_MODEL = 'fakellm-f0-lite'
const THOUGHT_CONTENT = '我得好好想一想...啊！有了！就这么回复——'
const STREAM_DELAY_MS = 5
const MODEL_LIST = ['fakellm-f0-lite', 'fakellm-f0-pro']

const RESPONSE_POOL = Array.isArray(responses)
  ? responses.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  : []

const encoder = new TextEncoder()

const createId = (prefix: string): string => {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const sleep = async (milliseconds: number): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

const normalizeContent = (content: unknown): string => {
  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    return content.map((part) => normalizeContent(part)).join('')
  }

  if (content == null) {
    return ''
  }

  if (typeof content === 'object') {
    try {
      return JSON.stringify(content)
    } catch {
      return String(content)
    }
  }

  return String(content)
}

const countPromptTokens = (messages: ChatMessageParam[] | undefined): number => {
  if (!Array.isArray(messages)) {
    return 0
  }

  return messages.reduce((total, message) => {
    return total + normalizeContent(message.content).length
  }, 0)
}

const pickResponseText = (): string => {
  if (RESPONSE_POOL.length === 0) {
    return '收到，已为你完成。'
  }

  const selectedIndex = Math.floor(Math.random() * RESPONSE_POOL.length)
  return RESPONSE_POOL[selectedIndex] ?? '收到，已为你完成。'
}

const getThinkingEnabled = (body: ChatCompletionRequestBody): boolean => {
  if (body.thinking?.type === 'enabled') {
    return true
  }

  if (body.thinking?.type === 'disabled') {
    return false
  }

  return typeof body.model === 'string' && body.model.includes('reasoner')
}

const buildCompletionResponse = (
  body: ChatCompletionRequestBody,
  responseText: string,
  reasoningContent: string | undefined,
): ChatCompletionResponse => {
  const model = typeof body.model === 'string' && body.model.trim().length > 0
    ? body.model
    : DEFAULT_MODEL
  const promptTokens = countPromptTokens(body.messages)
  const completionTokens = normalizeContent(responseText).length + normalizeContent(reasoningContent).length

  return {
    id: createId('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: responseText,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  }
}

const buildChunk = (
  id: string,
  created: number,
  model: string,
  delta: ChatCompletionChunk['choices'][number]['delta'],
  finishReason: ChatCompletionChunk['choices'][number]['finish_reason'],
): ChatCompletionChunk => {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  }
}

const encodeSseData = (payload: unknown): Uint8Array => {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
}

const encodeSseDone = (): Uint8Array => {
  return encoder.encode('data: [DONE]\n\n')
}

const streamCompletion = (
  request: Request,
  body: ChatCompletionRequestBody,
  responseText: string,
  reasoningContent: string | undefined,
): Response => {
  const model = typeof body.model === 'string' && body.model.trim().length > 0
    ? body.model
    : DEFAULT_MODEL
  const id = createId('chatcmpl')
  const created = Math.floor(Date.now() / 1000)
  const thinkingEnabled = reasoningContent !== undefined
  const signal = request.signal

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const run = async (): Promise<void> => {
        try {
          controller.enqueue(encodeSseData(buildChunk(id, created, model, { role: 'assistant' }, null)))

          const segments: Array<{ field: 'reasoning_content' | 'content'; text: string }> = []

          if (thinkingEnabled && reasoningContent) {
            segments.push({ field: 'reasoning_content', text: reasoningContent })
          }

          segments.push({ field: 'content', text: responseText })

          let isFirstCharacter = true

          for (const segment of segments) {
            for (const character of segment.text) {
              if (signal.aborted) {
                controller.close()
                return
              }

              if (!isFirstCharacter) {
                await sleep(STREAM_DELAY_MS)
              }

              const delta = segment.field === 'content'
                ? { content: character }
                : { reasoning_content: character }

              controller.enqueue(encodeSseData(buildChunk(id, created, model, delta, null)))
              isFirstCharacter = false
            }
          }

          if (!signal.aborted) {
            controller.enqueue(encodeSseData(buildChunk(id, created, model, {}, 'stop')))
            controller.enqueue(encodeSseDone())
            controller.close()
          }
        } catch (error) {
          if (!signal.aborted) {
            controller.error(error)
          }
        }
      }

      void run()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

const handleModels = (c: Context) => {
  return c.json({
    object: 'list',
    data: MODEL_LIST.map((model) => ({
      id: model,
      object: 'model',
      created: 0,
      owned_by: 'fakellm',
    })),
  })
}

const handleChatCompletions = async (c: Context) => {
  let body: ChatCompletionRequestBody

  try {
    const parsedBody: unknown = await c.req.json()

    if (!isRecord(parsedBody)) {
      return c.json(
        {
          error: {
            message: 'Invalid JSON payload.',
            type: 'invalid_request_error',
            param: null,
            code: null,
          },
        },
        400,
      )
    }

    body = parsedBody as ChatCompletionRequestBody
  } catch {
    return c.json(
      {
        error: {
          message: 'Invalid JSON payload.',
          type: 'invalid_request_error',
          param: null,
          code: null,
        },
      },
      400,
    )
  }

  if (!Array.isArray(body.messages)) {
    return c.json(
      {
        error: {
          message: '`messages` must be an array.',
          type: 'invalid_request_error',
          param: 'messages',
          code: null,
        },
      },
      400,
    )
  }

  const responseText = pickResponseText()
  const reasoningContent = getThinkingEnabled(body) ? THOUGHT_CONTENT : undefined

  if (body.stream === true) {
    return streamCompletion(c.req.raw, body, responseText, reasoningContent)
  }

  return c.json(buildCompletionResponse(body, responseText, reasoningContent))
}

app.get('/', (c) => {
  return c.json({
    name: 'fakellm-worker',
    endpoints: [
      '/models',
      '/v1/models',
      '/chat/completions',
      '/v1/chat/completions',
    ],
  })
})

app.get('/models', handleModels)
app.get('/v1/models', handleModels)
app.post('/chat/completions', handleChatCompletions)
app.post('/v1/chat/completions', handleChatCompletions)

app.notFound((c) => {
  return c.json(
    {
      error: {
        message: 'Not Found',
        type: 'invalid_request_error',
        param: null,
        code: null,
      },
    },
    404,
  )
})

app.onError((error, c) => {
  return c.json(
    {
      error: {
        message: error instanceof Error ? error.message : 'Internal Server Error',
        type: 'internal_server_error',
        param: null,
        code: null,
      },
    },
    500,
  )
})

export default app
