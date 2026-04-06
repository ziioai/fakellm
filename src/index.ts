import { Hono } from 'hono'
import type { Context } from 'hono'
import { cors } from 'hono/cors'
import { generate as generateJsonSchema } from 'json-schema-faker'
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
  response_format?: unknown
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
    logprobs?: null
    finish_reason: 'stop' | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    [key: string]: unknown
  }
}

const app = new Hono()

const DEFAULT_MODEL = 'fakellm-f0-lite'
const THOUGHT_CONTENT = '我得好好想一想...啊！有了！就这么回复——'
const STREAM_DELAY_MS = 5
const MODEL_LIST = ['fakellm-f0-lite', 'fakellm-f0-pro']
const CORS_ALLOWLIST = new Set([
  'https://ziioai.github.io',
  'https://nex-world.github.io',
  'https://nexworld.wiki',
])

const RESPONSE_POOL = Array.isArray(responses)
  ? responses.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  : []

const encoder = new TextEncoder()

app.use(
  '*',
  cors({
    origin: (origin) => {
      if (origin == null) {
        return ''
      }

      return CORS_ALLOWLIST.has(origin) ? origin : ''
    },
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Accept', 'Origin', 'X-Requested-With'],
    maxAge: 86400,
  }),
)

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

const getResponseFormatType = (
  responseFormat: unknown,
): 'text' | 'json_object' | null => {
  if (responseFormat == null) {
    return 'text'
  }

  if (!isRecord(responseFormat)) {
    return null
  }

  const responseFormatType = responseFormat.type

  if (responseFormatType == null || responseFormatType === 'text') {
    return 'text'
  }

  if (responseFormatType === 'json_object') {
    return 'json_object'
  }

  return null
}

const buildResponseContent = async (
  responseText: string,
  responseFormatType: 'text' | 'json_object',
): Promise<string> => {
  if (responseFormatType === 'json_object') {
    try {
      const generatedJson = await generateJsonSchema({
        type: 'object',
        additionalProperties: false,
        required: ['response'],
        properties: {
          response: {
            type: 'string',
            enum: [responseText],
          },
        },
      })

      if (typeof generatedJson === 'string') {
        return generatedJson
      }

      return JSON.stringify(generatedJson)
    } catch {
      return JSON.stringify({
        response: responseText,
      })
    }
  }

  return responseText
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
  usage?: ChatCompletionChunk['usage'],
): ChatCompletionChunk => {
  const chunk: ChatCompletionChunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta,
        logprobs: null,
        finish_reason: finishReason,
      },
    ],
  }

  if (usage) {
    // @ts-ignore allow attaching usage
    chunk.usage = usage
  }

  return chunk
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
  responseContent: string,
  reasoningContent: string | undefined,
  responseFormatType: 'text' | 'json_object',
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number },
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
          // 首包：role + 空 content，符合示例
          controller.enqueue(encodeSseData(buildChunk(id, created, model, { role: 'assistant', content: '' }, null)))

          const segments: Array<{ field: 'reasoning_content' | 'content'; text: string }> = []

          if (thinkingEnabled && reasoningContent) {
            segments.push({ field: 'reasoning_content', text: reasoningContent })
          }

          segments.push({ field: 'content', text: responseContent })

          let isFirstPiece = true

          for (const segment of segments) {
            if (signal.aborted) break

            if (responseFormatType === 'json_object') {
              // JSON 模式：按字符流出（示例中逐字符）
              for (const ch of Array.from(segment.text)) {
                if (signal.aborted) break
                if (!isFirstPiece) await sleep(STREAM_DELAY_MS)

                const delta = segment.field === 'content'
                  ? { content: ch }
                  : { reasoning_content: ch }

                controller.enqueue(encodeSseData(buildChunk(id, created, model, delta, null)))
                isFirstPiece = false
              }
            } else {
              // 文本模式：按单词/块分片，保留前导空格（如示例中的 " How"）
              // 如果文本包含空白字符，按单词/块分片（保留前导空格）。
              // 否则（如中文）按字符分片以获得更平滑的流式体验。
              let tokens: string[]
              if (/\s/.test(segment.text)) {
                tokens = Array.from(segment.text.match(/(?:\s+)?\S+/g) || [segment.text])
              } else {
                tokens = Array.from(segment.text)
              }

              for (const token of tokens) {
                if (signal.aborted) break
                if (!isFirstPiece) await sleep(STREAM_DELAY_MS)

                const delta = segment.field === 'content'
                  ? { content: token }
                  : { reasoning_content: token }

                controller.enqueue(encodeSseData(buildChunk(id, created, model, delta, null)))
                isFirstPiece = false
              }
            }
          }

          if (!signal.aborted) {
            // 结束包：空 delta + finish_reason stop，并附带 usage
            controller.enqueue(encodeSseData(buildChunk(id, created, model, {}, 'stop', usage)))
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

  const responseFormatType = getResponseFormatType(body.response_format)

  if (responseFormatType === null) {
    return c.json(
      {
        error: {
          message: 'Unsupported response_format. Use {"type":"text"} or {"type":"json_object"}.',
          type: 'invalid_request_error',
          param: 'response_format',
          code: null,
        },
      },
      400,
    )
  }

  const responseText = pickResponseText()
  const responseContent = await buildResponseContent(responseText, responseFormatType)
  const reasoningContent = getThinkingEnabled(body) ? THOUGHT_CONTENT : undefined

  if (body.stream === true) {
    const promptTokens = countPromptTokens(body.messages)
    const completionTokens = normalizeContent(responseContent).length + normalizeContent(reasoningContent).length
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    }

    return streamCompletion(c.req.raw, body, responseContent, reasoningContent, responseFormatType, usage)
  }

  return c.json(buildCompletionResponse(body, responseContent, reasoningContent))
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
