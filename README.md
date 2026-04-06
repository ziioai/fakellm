# fakellm-worker

一个跑在 Cloudflare Workers 上的“假 LLM”服务。

它的目标不是训练模型，而是把一个看起来很像真实大模型的 API 跑起来：支持 OpenAI 风格的 `/v1/chat/completions`，支持 DeepSeek 风格的 thinking 模式，支持流式输出，支持 JSON 模式，还会从预置回复里随机挑一句回给你。

## 有趣之处

- 看起来像一个 LLM API，但实际上是可控的、可预测的假服务。
- 流式输出会按节奏逐字或逐块发送，适合联调前端打字机效果。
- 支持 `thinking` 参数，可以模拟“先思考，再回答”的 DeepSeek 风格返回。
- 支持 `response_format`，并用 `json-schema-faker` 生成 JSON 输出，方便测试结构化回复场景。
- `/models` 和 `/v1/models` 会返回预定义模型列表，适合接 SDK 或本地调试。
- 回复内容来自 [data/responses.json](data/responses.json)，每次随机抽一条，省得你手动写假数据。
- 已配置 CORS 白名单，允许以下站点访问：
	- `https://ziioai.github.io`
	- `https://nex-world.github.io`
	- `https://nexworld.wiki`

## 支持的接口

- `GET /`
- `GET /models`
- `GET /v1/models`
- `POST /chat/completions`
- `POST /v1/chat/completions`

## 请求能力

- `model`
- `messages`
- `temperature`
- `stream`
- `thinking`
- `response_format`

其中：

- `response_format: { "type": "text" }` 为默认模式，返回纯文本。
- `response_format: { "type": "json_object" }` 会返回合法 JSON。
- `thinking: { "type": "enabled" }` 会模拟思考链输出。

## 本地运行

```txt
npm install
npm run dev
```

启动后默认访问：

```txt
http://localhost:8789
```

## 示例请求

### 普通文本回复

```bash
curl -sS -X POST http://localhost:8789/v1/chat/completions \
	-H 'Content-Type: application/json' \
	-d '{
		"model": "fakellm-f0-lite",
		"messages": [
			{ "role": "user", "content": "Hello" }
		]
	}'
```

### 启用 thinking

```bash
curl -sS -X POST http://localhost:8789/v1/chat/completions \
	-H 'Content-Type: application/json' \
	-d '{
		"model": "fakellm-f0-lite",
		"messages": [
			{ "role": "user", "content": "Hello" }
		],
		"thinking": { "type": "enabled" }
	}'
```

### JSON 模式

```bash
curl -sS -X POST http://localhost:8789/v1/chat/completions \
	-H 'Content-Type: application/json' \
	-d '{
		"model": "fakellm-f0-lite",
		"messages": [
			{ "role": "user", "content": "Hello" }
		],
		"response_format": { "type": "json_object" }
	}'
```

### 流式输出

```bash
curl -sS -N -X POST http://localhost:8789/v1/chat/completions \
	-H 'Content-Type: application/json' \
	-d '{
		"model": "fakellm-f0-lite",
		"messages": [
			{ "role": "user", "content": "Hello" }
		],
		"stream": true
	}'
```

## 部署

```txt
npm run deploy
```

## 类型定义

如果你更新了 Worker 环境变量或绑定，可以重新生成类型：

```txt
npm run cf-typegen
```

## 设计目标

- 用最小成本模拟出“真实可联调”的 LLM 接口。
- 让前端、SDK、代理层、流式解析逻辑都能在没有真实模型的情况下先跑通。
- 保持响应内容随机但结构稳定，既适合演示，也适合做集成测试。
