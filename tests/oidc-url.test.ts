import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getAuth } from '@/auth';
import { refreshAuth } from '@/auth/instance';
import { db } from '@/db/client';
import { user } from '@/db/schema/auth';
import { oidcProviders } from '@/db/schema/oidc_providers';
import { app } from '@/index';
import { CLIENT_IP_HEADER } from '@/lib/client-ip';
import { fetchOidcDiscovery, parseOidcUrl } from '@/lib/oidc-url';

describe('parseOidcUrl', () => {
  test('accepts http and https URLs including private and loopback hosts', () => {
    for (const value of [
      'https://id.daws.dev/.well-known/openid-configuration',
      'https://10.0.0.5/.well-known/openid-configuration',
      'https://192.168.1.20:8443/.well-known/openid-configuration',
      'http://127.0.0.1:8080/.well-known/openid-configuration',
      'http://localhost:3000/.well-known/openid-configuration',
      '  https://auth.example.com/.well-known/openid-configuration  ',
    ]) {
      expect(parseOidcUrl(value, 'discovery_url').href).toBe(new URL(value.trim()).href);
    }
  });

  test('rejects invalid URLs, non-http schemes, and embedded credentials', () => {
    expect(() => parseOidcUrl('not a url', 'discovery_url')).toThrow('discovery_url_invalid_url');
    expect(() => parseOidcUrl('ftp://auth.example.com/doc', 'discovery_url')).toThrow('discovery_url_http_or_https_required');
    expect(() => parseOidcUrl('javascript:alert(1)', 'discovery_url')).toThrow('discovery_url_http_or_https_required');
    expect(() => parseOidcUrl('https://user:pass@auth.example.com/', 'discovery_url')).toThrow('discovery_url_credentials_forbidden');
  });
});

