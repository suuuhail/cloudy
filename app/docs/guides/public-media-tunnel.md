# Make media reachable for Instagram (Cloudflare quick tunnel, PC only)

> **On Hostinger you do not need this guide.** At `https://cloudy.vernatix.com`, Cloudy serves signed media itself at `/m/…`, and Instagram downloads from there. Just leave the `MEDIA_PUBLIC_URL` variable unset. This guide is only for running Cloudy on your own PC.

Instagram doesn't accept file uploads for posts. It **downloads** each image or video from a public HTTPS link that you provide. Your PC isn't reachable from the internet, so Cloudy serves media on a small, separate listener, and a free Cloudflare tunnel gives that listener a public `https://` address.

**Only media is exposed.** The tunnel points at the media listener (port **8788**), which serves just signed, expiring links (`/m/…`) and returns "not found" for everything else. Your app, login and API (port 8787 / 5173) stay private. **Never point a tunnel at port 8787 or 5173.**

YouTube and LinkedIn don't need this, because Cloudy uploads video files to them directly.

---

## One-time install

In a terminal:

```bash
winget install --id Cloudflare.cloudflared
```

Close and reopen the terminal afterwards, so the `cloudflared` command is found.

## Each time you work

1. Start Cloudy as usual (`npm run dev`).
2. In a second terminal, start the tunnel:

   ```bash
   cloudflared tunnel --url http://localhost:8788
   ```

3. It prints an address like `https://random-words-here.trycloudflare.com`. Copy it.
4. Put it in the `.env` file in the project folder:

   ```
   MEDIA_PUBLIC_URL=https://random-words-here.trycloudflare.com
   ```

5. Restart Cloudy (stop it with Ctrl+C, then run `npm run dev` again).
6. In Cloudy, open **Settings → Media publishing → Test public access**. It should say **Reachable**.

**Keep the tunnel window open** while Instagram posts are due. Cloudy prepares Instagram posts 5–20 minutes before their time, and Instagram downloads the media then.

If the tunnel is down, Instagram posts become **blocked: media link not reachable**, and Cloudy alerts you. Restart the tunnel, update `.env` if the address changed, and restart Cloudy. Blocked posts continue automatically while they're still within their lateness window (60 minutes by default).

## Good to know

- **The address changes every time** you start a quick tunnel, so step 4 repeats each session. When you're ready, a **named tunnel** on your own domain gives a permanent address (needs a free Cloudflare account and a domain).
- **Links expire.** Cloudy's media links expire after 24 hours and are signed, so they can't be guessed or reused later.
- **On Hostinger:** no tunnel and no second port. With `MEDIA_PUBLIC_URL` empty and an `https` `APP_URL`, signed media is served at `APP_URL/m/…`.
