# Cloudflare R2 Temporary File Host

一个只提供上传 API 的临时文件托管 Worker：

- R2 存储，支持任意文件类型
- 最大单文件 100 MB
- `AUTH_TOKEN` 可选：有值时必须使用 Bearer Token，无值则允许匿名上传
- 支持 `1h / 24h / 3d / 7d / 30d` 有效期
- 每小时由 Cron 自动删除已到期对象
- 文件通过 R2 Public Bucket URL 或自定义域名直接下载
- 无删除 API、列表 API 或管理 API

## 1. 安装依赖

```bash
npm install
```

## 2. 创建并公开 R2 Bucket

```bash
npx wrangler r2 bucket create r2-temp-files
```

在 Cloudflare Dashboard 的 R2 Bucket 设置中选择一种公开方式：

- 测试或个人用途：开启 Public Development URL，复制 `https://pub-xxxx.r2.dev` 地址。
- 生产用途：为 Bucket 绑定自定义域名，例如 `https://files.example.com`。

然后将 `wrangler.jsonc` 中的占位值替换为该地址：

```jsonc
"PUBLIC_URL": "https://pub-xxxx.r2.dev"
```

R2 binding 只提供对象读写能力，无法推断单独配置的 Public Development URL 或自定义域名。如果 `PUBLIC_URL` 未替换或不是有效的 HTTP/HTTPS 地址，上传接口会返回 `500`，且不会写入 R2。

## 3. 可选：启用上传 Token

不设置 `AUTH_TOKEN` 时允许匿名上传。需要鉴权时运行：

```bash
npx wrangler secret put AUTH_TOKEN
```

## 4. 本地测试

```bash
npm run dev
```

上传任意文件：

```bash
curl -X POST \
  'http://localhost:8787/api/upload?expire=24h' \
  -H 'Content-Type: application/pdf' \
  -H 'X-Filename: report.pdf' \
  --data-binary '@report.pdf'
```

`X-Filename` 可省略。它只用于提取扩展名，不会保存原始文件名；包含非 ASCII 字符时需先进行 URL 编码。例如 `报告.pdf` 可传为 `%E6%8A%A5%E5%91%8A.pdf`。

启用 Token 后增加请求头：

```text
Authorization: Bearer YOUR_TOKEN
```

## 5. 部署

```bash
npm run deploy
```

## API

### POST /api/upload

请求体直接放文件二进制，不使用 `multipart/form-data`。

请求头：

```text
Content-Type: <任意 MIME，可省略>
X-Filename: <URL 编码的文件名，可省略，仅用于提取扩展名>
X-Expire: 1h | 24h | 3d | 7d | 30d
Authorization: Bearer <TOKEN>   # 仅设置 AUTH_TOKEN 后需要
```

也可以通过 Query 指定有效期：

```text
POST /api/upload?expire=7d
```

返回示例：

```json
{
  "success": true,
  "key": "files/7f3f1234567890abcdef1234567890ab.pdf",
  "storedFilename": "7f3f1234567890abcdef1234567890ab.pdf",
  "url": "https://pub-xxxx.r2.dev/files/7f3f1234567890abcdef1234567890ab.pdf",
  "contentType": "application/pdf",
  "expiresAt": "2026-09-10T03:12:34.000Z",
  "expire": "24h"
}
```

文件以 `files/<UUID>[.<扩展名>]` 保存。扩展名优先取自 `X-Filename`；未传文件名时会尝试根据常见 MIME 推断，无法推断则使用不带扩展名的 UUID。下载直接走 R2，并使用生成的对象名。

## 过期机制

Worker 只负责上传，文件访问不经过 Worker。到期时间保存在 R2 自定义元数据中，Cron 每小时扫描 `files/` 并删除已到期对象。

因此 `expiresAt` 表示计划过期时间，实际删除最多可能晚一个 Cron 周期，而不是到点立即返回 `404`。

## 说明

- R2 Public Development URL (`r2.dev`) 适合测试或个人用途；生产环境建议使用自定义域名。
- 所有对象都设置为附件下载，但 Bucket 本身仍是公开的，任何获得直链的人都可以访问文件。
