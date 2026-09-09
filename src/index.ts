interface Env {
  IMAGES: R2Bucket;
  AUTH_TOKEN?: string;
  PUBLIC_URL: string;
}

const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MAX_LIST_PER_CRON = 1000;

const EXPIRATIONS: Record<string, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "3d": 3 * 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function authorized(request: Request, env: Env): boolean {
  if (!env.AUTH_TOKEN) return true;

  const auth = request.headers.get("authorization") ?? "";
  return auth === `Bearer ${env.AUTH_TOKEN}`;
}

function randomId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

async function upload(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const size = Number(contentLength);
    if (!Number.isFinite(size) || size <= 0) {
      return json({ error: "Invalid Content-Length" }, 400);
    }
    if (size > MAX_FILE_SIZE) {
      return json({ error: "File too large. Maximum size is 100 MB." }, 413);
    }
  }

  const mime = (request.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) {
    return json({
      error: "Unsupported image type",
      supported: Object.keys(MIME_TO_EXT),
    }, 415);
  }

  const expireKey = request.headers.get("x-expire") ?? new URL(request.url).searchParams.get("expire") ?? "24h";
  const ttl = EXPIRATIONS[expireKey];
  if (!ttl) {
    return json({
      error: "Invalid expiration",
      supported: Object.keys(EXPIRATIONS),
    }, 400);
  }

  const body = request.body;
  if (!body) {
    return json({ error: "Request body is empty" }, 400);
  }

  // We intentionally stream directly into R2 instead of buffering the whole file.
  const length = contentLength ? Number(contentLength) : undefined;
  if (length !== undefined && length > MAX_FILE_SIZE) {
    return json({ error: "File too large. Maximum size is 100 MB." }, 413);
  }

  const now = Date.now();
  const expiresAtMs = now + ttl;
  const expiresAt = new Date(expiresAtMs);
  const key = `images/${Math.floor(expiresAtMs / 1000)}-${randomId()}.${ext}`;

  await env.IMAGES.put(key, body, {
    httpMetadata: {
      contentType: mime,
      cacheControl: `public, max-age=${Math.min(Math.floor(ttl / 1000), 3600)}`,
      contentDisposition: "inline",
    },
    customMetadata: {
      expiresAt: expiresAt.toISOString(),
      uploadedAt: new Date(now).toISOString(),
      contentType: mime,
    },
  });

  const url = `${normalizeBaseUrl(env.PUBLIC_URL)}/${key}`;

  return json({
    success: true,
    key,
    url,
    markdown: `![](${url})`,
    expiresAt: expiresAt.toISOString(),
    expire: expireKey,
  }, 201);
}

async function cleanup(env: Env): Promise<void> {
  const now = Date.now();
  let cursor: string | undefined;
  let deleted = 0;

  do {
    const page = await env.IMAGES.list({
      prefix: "images/",
      limit: MAX_LIST_PER_CRON,
      cursor,
    });

    const expiredKeys: string[] = [];
    const nowSeconds = Math.floor(now / 1000);

    for (const object of page.objects) {
      const filename = object.key.slice(object.key.lastIndexOf('/') + 1);
      const dash = filename.indexOf('-');
      if (dash <= 0) continue;

      const expiresAtSeconds = Number(filename.slice(0, dash));
      if (Number.isFinite(expiresAtSeconds) && expiresAtSeconds <= nowSeconds) {
        expiredKeys.push(object.key);
      }
    }

    if (expiredKeys.length > 0) {
      await env.IMAGES.delete(expiredKeys);
      deleted += expiredKeys.length;
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  console.log(`cleanup complete: deleted=${deleted}`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/api/upload") {
      return upload(request, env);
    }

    return json({
      error: "Not Found",
      endpoint: "POST /api/upload",
    }, 404);
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(cleanup(env));
  },
} satisfies ExportedHandler<Env>;
