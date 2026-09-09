interface Env {
  FILES: R2Bucket;
  AUTH_TOKEN?: string;
  PUBLIC_URL: string;
}

const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MAX_LIST_PER_CRON = 1000;
const MAX_FILENAME_HEADER_LENGTH = 1024;

const EXPIRATIONS: Record<string, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "3d": 3 * 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

// This map only improves generated filenames. It is not an upload allowlist.
const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "application/json": "json",
  "application/xml": "xml",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
  "application/x-7z-compressed": "7z",
  "application/vnd.rar": "rar",
  "application/x-rar-compressed": "rar",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/javascript": "js",
  "text/javascript": "js",
  "text/plain": "txt",
  "text/html": "html",
  "text/css": "css",
  "text/csv": "csv",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "video/mp4": "mp4",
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

function publicBaseUrl(value: string): string | null {
  if (!value || /change-me/i.test(value)) return null;

  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
      return null;
    }
    if (url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function mediaType(contentType: string): string {
  return contentType.split(";", 1)[0].trim().toLowerCase();
}

function extensionFromFilenameHeader(value: string): string | null {
  if (value.length > MAX_FILENAME_HEADER_LENGTH) {
    throw new Error("X-Filename is too long");
  }

  let filename: string;
  try {
    filename = decodeURIComponent(value);
  } catch {
    throw new Error("X-Filename must be URL encoded correctly");
  }

  const match = filename.match(/\.([a-z0-9]{1,16})$/i);
  return match ? match[1].toLowerCase() : null;
}

function fileExtension(request: Request, contentType: string): string | null {
  const filename = request.headers.get("x-filename");
  if (filename !== null) return extensionFromFilenameHeader(filename);
  return MIME_TO_EXT[mediaType(contentType)] ?? null;
}

async function upload(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const baseUrl = publicBaseUrl(env.PUBLIC_URL);
  if (!baseUrl) {
    return json({
      error: "Server configuration error",
      detail: "PUBLIC_URL must be set to the public R2 URL or custom domain",
    }, 500);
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

  const contentType = request.headers.get("content-type")?.trim() || "application/octet-stream";
  let extension: string | null;
  try {
    extension = fileExtension(request, contentType);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Invalid X-Filename" }, 400);
  }

  const now = Date.now();
  const expiresAt = new Date(now + ttl);
  const id = randomId();
  const storedFilename = extension ? `${id}.${extension}` : id;
  const key = `files/${storedFilename}`;

  // Stream directly into R2 instead of buffering the whole file.
  await env.FILES.put(key, body, {
    httpMetadata: {
      contentType,
      cacheControl: `public, max-age=${Math.min(Math.floor(ttl / 1000), 3600)}`,
      contentDisposition: "attachment",
    },
    customMetadata: {
      expiresAt: expiresAt.toISOString(),
      uploadedAt: new Date(now).toISOString(),
      contentType,
    },
  });

  const url = `${baseUrl}/${key}`;

  return json({
    success: true,
    key,
    storedFilename,
    url,
    contentType,
    expiresAt: expiresAt.toISOString(),
    expire: expireKey,
  }, 201);
}

async function cleanupFiles(env: Env, now: number): Promise<number> {
  let cursor: string | undefined;
  let deleted = 0;

  do {
    const page = await env.FILES.list({
      prefix: "files/",
      limit: MAX_LIST_PER_CRON,
      cursor,
      include: ["customMetadata"],
    });
    const expiredKeys = page.objects
      .filter((object) => {
        const expiresAt = Date.parse(object.customMetadata?.expiresAt ?? "");
        return Number.isFinite(expiresAt) && expiresAt <= now;
      })
      .map((object) => object.key);

    if (expiredKeys.length > 0) {
      await env.FILES.delete(expiredKeys);
      deleted += expiredKeys.length;
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  return deleted;
}

async function cleanup(env: Env): Promise<void> {
  const filesDeleted = await cleanupFiles(env, Date.now());
  console.log(JSON.stringify({
    message: "cleanup complete",
    filesDeleted,
  }));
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

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(cleanup(env));
  },
} satisfies ExportedHandler<Env>;
