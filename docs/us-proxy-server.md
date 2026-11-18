# Cloudy's US proxy server (Dallas)

Cloudy runs on Hostinger in Mumbai. To make its posts come from a US address, a small server of our own in Dallas, Texas does two jobs. It costs about $5 a month.

1. **Proxy (`proxy.cloudy.vernatix.com`).** Cloudy sends every request to YouTube, Instagram and LinkedIn through it. This covers uploads, publishing and token refreshes.
2. **Media relay (`media.cloudy.vernatix.com`).** Instagram doesn't receive the video from Cloudy; Meta's servers download it from a link Cloudy gives them. With the relay, that link points at the Dallas server, which fetches the file from Cloudy and hands it to Meta. Meta then downloads every Instagram video, image and cover from a US address.

What you end up with:

- Both jobs answer on **port 443** only. Hostinger always allows outgoing connections on that port. A small router (nginx) on the server sends each connection to the right job by the name it asks for.
- The proxy is Squid, a long-established open-source proxy from Ubuntu's own packages. The connection to it is encrypted with a Let's Encrypt certificate and needs a username and password. It only opens tunnels to secure (`https`) websites, and it doesn't pass on where a request came from.
- The relay only passes on media links (`/m/…`, the signed links Cloudy makes, which expire). Everything else gets "not found". It doesn't store the files and doesn't log the links.

The Cloudy side (the `OUTBOUND_PROXY_URL` and `MEDIA_RELAY_URL` settings) ships as upload folder 13. Until that is deployed, setting up this server changes nothing in Cloudy.

---

## 1. Create the server (Akamai Cloud, formerly Linode)

The plans aren't on akamai.com's main product pages. They're on the cloud pricing page, <https://www.akamai.com/cloud/pricing/cpu>, under **Shared CPU plans**. The first row is **Nanode 1 GB**, $5 a month.

1. Sign up at <https://login.linode.com/signup> (the account still uses the Linode name). Akamai asks for a payment card; enter it yourself. Then sign in at <https://cloud.linode.com>.
2. Click **Create → Linode** and choose:
   - **Region:** Dallas, TX
   - **Image:** Ubuntu 24.04 LTS
   - **Plan:** Shared CPU → **Nanode 1 GB**. Check that it shows **1 TB transfer**.
   - **Label:** `cloudy-proxy`
   - **Root password:** a long random one. Save it in your password manager.
   - Backups, private IP, VLAN and Cloud Firewall: leave them off. The setup script turns on a firewall on the server itself.
3. Click **Create Linode** and wait until it says *Running*.
4. Note the **IPv4 address** shown on its page, for example `172.233.x.x`.

