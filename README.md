# Cloudflare R2 Temporary Image Host

一个只提供上传 API 的临时图片托管 Worker：

- R2 存储
- 最大单文件 100 MB
- 仅允许 JPEG / PNG / GIF / WebP / AVIF
- `AUTH_TOKEN` 可选：有值时必须 Bearer Token，无值则匿名上传
- 支持 `1h / 24h / 3d / 7d / 30d`
- 每小时 Cron 自动删除已到期对象
- 图片通过 R2 Public Bucket URL 或自定义域名直接访问
- 无删除 API、无列表 API、无管理 API
- 返回直链和 Markdown 图片语法

## 1. 创建项目

```bash
npm install
```

## 2. 创建 R2 Bucket

```bash
npx wrangler r2 bucket create r2-temp-images
```

然后在 Cloudflare Dashboard -> R2 -> `r2-temp-images` -> Settings 中开启 Public Development URL，复制 Cloudflare 给出的 `https://pub-xxxx.r2.dev` 地址。

把 `wrangler.jsonc` 里的：

```jsonc
"PUBLIC_URL": "https://pub-CHANGE-ME.r2.dev"
```

改成真实地址。

生产环境建议给 R2 Bucket 绑定自己的子域名，例如：

```text
https://img.example.com
```

绑定完成后，只需要把 `PUBLIC_URL` 改成：

```jsonc
"PUBLIC_URL": "https://img.example.com"
```

## 3. 可选：启用上传 Token

不设置 `AUTH_TOKEN` 就是匿名上传。

需要鉴权时：

```bash
npx wrangler secret put AUTH_TOKEN
```

然后输入你的 Token。

## 4. 本地测试

```bash
npm run dev
```

上传：

```bash
curl -X POST \
  'http://localhost:8787/api/upload?expire=24h' \
  -H 'Content-Type: image/webp' \
  --data-binary '@test.webp'
```

启用 Token 后：

```bash
curl -X POST \
  'http://localhost:8787/api/upload?expire=24h' \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: image/webp' \
  --data-binary '@test.webp'
```

也可以用：

```text
X-Expire: 1h
X-Expire: 24h
X-Expire: 3d
X-Expire: 7d
X-Expire: 30d
```

## 5. 部署

```bash
npm run deploy
```

## API

### POST /api/upload

请求体直接放图片二进制，不使用 multipart/form-data，因此 100 MB 上限不会额外吃 multipart 封装空间。

请求头：

```text
Content-Type: image/jpeg | image/png | image/gif | image/webp | image/avif
X-Expire: 1h | 24h | 3d | 7d | 30d
Authorization: Bearer <TOKEN>   # 仅 AUTH_TOKEN 被设置时需要
```

也可以把 `expire` 放 Query：

```text
POST /api/upload?expire=7d
```

返回示例：

```json
{
  "success": true,
  "key": "images/2026-09-09/7f3f....webp",
  "url": "https://pub-xxxx.r2.dev/images/2026-09-09/7f3f....webp",
  "markdown": "![](https://pub-xxxx.r2.dev/images/2026-09-09/7f3f....webp)",
  "expiresAt": "2026-09-10T03:12:34.000Z",
  "expire": "24h"
}
```

## 重要说明：过期机制

当前架构是“R2 直出 + Worker 只负责上传”，所以 Worker 不拦截图片访问请求。

因此过期时间表示“最晚在 Cron 清理后从 R2 删除”，而不是“到点瞬间访问返回 404”。Cron 每小时运行一次，因此实际删除时间可能晚于 `expiresAt`。

如果以后需要严格的“到点立即失效”，就必须让图片访问也经过 Worker 做鉴权/过期判断；这会不再是“只有上传 API”。

## 说明

- R2 Public Development URL (`r2.dev`) 适合测试/个人用途；生产环境建议使用自定义域名。
- 不支持 SVG，避免公开图片域名直接承载脚本型 SVG。
