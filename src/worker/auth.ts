// Cloudflare Access RS256 JWT verification with cached JWKS public keys and fail-closed defaults.
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { Env } from './env';

// Caches only the public keys (request-independent), never request-scoped I/O.
const keys = new Map<string, { until: number; resolve: ReturnType<typeof createLocalJWKSet> }>();

export const isLocal = (host: string) => host === 'localhost' || host === '127.0.0.1';

export async function accessAllowed(request: Request, env: Env): Promise<boolean> {
  if (isLocal(new URL(request.url).hostname) && env.DEV_ALLOW_INSECURE === 'true') return true;
  const domain = env.ACCESS_TEAM_DOMAIN;
  if (!domain || !env.ACCESS_AUD || !/^[a-zA-Z0-9-]+\.cloudflareaccess\.com$/.test(domain)) return false;
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || request.headers.get('Cookie')?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  if (!token || token.length > 16000) return false;
  try {
    let cached = keys.get(domain);
    if (!cached || cached.until < Date.now()) {
      const res = await fetch(`https://${domain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return false;
      cached = { until: Date.now() + 3600_000, resolve: createLocalJWKSet((await res.json()) as any) };
      keys.set(domain, cached);
    }
    await jwtVerify(token, cached.resolve, { issuer: `https://${domain}`, audience: env.ACCESS_AUD, algorithms: ['RS256'], requiredClaims: ['exp', 'iss', 'aud'] });
    return true;
  } catch {
    return false;
  }
}