**Using another company instead:** the rest of this guide works on any Ubuntu 24.04 server in Texas with a public IPv4 address. For example, on Vultr (<https://www.vultr.com>): **Deploy → Cloud Compute → Shared CPU**, location **Dallas**, image Ubuntu 24.04, the 1 GB plan with IPv4 (about $5 a month). Don't pick an "IPv6 only" plan.

## 2. Point both names at it

Both names sit under Cloudy's own address, `cloudy.vernatix.com`, which stays on Hostinger and is not changed. In hPanel → **Domains → vernatix.com → DNS / Nameservers** (the zone that holds the existing `cloudy` record), add two records:

| Type | Name | Points to | TTL |
|---|---|---|---|
| A | `proxy.cloudy` | the server's IPv4 address | 300 |
| A | `media.cloudy` | the same address | 300 |

Add them as plain DNS records, not as subdomains or websites in hPanel (that would point them at Hostinger). Leave the `cloudy` record as it is.

Wait a few minutes. Then check from your PC: `nslookup proxy.cloudy.vernatix.com` and `nslookup media.cloudy.vernatix.com` must both show the server's address, and `nslookup cloudy.vernatix.com` must still show Hostinger's. The next step fails until they do.

## 3. Connect to the server

On your PC, open PowerShell and type, with your server's address:

```
ssh root@172.233.x.x
```

Type `yes` the first time, then the root password. If SSH gives trouble, the server's page in Akamai has **Launch LISH Console**, a terminal in the browser.

## 4. Run the setup script

Copy **the whole block below** and paste it into the server's terminal. It saves the script as `setup.sh`; nothing runs yet. Running it again later is safe: it rebuilds the settings and makes a new proxy password.

```bash
cat > setup.sh <<'SETUP_EOF'
#!/usr/bin/env bash
# Cloudy's US server: an encrypted proxy with a login (Squid) and a media relay (nginx),
# both on port 443, told apart by name.
# Usage: bash setup.sh [email-for-certificate-expiry-notices]
set -euo pipefail

PROXY_DOMAIN="proxy.cloudy.vernatix.com"
MEDIA_DOMAIN="media.cloudy.vernatix.com"
CLOUDY_HOST="cloudy.vernatix.com"
PROXY_USER="cloudy"
EMAIL="${1:-}"

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get -y upgrade
apt-get -y install squid-openssl apache2-utils certbot nginx libnginx-mod-stream ufw unattended-upgrades openssl curl

# nginx's sample site listens on port 80, which certbot needs. Remove it.
systemctl stop nginx || true
rm -f /etc/nginx/sites-enabled/default

# Firewall: SSH (rate-limited), 80 (certificate renewals only), 443 (proxy and relay).
ufw default deny incoming
ufw default allow outgoing
ufw limit 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# One Let's Encrypt certificate for both names (renews itself).
if [ -n "$EMAIL" ]; then REG=(--email "$EMAIL"); else REG=(--register-unsafely-without-email); fi
certbot certonly --standalone --non-interactive --agree-tos --expand "${REG[@]}" \
  --cert-name "$PROXY_DOMAIN" -d "$PROXY_DOMAIN" -d "$MEDIA_DOMAIN"

# Squid runs as the user "proxy" and cannot read Let's Encrypt's folder, so the certificate
# is copied next to Squid now and after every renewal.
install -d -m 0750 -o root -g proxy /etc/squid/tls
cat > /etc/letsencrypt/renewal-hooks/deploy/cloudy.sh <<HOOK_EOF
#!/bin/sh
set -e
install -m 0640 -o root -g proxy /etc/letsencrypt/live/$PROXY_DOMAIN/fullchain.pem /etc/squid/tls/fullchain.pem
install -m 0640 -o root -g proxy /etc/letsencrypt/live/$PROXY_DOMAIN/privkey.pem /etc/squid/tls/privkey.pem
systemctl reload squid 2>/dev/null || systemctl restart squid
systemctl reload nginx 2>/dev/null || true
HOOK_EOF
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/cloudy.sh
rm -f /etc/letsencrypt/renewal-hooks/deploy/squid.sh

# The proxy login. Hex characters only, so it needs no escaping inside a URL.
PASS="$(openssl rand -hex 24)"
printf '%s\n' "$PASS" | htpasswd -ci -m /etc/squid/passwords "$PROXY_USER"
chown root:proxy /etc/squid/passwords
chmod 0640 /etc/squid/passwords

# Squid: only reachable through nginx on this machine (127.0.0.1:8443).
cp -n /etc/squid/squid.conf /etc/squid/squid.conf.original
cat > /etc/squid/squid.conf <<'CONF_EOF'
# Cloudy US proxy. Only logged-in, encrypted tunnels to https sites. nginx passes it the
# connections for proxy.cloudy.vernatix.com from port 443.
https_port 127.0.0.1:8443 tls-cert=/etc/squid/tls/fullchain.pem tls-key=/etc/squid/tls/privkey.pem

auth_param basic program /usr/lib/squid/basic_ncsa_auth /etc/squid/passwords
auth_param basic children 3
auth_param basic realm cloudy-proxy
auth_param basic credentialsttl 2 hours

acl cloudy proxy_auth REQUIRED
acl SSL_ports port 443
acl CONNECT method CONNECT

http_access deny !CONNECT
http_access deny CONNECT !SSL_ports
http_access deny to_localhost
http_access deny to_linklocal
http_access allow cloudy
http_access deny all

# Do not tell websites where a request came from.
forwarded_for delete
via off

cache deny all
cache_mem 8 MB
access_log daemon:/var/log/squid/access.log squid
coredump_dir /var/spool/squid
CONF_EOF

# nginx, part 1: on port 443, read only the name a connection asks for and pass it on
# unopened: media.cloudy.vernatix.com to the relay, everything else to Squid.
mkdir -p /etc/nginx/stream.d
grep -q 'stream.d' /etc/nginx/nginx.conf || printf '\ninclude /etc/nginx/stream.d/*.conf;\n' >> /etc/nginx/nginx.conf
cat > /etc/nginx/stream.d/cloudy.conf <<CONF_EOF
stream {
    map \$ssl_preread_server_name \$cloudy_backend {
        $MEDIA_DOMAIN 127.0.0.1:8444;
        default 127.0.0.1:8443;
    }
    server {
        listen 443;
        listen [::]:443;
        ssl_preread on;
        proxy_pass \$cloudy_backend;
        proxy_connect_timeout 5s;
        proxy_timeout 15m;
    }
}
CONF_EOF

# nginx, part 2: the media relay. Passes GET/HEAD /m/<token> to Cloudy and nothing else.
# Its log leaves out the links (they work as passwords until they expire).
cat > /etc/nginx/sites-available/cloudy-media <<CONF_EOF
log_format cloudy_media '\$time_iso8601 \$remote_addr \$request_method \$status \$body_bytes_sent';

server {
    listen 127.0.0.1:8444 ssl;
    server_name $MEDIA_DOMAIN;
    ssl_certificate     /etc/letsencrypt/live/$PROXY_DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$PROXY_DOMAIN/privkey.pem;
    server_tokens off;
    access_log /var/log/nginx/cloudy-media.log cloudy_media;

    # Look Cloudy's address up again every 5 minutes, in case Hostinger moves it.
    resolver 127.0.0.53 valid=300s;
    resolver_timeout 5s;

    location ~ ^/m/[^/]+\$ {
        limit_except GET { deny all; }
        set \$cloudy_upstream https://$CLOUDY_HOST;
        proxy_pass \$cloudy_upstream;
        proxy_http_version 1.1;
        proxy_ssl_server_name on;
        proxy_ssl_name $CLOUDY_HOST;
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
        proxy_set_header Host $CLOUDY_HOST;
        proxy_set_header X-Forwarded-For "";
        proxy_set_header Cookie "";
        proxy_set_header Authorization "";
        proxy_buffering off;
        proxy_read_timeout 120s;
        proxy_hide_header platform;
        proxy_hide_header panel;
        proxy_hide_header x-powered-by;
        proxy_hide_header x-turbo-charged-by;
        proxy_hide_header alt-svc;
    }
    location / { return 404; }
}
CONF_EOF
ln -sf /etc/nginx/sites-available/cloudy-media /etc/nginx/sites-enabled/cloudy-media

/etc/letsencrypt/renewal-hooks/deploy/cloudy.sh
squid -k parse
nginx -t
systemctl enable squid nginx
systemctl restart squid
systemctl restart nginx
sleep 3

echo
echo "== Test 1: through the proxy (must show a Texas / US address) =="
curl -sS -m 20 -x "https://$PROXY_USER:$PASS@$PROXY_DOMAIN:443" https://ipinfo.io/json || echo "TEST 1 FAILED"
echo
echo "== Test 2: proxy without the password (must print 407) =="
curl -s -m 20 -o /dev/null -w '%{http_connect}\n' -x "https://$PROXY_DOMAIN:443" https://ipinfo.io/ || true
echo
echo "== Test 3: media relay (must print: 404 1) =="
curl -s -m 20 -o /dev/null -w '%{http_code} %header{x-cloudclipp-media}\n' "https://$MEDIA_DOMAIN/m/relay-test" || echo "TEST 3 FAILED"
echo
echo "== Test 4: relay refuses other pages (must print 404) =="
curl -s -m 20 -o /dev/null -w '%{http_code}\n' "https://$MEDIA_DOMAIN/" || echo "TEST 4 FAILED"
echo
echo "================================================================"
echo "Save this line in your password manager. It is Cloudy's"
echo "OUTBOUND_PROXY_URL. Do not paste it into chats or GitHub."
echo
echo "  https://$PROXY_USER:$PASS@$PROXY_DOMAIN:443"
echo
echo "Cloudy's MEDIA_RELAY_URL is: https://$MEDIA_DOMAIN"
echo "================================================================"
SETUP_EOF
```

Then run it. Adding your email is optional; Let's Encrypt only uses it to warn you if a renewal ever fails:

```
bash setup.sh you@example.com
```

Running it accepts Let's Encrypt's subscriber agreement. It takes two to five minutes. At the end you should see:

- **Test 1:** a block with `"region": "Texas"` and `"country": "US"`.
- **Test 2:** `407`, meaning the proxy turned away a request without the password.
- **Test 3:** `404 1`. The relay reached Cloudy, and Cloudy answered "no such file" for the made-up link, which is correct.
  - `404` alone means the relay answered but didn't reach Cloudy.
  - `502` means it couldn't connect to Cloudy at all.
- **Test 4:** `404`, meaning the relay won't show any other page.
- The `https://cloudy:…@proxy.cloudy.vernatix.com:443` line. **Save it in your password manager.** It's shown only once.

If anything fails, copy the error text (never the password line) and send it to Claude.

## 5. Test the proxy from Hostinger

This proves Cloudy's server can reach the proxy, before any Cloudy change.

1. In hPanel → **Advanced → Cron Jobs**, add a custom job that runs every minute with this command, putting your saved line in place of `PROXY_URL`:

   ```
   curl -sS -m 20 -x "PROXY_URL" https://ipinfo.io/json
   ```

2. Wait two minutes, open the job's output and check for `"region": "Texas"` and `"country": "US"`.
3. **Delete the cron job** straight after, because it contains the password.

Optional speed check: change the command to the one below and run it once. It sends 70 MB of zeros (the size of a large Short) through the proxy to Cloudflare's speed-test service and prints how long it took. Under about 60 seconds is comfortable; Cloudy allows 120 seconds for one upload. Delete that job too. (hPanel cron commands can't contain a `%` sign, so the time is printed with bash's `$SECONDS` instead of curl's timer.)

