interface Env {
  CLOUDFLARE_API_TOKEN: string;
  CLOUDFLARE_ZONE_ID: string;
  ROOT_DOMAIN: string;
  EXCLUDED_HOSTS?: string;
}

interface CloudflareDnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
  comment?: string | null;
  tags?: string[];
  created_on?: string;
  meta?: {
    origin_worker_id?: string;
    [key: string]: unknown;
  };
}

interface CloudflareListResponse<T> {
  success: boolean;
  result: T[];
  result_info?: {
    page: number;
    total_pages: number;
  };
  errors?: Array<{ code: number; message: string }>;
}

interface ProjectEntry {
  host: string;
  url: string;
  title: string;
  description: string | null;
  createdOn: string | null;
}

const CACHE_TTL_SECONDS = 300;
const STALE_WHILE_REVALIDATE_SECONDS = 3600;
const PROBE_TIMEOUT_MS = 4000;
const MAX_HTML_BYTES = 65536;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
    "&middot;": "·",
    "&mdash;": "—",
    "&ndash;": "–",
    "&bull;": "•",
  };
  return input
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&[a-zA-Z]+;/g, (entity) => named[entity.toLowerCase()] ?? entity)
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaContent(html: string, attr: "name" | "property", value: string): string | null {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const target = value.toLowerCase();
  for (const tag of metaTags) {
    const keyMatch = tag.match(new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    const keyVal = (keyMatch?.[1] ?? keyMatch?.[2] ?? keyMatch?.[3] ?? "").trim().toLowerCase();
    if (keyVal !== target) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const content = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3];
    if (content) return decodeHtmlEntities(content);
  }
  return null;
}

function extractTitle(html: string, fallbackHost: string, rootDomain: string): string {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    const cleaned = decodeHtmlEntities(titleMatch[1]);
    if (cleaned.length > 0) return cleaned;
  }

  const ogTitle = extractMetaContent(html, "property", "og:title");
  if (ogTitle) return ogTitle;

  const appleTitle = extractMetaContent(html, "name", "apple-mobile-web-app-title");
  if (appleTitle) return appleTitle;

  const sub = fallbackHost.replace(new RegExp(`\\.${rootDomain.replace(/\./g, "\\.")}$`, "i"), "");
  return sub
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function isCloudflareHostedRecord(record: CloudflareDnsRecord): boolean {
  if (record.meta?.origin_worker_id) {
    return true;
  }
  const type = record.type.toUpperCase();
  const content = record.content.toLowerCase().replace(/\.$/, "");
  if (
    type === "CNAME" &&
    (content.endsWith(".pages.dev") ||
      content.endsWith(".workers.dev") ||
      content.endsWith(".cfargotunnel.com"))
  ) {
    return true;
  }
  if (type === "AAAA" && content === "100::" && record.proxied) {
    return true;
  }
  return false;
}

function isOptedOutRecord(record: CloudflareDnsRecord): boolean {
  const comment = (record.comment ?? "").toLowerCase();
  if (/\b(unlisted|private|hidden)\b/.test(comment)) {
    return true;
  }
  const tags = (record.tags ?? []).map((t) => t.toLowerCase());
  return tags.some((t) => t === "unlisted" || t === "private" || t === "hidden");
}

async function listDnsRecords(env: Env): Promise<CloudflareDnsRecord[]> {
  const records: CloudflareDnsRecord[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    const url = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(
      env.CLOUDFLARE_ZONE_ID
    )}/dns_records?per_page=100&page=${page}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new Error(`Cloudflare DNS API error: ${res.status}`);
    }
    const data = (await res.json()) as CloudflareListResponse<CloudflareDnsRecord>;
    if (!data.success) {
      throw new Error(
        `Cloudflare DNS API failed: ${data.errors?.map((e) => e.message).join(", ") || "unknown"}`
      );
    }
    records.push(...data.result);
    totalPages = data.result_info?.total_pages ?? 1;
    page += 1;
  } while (page <= totalPages && page <= 10);

  return records;
}

async function readHeadHtml(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < MAX_HTML_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

async function probeProject(
  host: string,
  createdOn: string | null,
  rootDomain: string,
  excludedHosts: Set<string>
): Promise<ProjectEntry | null> {
  const url = `https://${host}/`;
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": "trailin-projects-discovery/1.0",
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      return null;
    }

    const finalHost = new URL(res.url).hostname.toLowerCase();
    if (
      excludedHosts.has(finalHost) ||
      (finalHost !== rootDomain && !finalHost.endsWith(`.${rootDomain}`))
    ) {
      res.body?.cancel().catch(() => {});
      return null;
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/html")) {
      res.body?.cancel().catch(() => {});
      return null;
    }

    const html = await readHeadHtml(res);
    const robots = (extractMetaContent(html, "name", "robots") ?? "").toLowerCase();
    if (robots.includes("noindex")) {
      return null;
    }

    const title = extractTitle(html, host, rootDomain);
    const description =
      extractMetaContent(html, "name", "description") ??
      extractMetaContent(html, "property", "og:description");

    return {
      host,
      url: `https://${host}`,
      title,
      description,
      createdOn,
    };
  } catch {
    return null;
  }
}

async function discoverProjects(env: Env): Promise<ProjectEntry[]> {
  const rootDomain = env.ROOT_DOMAIN.toLowerCase().trim();
  const excludedHosts = new Set(
    (env.EXCLUDED_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );
  excludedHosts.add(rootDomain);

  const records = await listDnsRecords(env);
  const candidates = new Map<string, string | null>();

  for (const record of records) {
    const host = record.name.toLowerCase().replace(/\.$/, "");
    if (!host.endsWith(`.${rootDomain}`)) continue;
    if (excludedHosts.has(host)) continue;
    if (isOptedOutRecord(record)) continue;
    if (!isCloudflareHostedRecord(record)) continue;

    if (!candidates.has(host)) {
      candidates.set(host, record.created_on ?? null);
    }
  }

  const probed = await Promise.all(
    Array.from(candidates.entries()).map(([host, createdOn]) =>
      probeProject(host, createdOn, rootDomain, excludedHosts)
    )
  );

  return probed
    .filter((entry): entry is ProjectEntry => entry !== null)
    .sort((a, b) => a.title.localeCompare(b.title, "en", { sensitivity: "base" }));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/projects.json") {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const cache = caches.default;
    const cacheKey = new Request(`https://${url.host}/projects.json`, { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached) {
      return cached;
    }

    if (!env.CLOUDFLARE_API_TOKEN) {
      return new Response(JSON.stringify({ error: "Missing CLOUDFLARE_API_TOKEN" }), {
        status: 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    try {
      const projects = await discoverProjects(env);
      const body = JSON.stringify(
        {
          domain: env.ROOT_DOMAIN,
          generatedAt: new Date().toISOString(),
          projects,
        },
        null,
        2
      );

      const response = new Response(body, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}, stale-while-revalidate=${STALE_WHILE_REVALIDATE_SECONDS}`,
        },
      });

      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Discovery failed";
      return new Response(JSON.stringify({ error: message }), {
        status: 502,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
  },
};
