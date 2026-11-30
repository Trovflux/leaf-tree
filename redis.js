// Tiny Redis client that talks to Upstash's REST API with plain fetch (no packages needed).
// The Vercel Upstash integration adds the URL and token as environment variables, but the exact names
// have varied, so we accept the common ones.
const pick = (...names) => { for (const n of names) if (process.env[n]) return process.env[n]; return ''; };

export function redisConfig() {
  return {
    url: pick('REDIS_REST_URL', 'KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL').replace(/\/$/, ''),
    token: pick('REDIS_REST_TOKEN', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN'),
  };
}

async function post(path, body) {
  const { url, token } = redisConfig();
  if (!url || !token) throw new Error('Redis is not configured: no REST URL / token environment variables found');
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error('Redis HTTP ' + res.status + (data && data.error ? ': ' + data.error : ''));
  return data;
}

const str = (args) => args.map(a => String(a));

// One command:  await redis('SET', 'key', 'value')
export async function redis(...args) {
  const data = await post('', str(args));
  if (data && data.error) throw new Error('Redis error: ' + data.error);
  return data ? data.result : null;
}

// Many commands in one round trip. Returns an array of results (throws if any command failed).
export async function pipeline(commands) {
  if (!commands.length) return [];
  const data = await post('/pipeline', commands.map(str));
  return data.map(d => { if (d.error) throw new Error('Redis error: ' + d.error); return d.result; });
}
