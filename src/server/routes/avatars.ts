import { Hono } from 'hono';
import { rateLimit, type AppEnv } from '../http/context.js';
import { pictureFor } from '../services/avatars.js';
import { getPrefs } from '../services/users.js';
import { sha256 } from '../lib/crypto.js';

/** Pictures for the people in your mail; see services/avatars.ts. */
export const avatarRoutes = new Hono<AppEnv>();

/** The picture for an address as a response (or 404), for the web route and the apps' /jmap/avatar. */
export async function avatarResponse(userId: number, address: string, ifNoneMatch: string | undefined, vary: string): Promise<Response> {
  const found = await pictureFor(address, {
    lookups: getPrefs(userId).senderPictures,
    // New lookups make the server call out: plenty for real mail, not for trawling addresses.
    allowLookup: () => {
      try {
        rateLimit(`avatars:${userId}`, 600, 3_600_000);
        return true;
      } catch {
        return false;
      }
    },
  });
  const headers: Record<string, string> = { Vary: vary, 'X-Content-Type-Options': 'nosniff' };
  if (!found) return new Response(null, { status: 404, headers: { ...headers, 'Cache-Control': 'private, max-age=60' } });
  // People here can change theirs; a looked-up picture was already checked within the week.
  headers['Cache-Control'] = `private, max-age=${found.local ? 300 : 86_400}, must-revalidate`;
  const etag = `"${sha256(found.picture.data)}"`;
  headers.ETag = etag;
  // A brand logo is an SVG from the sender's server: opened on its own it must not run anything.
  headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });
  headers['Content-Type'] = found.picture.type;
  return new Response(new Uint8Array(found.picture.data), { headers });
}

avatarRoutes.get('/:address', (c) => avatarResponse(c.get('user').id, c.req.param('address'), c.req.header('if-none-match'), 'Cookie, X-Wren-Account'));