```
bash -c 'head -c 70000000 /dev/zero | curl -sS -m 170 -o /dev/null -x "PROXY_URL" --data-binary @- https://speed.cloudflare.com/__up; echo "took $SECONDS s"'
```

## 6. Turn it on in Cloudy (after folder 13 is deployed)

Cloudy's website and its publisher (the cron job) read their settings from different places, so both need these three settings:

| Setting | Value |
|---|---|
| `OUTBOUND_PROXY_URL` | the line you saved, `https://cloudy:…@proxy.cloudy.vernatix.com:443` |
| `OUTBOUND_PROXY_COUNTRY` | `US` |
| `MEDIA_RELAY_URL` | `https://media.cloudy.vernatix.com` |

- **Website:** hPanel → your Node.js app → **Environment variables**.
- **Publisher:** the settings file named in the cron job's command (`--env-file …`).

Then open Cloudy → **Settings → System** and check:

- **Outbound proxy:** passes, and shows a US exit.
- **Public media URL (MEDIA_RELAY_URL):** passes, meaning Cloudy reached itself through the relay.

## 7. Get told when it's down

When the proxy or the relay is down, posts wait: Cloudy never falls back to Mumbai. For Instagram posts, the check 30 minutes before each post also fetches the media through the relay and warns you if it fails. Set up a free monitor for the server itself too:

