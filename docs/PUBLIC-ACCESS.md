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

One command does everything:

```bash
npm run show
```

It makes a fresh key, starts the server in public mode, starts the tunnel, waits until both are up, and opens the engine page in your browser with the key. It prints the key once (keep it private). Then press **Start** on the engine page to open the room. Ctrl-C stops everything.

Options: `npm run show -- --no-tunnel` (server only, for practice without the internet), `--no-open` (do not open the browser), `--browser=chrome` (the engine opens in **Firefox** by default; also `safari`, `brave`, `edge`, or `default` for the system's browser; or set `RESONANCE_BROWSER`; if the browser is not installed it falls back to the default one), `--verbose` (show every server log line), `--key=<key>` (reuse a key). Settings: `PUBLIC_URL` (default `https://play.01melody.com`), `PORT` (default 8080), `TUNNEL_NAME` (default `resonance`).

**The same thing by hand**, in two terminals:

```bash
npm run keygen                                   # a new key for this show
ENGINE_KEY=<the key> PUBLIC_URL=https://play.01melody.com npm start    # Terminal 1: the server
npm run tunnel                                   # Terminal 2: the tunnel
# then open the engine on this machine: http://localhost:8080/engine?key=<the key>
```

The ☰ menu QR code shows `https://play.01melody.com/`. Print or project that code.

**The room opens when you press Start.** In public mode the audience gate starts CLOSED. Phones that scan the code see "The show has not opened yet" and join by themselves a few seconds after you press **Start** on the engine page. Until then they can explore their pad with no sound, and the music buttons at the bottom left (start music, stop all instruments) do not affect the gate. The **Audience** pill in the engine's header always shows the state ("Audience open · 37" or "Audience closed"); click it to open or close the room by hand. Closing asks first, then sends every phone back to the waiting page. Opening the engine page without pressing Start (standby) does not open the room, and a running engine that only reconnects after a network blip leaves the gate as you set it. The room closes by itself 15 minutes after the engine goes away.

## Before doors open

From a phone with Wi-Fi turned off (mobile data only), scan the QR code and play with a pad. Then, from any machine:

```bash
npm run check-public -- https://play.01melody.com --key=<the key>
```

It checks that the page loads, that a phone can join (or is told to wait, if the gate is closed), the round-trip time, and that everything except the audience page (the engine, sound kits, sample packs, the API, `/rehearsal`, the engine socket) stays closed to strangers. It prints READY or NOT READY. Five wrong keys lock an address out for a minute, so give it the right key or none.

## Server settings added on this branch

| Setting | What it does |
| --- | --- |
| `PUBLIC_URL` | The public address. The engine QR code uses it, and it switches on public mode. The server **refuses to start** if it is set without a strong `ENGINE_KEY`. |
| `ENGINE_KEY` | The operator's password. In public mode at least 20 characters (`npm run keygen` makes a good one). Needed for the engine page, the engine socket, the rehearsal tools, the sound kits, packs and the API. |
| `PUBLIC_MODE=1` | Public mode without a `PUBLIC_URL` (for example when you use the emergency `trycloudflare.com` address). |
| `GATE=open` | Start with the audience gate open (public mode starts closed). |
| `GATE_IDLE_MIN` | A room left open with no engine running closes by itself after this many minutes (default 15). |
| `MAX_CLIENTS` | Phones connected at once (default 400). More are told the room is full. |
| `MAX_PER_IP` | Phones from one internet address (default 25; mobile carriers put many phones behind one address). |
| `MSG_RATE` | Messages per second one phone may send (default 40). Extra messages are dropped, so one phone cannot flood the show. |

Phones also send pad moves at most every 70 ms (about 14 a second), and the last position always goes through.

## Known limits

- **Venue networks can block the tunnel.** `cloudflared` connects out on port 7844. A guest Wi-Fi that blocks it will stop the tunnel; use your own hotspot or an iPhone tether for the laptop.
- **No signal, no audience.** A room with neither Wi-Fi nor mobile data cannot reach the show this way. Test the room first.
- **Emergency address.** `cloudflared tunnel --url http://localhost:8080` gives a random `trycloudflare.com` address that works for that session only. It does not match the printed QR code, so use it only as a fallback and show its address on screen.
- **Delay.** Every message goes through Cloudflare, which adds tens of milliseconds. Sound is made on the laptop, so phones need no sync; the effect is a slightly later response to a touch. Measure it with `check-public`.
- **Cloudflare sees the traffic**, because it ends HTTPS at its edge.


## Security

The tunnel lets the internet reach this laptop, so the server is strict in public mode:

- **Strangers get only the audience page.** That is the page, four small files (`xy.js`, `roll.js`, `logo.png`, `show-config.js`) and the WebSocket. The engine, sound kits, sample packs, the API, your settings and the rehearsal tools answer "Not found" to anyone without the key. The audience never downloads a sound.
- **The key opens the rest.** Open `/engine?key=<the key>` once; the server then gives that browser a cookie (12 hours, HttpOnly, tied to the key), so the engine page's own requests work without the key in every address. A new key invalidates every old cookie.
- **Wrong keys are slowed down.** Five wrong keys in a row lock that internet address out for a minute, doubling each further miss up to 15 minutes. Keys are compared in constant time.
- **Limits.** At most `MAX_CLIENTS` phones in total and `MAX_PER_IP` from one address; each phone is rate-limited (`MSG_RATE`) and can send only pad moves and on/off taps, never more than 4 KB at a time.
- **Bad input cannot stop the show.** Malformed addresses and odd messages are refused or ignored, and the server logs and carries on if something unexpected happens.
- **Other websites cannot drive your engine.** The operator pages and sockets refuse a request that comes from a page on another site.
- **The audience gate** keeps the room closed until you press Start, and closes it again 15 minutes after the engine goes away, in case you forget.

Habits that matter more than any code:

- Make a **new key for every show** with `npm run keygen`. Do not reuse it, email it or print it.
- **Keep `~/.cloudflared/` out of git.** It holds the tunnel's credentials; anyone who has them can run a tunnel under your domain. This repo's `.gitignore` already skips `.cloudflared/`, `cert.pem` and `.env`.
- After the show, **stop the tunnel** (Ctrl-C in Terminal 2). The room closes by itself 15 minutes after you close the engine page, or close it sooner with the Audience pill. A laptop with no tunnel running cannot be reached from the internet at all.
- Keep the laptop's software and `cloudflared` up to date (`brew upgrade cloudflared`).

### Optional second lock: Cloudflare Access

If you want the engine pages protected even if the key leaked, Cloudflare Zero Trust (free for up to 50 users) can put a login in front of everything except the audience page: add a second public hostname for the same tunnel (for example `engine.01melody.com`), create an Access application for it that allows only your email address, and open the engine through that address. The audience address (`play.01melody.com`) stays as it is. This needs no code change and is only worth it if you run the engine from a laptop you do not trust.