describe('fetchOidcDiscovery', () => {
  test('fetches the discovery URL directly without rewriting the host', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({
      issuer: 'https://id.daws.dev',
      authorization_endpoint: 'https://id.daws.dev/authorize',
      token_endpoint: 'https://id.daws.dev/token',
      userinfo_endpoint: 'https://id.daws.dev/userinfo',
      jwks_uri: 'https://id.daws.dev/.well-known/jwks.json',
    })) as unknown as typeof fetch);
    try {
      const doc = await fetchOidcDiscovery('https://id.daws.dev/.well-known/openid-configuration');
      expect(doc.authorization_endpoint).toBe('https://id.daws.dev/authorize');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [input, init] = fetchSpy.mock.calls[0]! as [URL, RequestInit];
      expect(String(input)).toBe('https://id.daws.dev/.well-known/openid-configuration');
      expect(new Headers(init.headers).get('accept')).toBe('application/json');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('accepts private and http endpoints in the discovery document', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({
      authorization_endpoint: 'http://192.168.1.10/authorize',
      token_endpoint: 'http://10.0.0.5:8080/token',
      userinfo_endpoint: 'http://127.0.0.1:8080/userinfo',
      jwks_uri: 'http://127.0.0.1:8080/jwks',
    })) as unknown as typeof fetch);
    try {
      const doc = await fetchOidcDiscovery('http://192.168.1.10/.well-known/openid-configuration');
      expect(doc.token_endpoint).toBe('http://10.0.0.5:8080/token');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('rejects missing required endpoints and non-http endpoint URLs', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch')
      .mockImplementationOnce((async () => Response.json({
        authorization_endpoint: 'https://id.daws.dev/authorize',
      })) as unknown as typeof fetch)
      .mockImplementationOnce((async () => Response.json({
        authorization_endpoint: 'https://id.daws.dev/authorize',
        token_endpoint: 'file:///etc/passwd',
      })) as unknown as typeof fetch);
    try {
      await expect(fetchOidcDiscovery('https://id.daws.dev/.well-known/openid-configuration'))
        .rejects.toThrow('discovery_doc_missing_endpoints');
      await expect(fetchOidcDiscovery('https://id.daws.dev/.well-known/openid-configuration'))
        .rejects.toThrow('token_endpoint_http_or_https_required');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('admin OIDC routes with private and loopback issuers', () => {
  async function createAdminSession(peerIp: string): Promise<{ userId: string; email: string; cookie: string }> {
    const email = `oidc-admin-${randomUUID()}@example.test`;
    const password = 'test-password-123';
    const created = await getAuth().api.signUpEmail({
      body: { email, password, name: 'OIDC Admin' },
      headers: new Headers(),
    });
    await db.update(user).set({ role: 'admin', emailVerified: true }).where(eq(user.id, created.user.id));
    const signIn = await app.fetch(new Request('http://localhost/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    }), { incoming: { socket: { remoteAddress: peerIp } } });
    expect(signIn.status).toBe(200);
    const cookie = /better-auth\.session_token=[^;]+/.exec(signIn.headers.get('set-cookie') ?? '')?.[0];
    if (!cookie) throw new Error('admin sign-in did not return a session cookie');
    return { userId: created.user.id, email, cookie };
  }

  test('saves, updates, tests, and signs in against a loopback OIDC issuer', async () => {
    const { email, cookie } = await createAdminSession('203.0.113.91');
    const providerId = `local-${randomUUID().slice(0, 8)}`;
    const subject = `sub-${randomUUID()}`;

    const idp: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request): Promise<Response> {
        const base = `http://127.0.0.1:${idp.port}`;
        const url = new URL(request.url);
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            userinfo_endpoint: `${base}/userinfo`,
            jwks_uri: `${base}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
          });
        }
        if (url.pathname === '/token') {
          return Response.json({
            access_token: 'loopback-access-token',
            token_type: 'Bearer',
            expires_in: 300,
          });
        }
        if (url.pathname === '/userinfo') {
          if (request.headers.get('authorization') !== 'Bearer loopback-access-token') {
            return new Response('unauthorized', { status: 401 });
          }
          return Response.json({
            sub: subject,
            email,
            email_verified: true,
            name: 'LAN OIDC User',
          });
        }
        if (url.pathname === '/jwks') return Response.json({ keys: [] });
        return new Response('not found', { status: 404 });
      },
    });

    const discoveryUrl = `http://127.0.0.1:${idp.port}/.well-known/openid-configuration`;

    try {
      const tested = await app.fetch(new Request('http://localhost/api/admin/oidc/providers/test', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ discoveryUrl, clientId: 'cura-test' }),
      }));
      expect(tested.status).toBe(200);
      expect(await tested.json()).toMatchObject({
        ok: true,
        discovery: {
          authorizationEndpoint: `http://127.0.0.1:${idp.port}/authorize`,
          tokenEndpoint: `http://127.0.0.1:${idp.port}/token`,
        },
      });

      const added = await app.fetch(new Request('http://localhost/api/admin/oidc/providers', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          providerId,
          discoveryUrl,
          clientId: 'cura-test',
          clientSecret: 'cura-secret',
        }),
      }));
      expect(added.status).toBe(201);

      const [saved] = await db
        .select({ id: oidcProviders.id })
        .from(oidcProviders)
        .where(eq(oidcProviders.providerId, providerId))
        .limit(1);
      expect(saved).toBeDefined();

      const updated = await app.fetch(new Request(`http://localhost/api/admin/oidc/providers/${saved!.id}`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ scopes: ['openid', 'email', 'profile'] }),
      }));
      expect(updated.status).toBe(200);

      const start = await getAuth().handler(new Request('http://localhost/api/auth/sign-in/social', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
          host: 'localhost',
          [CLIENT_IP_HEADER]: '203.0.113.92',
        },
        body: JSON.stringify({ provider: providerId, callbackURL: '/', disableRedirect: true }),
      }));
      expect(start.status).toBe(200);
      const { url: authUrl } = await start.json() as { url: string };
      expect(authUrl).toStartWith(`http://127.0.0.1:${idp.port}/authorize`);
      const state = new URL(authUrl).searchParams.get('state');
      expect(state).toBeTruthy();

      const stateCookies = start.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ');
      const callback = await getAuth().handler(new Request(
        `http://localhost/api/auth/oauth2/callback/${providerId}?code=loopback-code&state=${encodeURIComponent(state!)}`,
        { headers: { cookie: stateCookies, host: 'localhost', [CLIENT_IP_HEADER]: '203.0.113.92' } },
      ));
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toBe('/');
      const oidcCookie = /better-auth\.session_token=[^;]+/.exec(callback.headers.get('set-cookie') ?? '')?.[0];
      expect(oidcCookie).toBeTruthy();

      const me = await app.fetch(new Request('http://localhost/api/auth-app/me', {
        headers: { cookie: oidcCookie! },
      }));
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({
        user: { email, name: 'LAN OIDC User' },
      });

      // Disabling a provider still works even after the IdP goes offline.
      await idp.stop(true);
      const disabled = await app.fetch(new Request(`http://localhost/api/admin/oidc/providers/${saved!.id}`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ isActive: false }),
      }));
      expect(disabled.status).toBe(200);
    } finally {
      await idp.stop(true);
      await db.delete(oidcProviders).where(eq(oidcProviders.providerId, providerId));
      await refreshAuth();
    }
  });
});
