# ADR 0008: An outbound proxy for platform requests

- **Date:** 2026-11-15
- **Status:** Proposed. Written by the AI session that made the change; awaiting the owner's review.

## Context

- The Hostinger server for this site is in **Mumbai**: the hosting test recorded a host name starting `in-mum-` (Hostinger's Mumbai, India data centre; [hosting-facts.md](../hosting-facts.md)). Every request Cloudy sends to YouTube, Instagram and LinkedIn therefore leaves from an address in India.
- The owner's audience is in the United States, and the owner posts from the phone through a US VPN. A post made through Cloudy carries no GPS, SIM or device data: the address the request comes from is the only trace of a place. The hosting plan cannot run a VPN client, so a proxy is the way to give Cloudy a US address.
- This record does **not** claim that the poster's address changes who sees a post. Its author knows of nothing in either platform's documentation that says so, and did not search for proof of the opposite. It lets the owner make the address a US one, as the VPN does on the phone.
- Instagram downloads the video from Cloudy's own address (`/m/…`); Meta's servers make that request, and a proxy for Cloudy's own requests cannot change it. Decision 7 adds a relay for that download (added 2026-11-18).
- **Owner's evidence (2026-11-18):** Instagram posts sent through Cloudy from Mumbai got a mostly Indian audience, while posts from the owner's phone over a US VPN got a mostly US one. That is why the owner wants every part of an Instagram post, the media download included, to come from the US.

## Decision

1. **One optional setting, `OUTBOUND_PROXY_URL`**: an HTTP or HTTPS proxy that accepts CONNECT, with its login in the address (`http://USER:PASSWORD@HOST:PORT`). SOCKS is not supported. An optional `OUTBOUND_PROXY_COUNTRY` (two letters, for example `US`) is what the doctor holds the proxy to. Both live in hPanel and local `.env` files, never in the repository; the address is checked at start-up and a problem message never repeats it.
2. **The HTTP client sends every request through it**, by a CONNECT tunnel (`app/apps/server/src/connectors/http.ts`), in the website and in the cron publisher: platform calls, uploads, and the sign-in and connect flows. A destination on this machine (loopback) is not proxied. Not proxied, because they are not requests to a platform: the dead-man switch address, the doctor's own check of the media address, mail and the database.
3. **No fallback.** When the proxy cannot be used, the request fails; it is never sent directly. The owner's reason for the setting would be defeated by a silent switch back to the Mumbai address.
4. **A failed tunnel is "not sent".** If the proxy cannot be reached, refuses the login, or refuses the destination, no byte of the request has left, so it is classified `sent: 'no'` and the engine's existing rules apply (engine.md §9 and §11.1: safe to retry, up to 5 attempts at 30 s, 2 min, 5 min, 10 min and 20 min, never past lateness). A failure after the tunnel is open is classified as without a proxy (`maybe sent`, reconciled). The HTTP client still never retries a POST or PUT; the engine owns retries.
5. **The address guard for addresses taken from platform answers** (LinkedIn's upload addresses use `guard: 'public'`) resolves names itself at connect time. With a proxy the proxy resolves them, outside this server's network, so that part cannot run. What stays: the up-front refusal of private addresses and local names, which runs for every request, and each connector's rule that such an address is https on the platform's own domain.
6. **Visibility.** Settings → System has an "Outbound proxy" check: it asks an address service, through the proxy, where the request comes from, and shows the country; it fails when the country is not `OUTBOUND_PROXY_COUNTRY`. The cron publisher writes `egress: proxy | direct` into its heartbeat file, so the check can fail when the proxy is set for one program and not the other (the website and cron read their settings from different places).

7. **A media relay for platform downloads (`MEDIA_RELAY_URL`, added 2026-11-18).** On Hostinger, signed media is served at `APP_URL/m/…`. With `MEDIA_RELAY_URL` set (for example `https://media.cloudy.vernatix.com`), Cloudy keeps serving `/m/…` there but hands platforms links on the relay instead. The relay is a server of ours (the US proxy server, [us-proxy-server.md](../us-proxy-server.md)) that forwards only `GET`/`HEAD /m/<token>` to `APP_URL` with the site's own Host header, without storing the file or logging the link. Meta then downloads from the relay's US address.
   - It is only a different public base for the same signed links (config: `MEDIA_PUBLIC_URL` resolves to the relay). No engine or connector code changes, and the links, their signatures and their lifetimes are unchanged.
   - The setting is refused together with `MEDIA_PUBLIC_URL`, or without an https `APP_URL`.
   - The existing pre-due check (`media_url`, engine.md §5) and the doctor fetch through the relay, so a dead relay is reported before an Instagram post is due.

## Not built here

- A **pre-due check** (engine.md §5) that blocks or warns before a post when the proxy is down. Today a dead proxy shows in Settings → System and in a failed or missed post, not 30 minutes before. It is engine code with `blocked` consequences, so it waits for the owner's review of this record.
- A different proxy per channel, SOCKS proxies, rotating pools, and a switch stored in the database that makes the publisher refuse to run without the proxy.

## Consequences

- **Data.** Every YouTube upload sends the whole video through the proxy; a plan billed by data is billed for it. With the relay, every Instagram download passes through the relay too, so the server sends each Instagram file out once, or more if Meta fetches it more than once.
- **One more place to fail.** With the relay set, an Instagram post needs the relay as well as the proxy. A relay that is down fails the `media_url` pre-due check, and Meta cannot fetch the media.
- **What the provider sees.** Which hosts Cloudy talks to, when, and how much. Not tokens or videos: the connection to the platform stays encrypted end to end, and certificates are checked as usual. A provider must never ask for a custom certificate to be installed.
- **Where it can fail.** A proxy on an outgoing port the hosting blocks; wrong login; a provider that does not allow the destination. **Not yet measured on Hostinger:** which outgoing ports are open. The check after the next deploy answers it ([hostinger-deploy.md](../hostinger-deploy.md), "Sending posts through a proxy").
- **Rate buckets.** `engine/rate.ts` names the egress `local`. No connector declares an `ip` bucket today; one that does must make `EGRESS_ID` name the proxy.
- **Specs to update by the owner:** `docs/spec/connectors.md` §5 (the client's proxy and the changed guard), `docs/spec/first-run.md` §4 (the three settings) and §12 (the doctor check), `docs/spec/platforms/instagram.md` (media links on the relay).
