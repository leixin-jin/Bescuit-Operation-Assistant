import { createRemoteJWKSet, jwtVerify } from 'jose'

import { type AppBindings } from '@/lib/server/bindings'

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

// Who may sign in is decided by the Cloudflare Access policy. The Worker only
// checks that a request really passed through that Access application.
export async function requireCloudflareAccess(
  request: Request,
  env: Partial<AppBindings>,
) {
  const teamDomain = env.ACCESS_TEAM_DOMAIN
  const audience = env.ACCESS_AUD

  if (env.MODE !== 'production') {
    return null
  }

  if (!teamDomain || !audience) {
    return new Response('Application auth is not configured', { status: 500 })
  }

  const token = request.headers.get('Cf-Access-Jwt-Assertion')

  if (!token) {
    return new Response('Cloudflare Access login required', { status: 403 })
  }

  let keySet = keySets.get(teamDomain)

  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`))
    keySets.set(teamDomain, keySet)
  }

  try {
    await jwtVerify(token, keySet, {
      issuer: teamDomain,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    })
  } catch (error) {
    console.warn('Rejected Cloudflare Access token.', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return new Response('Cloudflare Access login required', { status: 403 })
  }

  return null
}
