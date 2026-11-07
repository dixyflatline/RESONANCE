// Cloudflare Worker: when the show is not running, send visitors of play.01melody.com to the main website instead of an error page.
// Setup: docs/CLOUDFLARE-SETUP.md, "Part 6. Send visitors to 01melody.com when the show is offline".
//
// How it works: the Worker passes every request through to your tunnel as normal. If the tunnel or the server is down
// (Cloudflare would show 502, 503, 504 or 520-530), a person opening the page in a browser is redirected (302, temporary) to FALLBACK.
// Live shows are untouched: WebSocket connections are passed straight through and never redirected.
const FALLBACK = 'https://01melody.com';

export default {
  async fetch(request) {
    const isSocket = (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
    const isPage = request.method === 'GET' || request.method === 'HEAD';
    let res;
    try { res = await fetch(request); }
    catch { return isSocket || !isPage ? new Response('The show is offline.', { status: 503 }) : Response.redirect(FALLBACK, 302); }
    const down = res.status === 502 || res.status === 503 || res.status === 504 || (res.status >= 520 && res.status <= 530);
    if (down && !isSocket && isPage) return Response.redirect(FALLBACK, 302);
    return res;
  },
};
