# Cloudflare route: step by step for 01melody.com (GoDaddy + Cloudflare + Netlify)

Result: `https://play.01melody.com` is a permanent address. Phones scan one QR code for it and reach the show from mobile data or any Wi-Fi. The Resonance website stays on Netlify exactly as it is. The audience page is served by `server.js` on your laptop through a Cloudflare Tunnel.

Plan about an hour, and do it when the website and email can tolerate a short wobble. Button names below are as I know them; GoDaddy, Cloudflare and Netlify change their screens, so match by meaning.

## Part 0. Write things down first (10 minutes)

1. **GoDaddy:** sign in, open **My Products**, find `01melody.com`, open **DNS**. Look at **Nameservers**.
   - If they look like `ns57.domaincontrol.com`, your DNS records live at GoDaddy. Part 1 uses GoDaddy's DNS list.
   - If they look like `dns1.p0X.nsone.net` (Netlify's), your records live in Netlify DNS. Part 1 uses Netlify's list instead.
2. **Copy the current nameservers** (both) into a note. If anything goes wrong, putting them back restores the old setup.
3. **Copy every DNS record** for 01melody.com (type, name, value) from wherever step 1 says they live. Take a screenshot too. Look especially for MX, TXT (SPF, DKIM, DMARC, verification codes) and any CNAME for email or other services.
4. **Is DNSSEC on?** In GoDaddy's DNS page for the domain, look for a DNSSEC setting. If it is on, turn it off now (Part 2 explains why).
5. **Netlify:** open the Resonance site, then **Domain management**. Note the records Netlify says it needs for external DNS (an A record or ALIAS for the root domain, and a CNAME for `www`). The root-domain address I have seen quoted is `75.2.60.5`, but copy the value Netlify shows you.

## Part 1. Cloudflare: add the domain (20 minutes)

1. Create a free Cloudflare account at cloudflare.com and sign in.
2. **Onboard a domain** (the "Add a site" button): enter `01melody.com`, choose the **Free** plan.
3. Cloudflare scans your existing records and shows them. Compare them with your Part 0 list and **add any that are missing**. Mail records matter most: a missing MX or SPF record breaks email.
4. For the website records, click the orange cloud so it turns **grey, "DNS only"**:
   - the root domain (`01melody.com`) A record or CNAME pointing to Netlify
   - the `www` CNAME pointing to `<your-site>.netlify.app`
   
   Netlify says proxying to its service is generally not supported, so these two stay grey. MX and TXT records are always DNS only.
5. Continue. Cloudflare shows **two nameservers** (for example `ada.ns.cloudflare.com` and `bob.ns.cloudflare.com`). Copy both. Do not close the tab.

## Part 2. GoDaddy: point the domain at Cloudflare (10 minutes, then wait)

1. If DNSSEC was on, turn it off in GoDaddy first. Left on, it can make the domain unreachable after the nameservers change. Cloudflare can switch it back on later.
2. In GoDaddy: `01melody.com` → **DNS** → **Nameservers** → **Change nameservers** → choose **I'll use my own nameservers** (advanced option).
3. Replace the existing entries with the two Cloudflare nameservers. Save. Confirm any warning.
4. Wait. Cloudflare emails you when the domain is active and shows "Active" on its overview page. It can take minutes to some hours.
5. Do **not** change anything at GoDaddy except the nameservers. After this, GoDaddy's own DNS records are ignored; Cloudflare's list is the real one.

## Part 3. Netlify: check the website (5 minutes, after Cloudflare says Active)

Netlify needs no new setting for `play.01melody.com`. Do not add it to Netlify.

1. Open the Resonance website at `01melody.com` and at `www.01melody.com`. Both should load.
2. In Netlify → the site → **Domain management** → check that your custom domain shows its DNS as configured. If Netlify says the DNS check failed, the root or `www` record in Cloudflare is wrong or still orange: fix it in Cloudflare.
3. Under **HTTPS**, confirm the certificate is valid. If it says it needs renewing, use **Renew certificate** after the DNS check passes.
4. If your domain was using Netlify DNS before, you can leave its old DNS zone alone. It is simply unused now.
5. Send a test email to an address at 01melody.com, and one from it, to check the mail records.

If the website or email is broken and you cannot see why, put the old GoDaddy nameservers from Part 0 back and tell me what you saw.

## Part 4. The laptop: tunnel and server (20 minutes)

Run these in Terminal on the Mac, inside `resonance-poc`.

1. `brew install cloudflared`
2. `cloudflared tunnel login` opens the browser. Choose `01melody.com` and authorize. (If Cloudflare asks you to set up Zero Trust or add a payment method for a free plan, stop and tell me exactly what it says.)
3. `cloudflared tunnel create resonance` prints a tunnel id and writes a credentials file in `~/.cloudflared/`.
4. `cloudflared tunnel route dns resonance play.01melody.com` creates the DNS entry for `play` in Cloudflare. That one entry is orange (proxied) on purpose.
5. Copy `tools/tunnel/config.example.yml` to `~/.cloudflared/config.yml` and replace the credentials path with the file from step 3. The hostname there is already `play.01melody.com` and points to port 8080.

## Part 5. Each show

The short way: in Terminal, in `resonance-poc`, run `npm run show`. It does steps 0 to 3 below for you (new key, server, tunnel, opens the engine page). Then continue at step 4.

0. Make a new key for this show: `npm run keygen`. Copy it somewhere private (not git, not the poster).
1. Terminal 1: `ENGINE_KEY=<the key> PUBLIC_URL=https://play.01melody.com npm start`. The server refuses to start without a strong key.
2. Terminal 2: `npm run tunnel`
3. On the laptop open `http://localhost:8080/engine?key=<the key>` and start the engine. The ☰ menu QR code now encodes `https://play.01melody.com/`.
4. Phones that scan the code before the show wait on a "show has not opened yet" message. The room opens when you press **Start** on the engine page; the **Audience** pill in the engine header shows its state and lets you open or close it by hand. It closes by itself 15 minutes after the engine goes away.
5. Phone test: turn Wi-Fi off, scan the QR code with mobile data, play with a pad.
6. From any machine: `npm run check-public -- https://play.01melody.com --key=<the key>` should say READY.
7. After the show: stop the tunnel (Ctrl-C in Terminal 2); the room has closed itself or close it with the Audience pill. See "Security" in `docs/PUBLIC-ACCESS.md`.

## Troubleshooting

| What you see | Likely cause |
| --- | --- |
| `play.01melody.com` shows a Cloudflare error (1033 or similar) | The tunnel is not running. Start `npm run tunnel`. |
| The page loads but never connects ("reconnecting…") | The server is not running, or not on port 8080. Check `config.yml` and `PORT`. |
| Website down after the nameserver change | A website record is missing or still orange in Cloudflare, or nameservers are not active yet. |
| Email stopped | A mail record (MX, SPF, DKIM) was not copied to Cloudflare. |
| The tunnel will not start at a venue | The venue network blocks the tunnel's outbound port 7844. Use your own hotspot or an iPhone tether for the laptop. |
| The server stops at start and says the key is missing or too short | Public mode needs a strong `ENGINE_KEY`. Run `npm run keygen` and use its output. |
| The page says "The show has not opened yet" | The audience gate is closed. Press **Start** on the engine page, or click the **Audience** pill in its header. |
| The engine page answers "Public show: open the engine as /engine?key=…" | Add `?key=<the key>` to the address once; the browser then remembers it for 12 hours. |
| Your own phone is locked out after typing the key wrong | Five wrong keys lock an address for a minute; wait, or use the laptop itself (it is never locked out). |

## Part 6. Send visitors to 01melody.com when the show is offline (optional, free)

Without this, anyone who opens `play.01melody.com` while the show is off sees a Cloudflare error (502 or 1033). With it, they land on your website instead, so a scan of the poster on a night you are not performing still reaches you. A live show is not affected. It uses a small Cloudflare Worker (`tools/tunnel/offline-redirect.worker.js`).

### Method A (recommended): one command from Terminal

Cloudflare's dashboard changes its Worker screens often, so this method does not depend on them.

1. In Terminal, in `resonance-poc`, run `npx wrangler login`. A browser tab opens. Sign in to Cloudflare if asked and press **Allow**. Back in Terminal it says you are logged in. (If npx asks to install wrangler, answer `y`.)
2. Run `npm run deploy-offline`. It uploads the Worker and attaches it to `play.01melody.com/*` (the settings are in `tools/tunnel/wrangler.toml`). It ends with a line such as `Deployed resonance-offline` and lists the route.
3. If it complains that the route or zone cannot be found, check that `01melody.com` is an active site in your Cloudflare account and that `play` has a DNS record with an **orange** cloud (the `cloudflared tunnel route dns` command makes it that way).
4. To change where people land, edit the `FALLBACK` line at the top of `tools/tunnel/offline-redirect.worker.js` and run `npm run deploy-offline` again.

### Method B: in the Cloudflare dashboard

1. Go to **Workers & Pages** and choose **Create application**. Start from the simplest template (for example "Hello World"). Name it `resonance-offline` and deploy it.
2. Open the Worker and find its code editor (an **Edit code** button, or a pencil or code icon; if the dashboard offers only a Git connection, use Method A instead). Replace the code with the contents of `tools/tunnel/offline-redirect.worker.js` and deploy.
3. Open the Worker's **Settings** → **Domains & Routes** → **Add** → **Route**. Choose zone `01melody.com`, route `play.01melody.com/*`, and add the route.

### Test it

Stop the show (Ctrl-C in the terminal running `npm run show`) and reload `https://play.01melody.com` in a private browser window. You should land on `https://01melody.com`. Start the show again and the audience page returns.

### Notes

- The route works because the `play` DNS record is proxied (orange cloud). Do not turn it grey.
- The free plan allows 100,000 Worker requests a day. A page load and a phone joining count as one request each; the messages while someone plays do not.
- The redirect is temporary (302), so browsers will not remember it.
- It also catches a server that crashed mid-show, so a new scanner is sent to your website instead of an error.
- It does not change the "show has not opened yet" page. That page appears when the server is running but the room is closed.
- To remove it: Cloudflare dashboard, Workers & Pages, `resonance-offline`, delete (or `npx wrangler delete --config tools/tunnel/wrangler.toml`).
