# Public access: one permanent address for the audience (experimental)

Branch: `public-access-experiment`. Goal: audience phones reach the show over their own mobile data or any Wi-Fi, through one address (`https://play.01melody.com`) that never changes, so the QR code can be printed once. The laptop only needs an internet connection, of any kind.

## How it works

A small program on the laptop (`cloudflared`) opens an outbound link to Cloudflare. Requests for `play.01melody.com` travel over that link to `server.js` on `localhost`. Nothing at the venue needs opening, and the laptop can be on venue Ethernet, venue Wi-Fi, its own 5G hotspot, or an iPhone tether. Audience phones send only small control messages (pad moves, volume, on/off) and receive button state; no samples go to phones.

## One-time setup

1. **Cloudflare account (free).** Add `01melody.com` to it. Cloudflare reads your existing DNS records; check that every record for the Resonance website (hosted on Netlify) is copied across and set to **DNS only** (grey cloud), so Netlify keeps working as before. Then change the domain's nameservers, at your registrar or at Netlify DNS if that is where it lives, to the two Cloudflare gives you. Check Netlify's own domain documentation first: this changes where the whole domain's DNS lives.
2. **Install the program.** On the Mac: `brew install cloudflared`.
3. **Log in and create the tunnel:**
   ```bash
   cloudflared tunnel login                      # opens the browser; pick 01melody.com
   cloudflared tunnel create resonance           # prints a tunnel id and writes a credentials file
   cloudflared tunnel route dns resonance play.01melody.com
   ```
4. **Settings file.** Copy `tools/tunnel/config.example.yml` to `~/.cloudflared/config.yml` and fill in the credentials path.

## Each show

```bash
# Terminal 1: the server. ENGINE_KEY keeps strangers out of /engine; PUBLIC_URL makes the engine QR code encode the permanent address.
ENGINE_KEY=<a long secret> PUBLIC_URL=https://play.01melody.com npm start

# Terminal 2: the tunnel
npm run tunnel

# Open the engine on this machine (the audio plays here):
http://localhost:8080/engine?key=<the secret>
```

The ☰ menu QR code now shows `https://play.01melody.com/`. Print or project that code.

## Before doors open

From a phone with Wi-Fi turned off (mobile data only), scan the QR code and play with a pad. Then, from any machine:

```bash
npm run check-public -- https://play.01melody.com --key=<the secret>
```

It checks that the page loads, that a phone can join, the round-trip time, and that `/rehearsal` and the engine socket stay closed without the key. It prints READY or NOT READY.

## Server settings added on this branch

| Setting | What it does |
| --- | --- |
| `PUBLIC_URL` | The public address. The engine QR code and the address list use it. The server warns at start if it is set without `ENGINE_KEY`. |
| `ENGINE_KEY` | Already existed. Required for `/engine` controls, the engine socket and `/rehearsal` from outside this machine. |
| `MSG_RATE` | Messages per second one phone may send (default 40). Extra messages are dropped, so one phone cannot flood the show. |

Phones also send pad moves at most every 70 ms (about 14 a second), and the last position always goes through.

## Known limits

- **Venue networks can block the tunnel.** `cloudflared` connects out on port 7844. A guest Wi-Fi that blocks it will stop the tunnel; use your own hotspot or an iPhone tether for the laptop.
- **No signal, no audience.** A room with neither Wi-Fi nor mobile data cannot reach the show this way. Test the room first.
- **Emergency address.** `cloudflared tunnel --url http://localhost:8080` gives a random `trycloudflare.com` address that works for that session only. It does not match the printed QR code, so use it only as a fallback and show its address on screen.
- **Delay.** Every message goes through Cloudflare, which adds tens of milliseconds. Sound is made on the laptop, so phones need no sync; the effect is a slightly later response to a touch. Measure it with `check-public`.
- **Cloudflare sees the traffic**, because it ends HTTPS at its edge.