1. Sign up at uptimerobot.com.
2. **New monitor → Port**, host `proxy.cloudy.vernatix.com`, port `443`, every 5 minutes, alerts to your email.

## Looking after it

- **Security updates** install themselves every day (`unattended-upgrades`). Some need a restart. About once a month, at a time with no posts due, sign in and run `reboot`. Everything is back within a minute.
- **The certificate** renews itself every two to three months, and the proxy and relay reload it on their own. To check that renewals work: `certbot renew --dry-run`.
- **To change the proxy password:** sign in, then run the line below. Then update `OUTBOUND_PROXY_URL` in both places Cloudy reads it.

  ```
  NEW="$(openssl rand -hex 24)"; printf '%s\n' "$NEW" | htpasswd -i -m /etc/squid/passwords cloudy; systemctl reload squid; echo "https://cloudy:$NEW@proxy.cloudy.vernatix.com:443"
  ```

- **What it logs:**
  - `/var/log/squid/access.log`: each tunnel's time, the site (for example `www.googleapis.com:443`) and the size. Because nginx passes connections on, it shows `127.0.0.1` instead of Cloudy's address.
  - `/var/log/nginx/cloudy-media.log`: each media download's time, Meta's address, the answer and the size, without the link.
  - Neither can see inside the encrypted traffic. Ubuntu rotates both logs on its own.
- **To stop paying:** first clear the three settings in Cloudy, or posts will wait for a server that no longer exists. Then delete the Linode in Akamai, and delete the `proxy.cloudy` and `media.cloudy` DNS records in hPanel (never the `cloudy` record).
