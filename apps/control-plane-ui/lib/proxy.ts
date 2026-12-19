/** Server-side pass-through so the browser never talks to internal services (or sees the admin token). */
export const makeProxy = (baseEnv: string, fallback: string, prefix: string, allow: RegExp) => {
  type Ctx = { params: Promise<{ path: string[] }> };
  const handler = async (req: Request, ctx: Ctx): Promise<Response> => {
    const { path } = await ctx.params;
    const rel = path.join('/');
    if (!allow.test(rel)) return Response.json({ code: 'not-found', detail: 'unknown path' }, { status: 404 });
    const search = new URL(req.url).search;
    const token = process.env.ADMIN_TOKEN;
    const init: RequestInit = {
      method: req.method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = await req.text();
    try {
      const r = await fetch(`${process.env[baseEnv] ?? fallback}${prefix}${rel}${search}`, init);
      return new Response(await r.text(), { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' } });
    } catch {
      return Response.json({ code: 'upstream-unavailable', detail: `${baseEnv} unreachable` }, { status: 502 });
    }
  };
  return { GET: handler, POST: handler, PUT: handler, DELETE: handler };
};
