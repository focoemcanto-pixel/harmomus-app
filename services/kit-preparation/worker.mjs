const issuer = "https://token.actions.githubusercontent.com";
const audience = "harmomus-kit-preparation";
const repo = "focoemcanto-pixel/harmomus-app";
const workflow = repo + "/.github/workflows/harmomus-kit-preparation.yml@refs/heads/main";
const voices = new Set(["soprano", "contralto", "tenor", "todos"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function decode(part) {
  return Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

async function authenticate(request) {
  const token = request.headers.get("Authorization")?.match(/^Bearer ([-\w.]{100,12000})$/)?.[1];
  if (!token) return false;
  try {
    const [header, payload, signature, extra] = token.split(".");
    if (extra !== undefined) return false;
    const parse = part => JSON.parse(new TextDecoder().decode(decode(part)));
    const { alg, kid } = parse(header);
    const claims = parse(payload);
    const now = Math.floor(Date.now() / 1000);
    if (alg !== "RS256" || claims.iss !== issuer || claims.aud !== audience ||
        claims.repository_id !== "1245611616" || claims.repository !== repo ||
        claims.ref !== "refs/heads/main" || claims.workflow_ref !== workflow ||
        !["schedule", "workflow_dispatch", "push"].includes(claims.event_name) ||
        claims.runner_environment !== "github-hosted" ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
        !Number.isSafeInteger(claims.nbf) || claims.nbf > now + 30) return false;
    const response = await fetch(issuer + "/.well-known/jwks", { cf: { cacheTtl: 300 } });
    if (!response.ok) return false;
    const key = (await response.json()).keys.find(candidate => candidate.kid === kid && candidate.kty === "RSA");
    if (!key) return false;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const verificationKey = await crypto.subtle.importKey("jwk", key, algorithm, false, ["verify"]);
    return crypto.subtle.verify(algorithm, verificationKey, decode(signature), new TextEncoder().encode(header + "." + payload));
  } catch {
    return false;
  }
}

async function rpc(env, operation, lease = null, result = null) {
  const response = await fetch(env.SUPABASE_URL + "/rest/v1/rpc/harmomus_prepare_sync_kit", {
    method: "POST",
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ p_secret: env.PREPARATION_SECRET, p_operation: operation, p_lease: lease, p_result: result }),
  });
  if (!response.ok) throw new Error("preparation_database_" + response.status);
  return response.json();
}

function publicCover(object) {
  if (!object) return json({ error: "not_found" }, 404);
  return new Response(object.body, { headers: {
    "Content-Type": "image/png", "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=86400", ETag: object.httpEtag,
  } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, route, first, second, extra] = url.pathname.split("/");
    try {
      if (route === "health" && !first && request.method === "GET") return json({ ok: true });
      if (route === "cover" && uuid.test(first) && !second && request.method === "GET") {
        return publicCover(await env.INBOX.get("covers/" + first + ".png"));
      }
      if (route !== "v1" || !await authenticate(request)) return json({ error: "unauthorized" }, 401);
      if (first === "claim" && !second && request.method === "POST") return json(await rpc(env, "claim"));
      const lease = request.headers.get("X-Preparation-Lease");
      if (!uuid.test(lease ?? "") || extra) return json({ error: "invalid_lease" }, 400);
      if (first === "retry" && !second && request.method === "POST") return json(await rpc(env, "retry", lease));
      const source = await rpc(env, "source", lease);
      const prefix = "incoming/" + source.slug + "/";
      if (first === "source" && request.method === "GET" && (voices.has(second) || second === "manifest")) {
        const object = await env.INBOX.get(prefix + (second === "manifest" ? "manifest.json" : second + ".mp3"));
        if (!object) return json({ error: "source_missing" }, 404);
        return new Response(object.body, { headers: { "Cache-Control": "private, no-store",
          "Content-Type": second === "manifest" ? "application/json" : "audio/mpeg" } });
      }
      if (first === "cover" && !second && request.method === "PUT") {
        const size = Number(request.headers.get("Content-Length"));
        if (size < 24 || size > 250000) return json({ error: "invalid_cover_size" }, 400);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length !== size || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) {
          return json({ error: "invalid_cover" }, 400);
        }
        await env.INBOX.put("covers/" + source.kit_id + ".png", bytes, { onlyIf: { etagDoesNotMatch: "*" } });
        return json({ url: env.PUBLIC_ORIGIN + "/cover/" + source.kit_id });
      }
      if (first === "finish" && !second && request.method === "POST") {
        if (Number(request.headers.get("Content-Length")) > 32000) return json({ error: "result_size" }, 413);
        const raw = await request.text();
        if (raw.length > 32000) return json({ error: "result_size" }, 413);
        const result = JSON.parse(raw);
        if (!result || !Array.isArray(result.ranges) || result.ranges.length > 3 ||
            (result.cover !== env.PUBLIC_ORIGIN + "/cover/" + source.kit_id &&
             !(typeof result.cover === "string" && /^https:\/\/is\d+-ssl\.mzstatic\.com\//.test(result.cover)))) {
          return json({ error: "invalid_result" }, 400);
        }
        return json(await rpc(env, "finish", lease, result));
      }
      return json({ error: "not_found" }, 404);
    } catch (error) {
      console.error("[kit-preparation]", error instanceof Error ? error.message.split(":")[0] : "unknown");
      return json({ error: "preparation_unavailable" }, 503);
    }
  },
};
