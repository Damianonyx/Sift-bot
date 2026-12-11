# Hosting Sift on a VPS

This guide runs @SiftAgentbot around the clock on a small Linux server
(VPS), together with the web workspace, so testers can use Telegram, the
web app, or both. The bot restarts by itself after a crash or a reboot.
Expect about 30 minutes, plus a small monthly server fee from the provider
you choose (check their current prices), plus your `siftagent.tech` domain.

One bot process does everything: it polls Telegram, runs discovery and
monitoring, and serves the web workspace and its `/api` on `127.0.0.1:3000`.
[Caddy](https://caddyserver.com/) sits in front of it, gets a free HTTPS
certificate, and is the only thing reachable from the internet besides SSH.

```
Telegram  <── long polling (outbound) ──  sift-bot  ──  SQLite (/var/lib/sift-bot)
Browser   ── https://app.siftagent.tech ──>  Caddy :443 ──> 127.0.0.1:3000 (sift-bot)
```

If you only want the Telegram bot, skip steps 5 and 9 and leave
`SIFT_WEB_ENABLED=false`; the server then needs no open ports except SSH.

## What you need

- A VPS provider account, for example Hetzner, DigitalOcean or Vultr.
- The `siftagent.tech` domain, where you can add DNS records. The web
  workspace lives at `app.siftagent.tech`.
- `TELEGRAM_BOT_TOKEN` from @BotFather. Telegram bot tokens do not
  expire; they stop working only if you revoke them.
- Your numeric Telegram user ID for `SIFT_ALLOWED_USER_IDS`. If you
  don't have it yet, leave it empty at first and send `/id` to the bot.

You do **not** need a GitHub token: both repositories are public, so the
server clones them over HTTPS. (If you make them private later, see
[Private repositories](#private-repositories).)

## 1. Create the server

- Image: **Ubuntu 24.04 LTS**.
- Size: the smallest plan (1 vCPU and 1 GB of RAM is plenty).
- Login: add your **SSH key** when you create it rather than using a
  password.

Note the server's public IPv4 address, then connect from your computer:

```sh
ssh root@YOUR_SERVER_IP
```

## 2. Update the server and turn on the firewall

```sh
apt update && apt upgrade -y
apt install -y git ufw unattended-upgrades
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
```

`unattended-upgrades` installs security updates automatically. Ports 80
and 443 are for Caddy (80 is needed to obtain and renew the certificate and
redirects to HTTPS). The bot's own port, 3000, stays closed: it listens on
`127.0.0.1` only.

## 3. Install Node.js 24

This uses NodeSource's official package repository:

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource_setup.sh
less nodesource_setup.sh        # optional: read the script before running it
bash nodesource_setup.sh
apt install -y nodejs
node --version                  # should print v24.x
command -v node                 # should print /usr/bin/node
command -v flock                # should print /usr/bin/flock (used for the runtime lock)
```

If `command -v node` prints a different path, change `ExecStart` in
`deploy/sift-bot.service` to match it in step 8.

## 4. Create a user for the bot and fetch the code

Run the bot as its own user, never as root:

```sh
adduser --disabled-password --gecos "" sift
sudo -iu sift
```

You are now the `sift` user. Clone **both** repositories side by side; the
bot serves the web app straight from `SiftAgent/dist/app`:

```sh
git clone https://github.com/Damianonyx/Sift-bot.git
git clone https://github.com/Damianonyx/SiftAgent.git
cd Sift-bot
npm ci
npm test                        # optional: all tests run offline
exit
```

You now have `/home/sift/Sift-bot` and `/home/sift/SiftAgent`, and you are
back to root.

## 5. Point your domain at the server and install Caddy

At your DNS provider, add a record for the subdomain:

| Type | Name | Value |
|---|---|---|
| `A` | `app` | `YOUR_SERVER_IP` |

If your server also has an IPv6 address, add an `AAAA` record for it too.
Check it from the server (it can take a few minutes to appear):

```sh
getent hosts app.siftagent.tech    # should print YOUR_SERVER_IP
```

Install Caddy from its official package repository, as root:

```sh
apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' -o /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy
```

Replace the default configuration:

```sh
cat > /etc/caddy/Caddyfile <<'EOF'
app.siftagent.tech {
    reverse_proxy 127.0.0.1:3000
}
EOF
systemctl reload caddy
```

That is the whole configuration. Caddy gets and renews the HTTPS
certificate itself, redirects HTTP to HTTPS, and passes the browser's
original `Host` header through unchanged, which Sift requires: it rejects
requests whose Host or Origin don't match `SIFT_WEB_ORIGIN`.

Don't add CORS headers, a second site that proxies `/api`, or
`X-Forwarded-*` rewriting; Sift ignores forwarding headers on purpose. If
you use Nginx instead of Caddy, you must add `proxy_set_header Host $host;`.

Until the bot runs (step 7), `https://app.siftagent.tech` answers with an
empty `502` page. That is expected.

## 6. Add your secrets and settings

```sh
sudo -iu sift
cd ~/Sift-bot
cp .env.example .env
chmod 600 .env
nano .env
```

Set at least these values (keep the other defaults from `.env.example`):

```dotenv
TELEGRAM_BOT_TOKEN=...               # from @BotFather
SIFT_ALLOWED_USER_IDS=               # your ID, once you have it from /id
SIFT_FREE_ONLY=true

SIFT_WEB_ENABLED=true
SIFT_WEB_ROOT=../SiftAgent/dist/app
SIFT_WEB_HOST=127.0.0.1
SIFT_WEB_PORT=3000
SIFT_WEB_ORIGIN=https://app.siftagent.tech
```

`SIFT_WEB_ORIGIN` must be exactly the address people type: `https://`, your
subdomain, no trailing slash, no path. Leave `SIFT_WEB_HOST` at `127.0.0.1`;
Caddy reaches it locally.

Leave `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` empty. With
`SIFT_FREE_ONLY=true` the bot refuses to start if a paid AI key or
`SIFT_AI_ENABLED=true` is set.

Save with Ctrl+O, Enter, then exit with Ctrl+X. `chmod 600` means only
the `sift` user can read the file. Never commit `.env`, paste it into chat,
or put secrets in the service file.

## 7. Do a test run

**Stop every other copy of the bot first**, such as a Codespace or your
own computer. Telegram allows only one polling process per bot; a second
one makes the bot stop with a `409` conflict.

Still as the `sift` user, in `~/Sift-bot`, run it with a throwaway
database so nothing from this test mixes with the real one:

```sh
SIFT_DATA_DIR=/tmp/sift-test node --env-file=.env src/index.js
```

You should see `Sift private test bot is running.` and
`Sift web workspace enabled.` Then, in Telegram:

1. If you haven't yet, send `/id`, put the number in
   `SIFT_ALLOWED_USER_IDS`, stop the bot with Ctrl+C and start it again.
2. Send `/status`; it should answer.
3. Send `/web`. Open the link it sends within five minutes. The workspace
   should open at `https://app.siftagent.tech/app/` and say it is connected.

Stop it with Ctrl+C, remove the test data and leave the `sift` user:

```sh
rm -rf /tmp/sift-test
exit
```

## 8. Install the service

As root:

```sh
cp /home/sift/Sift-bot/deploy/sift-bot.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now sift-bot
systemctl status sift-bot
```

The status should say `active (running)`. `enable` makes it start on
every boot, and the service restarts the bot 10 seconds after a crash.
Its saved data lives in `/var/lib/sift-bot`.

Watch the logs live (Ctrl+C to stop watching; the bot keeps running):

```sh
journalctl -u sift-bot -f
```

Then activate your agent in Telegram: `/start`, then `/describe` or
`/setup` to create criteria, approve them, and start discovery with
`/scan`. Approving rules does not start a scan; that is a separate step.
Send `/web` again to open the workspace; it shows the same agent.

## 9. Deploy the website's updated links

The website on Vercel serves only a signed-out copy of the app: Vercel
cannot run the bot, so that copy can never sign anyone in. The website's
"Open app" links in the `SiftAgent` repository point at
`https://app.siftagent.tech/app/`. Once this server answers there, merge
that change so Vercel redeploys the website. Do not put the bot token or
any `/api` proxy in Vercel.

## How testers use it

- **Telegram only:** they chat with @SiftAgentbot; alerts arrive there.
- **Web only:** they send `/web` once to get a sign-in link (Telegram is
  always how they sign in), then use the workspace. Sessions last up to
  eight hours.
- **Both:** the same rules, watchlist and alerts appear in both.

Add a tester by appending their ID to `SIFT_ALLOWED_USER_IDS` in `.env`,
then `systemctl restart sift-bot`. `/web logout` signs a tester out of every
browser.

## Everyday commands

| Task | Command (as root) |
|---|---|
| See if it is running | `systemctl status sift-bot` |
| Watch logs | `journalctl -u sift-bot -f` |
| Logs from the last hour | `journalctl -u sift-bot --since "1 hour ago"` |
| Restart (after editing `.env`) | `systemctl restart sift-bot` |
| Stop | `systemctl stop sift-bot` |
| Caddy status and logs | `systemctl status caddy`, `journalctl -u caddy -n 50` |

A restart signs everyone out of the web workspace; they send `/web` again.

## Updating to new code

After a pull request is merged into `main` in either repository:

```sh
sudo -iu sift bash -c 'cd ~/Sift-bot && git pull && npm ci && cd ~/SiftAgent && git pull'
systemctl restart sift-bot
journalctl -u sift-bot -n 20
```

If `deploy/sift-bot.service` itself changed, copy it again and run
`systemctl daemon-reload` before restarting. Back up the data first (see
below) before updates that change storage.

## Troubleshooting

| Log message or symptom | Cause and fix |
|---|---|
| `Telegram request failed (409).` | Another copy of the bot is polling. Stop the Codespace or other machine, then `systemctl restart sift-bot`. |
| `Another Sift process is using this data directory.` | A second copy is running on this server, such as a forgotten test run. Stop it, then restart the service. |
| `A Telegram webhook is already configured.` | A webhook deployment (for example the Cloudflare setup in PR #2) is registered. Only if nothing else should be serving the bot, remove it with the snippet below, then restart. |
| `Telegram request failed (401).` | The token is wrong or was revoked. Get the current one from @BotFather, update `.env`, restart. |
| `Set a valid TELEGRAM_BOT_TOKEN` or `SIFT_ALLOWED_USER_IDS must contain...` | Fix the value in `.env`; IDs are numbers separated by commas. Then restart. |
| `Free-only mode blocks paid AI.` | A paid AI key or `SIFT_AI_ENABLED=true` is set while `SIFT_FREE_ONLY=true`. Empty it in `.env` and restart. |
| `SIFT_WEB_ORIGIN requires HTTPS, except on localhost.` | Use `https://app.siftagent.tech`, not `http://`. |
| `/web` says the web workspace is not enabled | `SIFT_WEB_ENABLED=true` is missing from `.env`, or the bot wasn't restarted after setting it. |
| Browser shows `502` | Caddy is up but the bot isn't. Check `systemctl status sift-bot`. |
| Browser shows a certificate error, or Caddy logs mention ACME | DNS doesn't point at this server yet, or ports 80/443 are closed. Check `getent hosts app.siftagent.tech` and `ufw status`. |
| Workspace opens but says the backend is not connected | You opened the Vercel copy, or the link expired. Send `/web` again and open the new link within five minutes. |
| API requests fail with a host or origin error | `SIFT_WEB_ORIGIN` doesn't exactly match the address in the browser, or a proxy changed the `Host` header. |
| `start request repeated too quickly` / `failed` | The service gave up after 10 failed starts in 5 minutes. Fix the cause in the logs, then `systemctl reset-failed sift-bot && systemctl start sift-bot`. |
| `.env: not found` | The service runs from `/home/sift/Sift-bot`; create `.env` there (step 6). |

To remove a webhook without saving the token in your shell history:

```sh
read -rs TOKEN && curl -s "https://api.telegram.org/bot${TOKEN}/deleteWebhook"; unset TOKEN
```

Paste the token when the cursor waits (nothing is shown), then press
Enter. The reply should contain `"ok":true`.

## Saved data and backups

The service gives the bot one writable folder, `/var/lib/sift-bot`, and
sets `SIFT_DATA_DIR` to it (overriding any value in `.env`). It holds the
SQLite database with every tester's criteria, scans, monitors, alerts and
call history. Losing it loses all of that, so back it up.

Take a consistent backup (safe while the bot runs) as the `sift` user:

```sh
sudo -iu sift bash -c 'mkdir -p ~/backups && cd ~/Sift-bot && npm run storage -- backup /var/lib/sift-bot ~/backups/sift-$(date +%F-%H%M).sqlite'
```

Copying only the `.sqlite` file can miss recent data; use the command above.
Backups contain private user records and are not encrypted: keep them
private, and copy them off the server (or use your provider's snapshots).
See [storage recovery](telegram-build-milestones.md#storage-recovery) for
`inspect` and `restore`.

## Private repositories

If you make the repositories private later, give the server a read-only
**deploy key** for each one. GitHub allows a key on only one repository, so
create two (`ssh-keygen -t ed25519 -f ~/.ssh/sift_bot -N ""` and the same
for `~/.ssh/sift_agent`), add each public key under that repository's
**Settings → Deploy keys** with write access unchecked, and use SSH host
aliases in `~/.ssh/config` to pick the right key per repository.

## Security notes

- The bot runs as the unprivileged `sift` user. The service makes the
  rest of the system read-only to it.
- Only SSH (22) and Caddy (80, 443) are reachable. The bot listens on
  `127.0.0.1:3000` only.
- Secrets live only in `/home/sift/Sift-bot/.env`.
- Web sign-in links are single-use and expire after five minutes; sessions
  use HttpOnly, Secure, SameSite=Strict cookies and end on restart. See
  [web-workspace.md](web-workspace.md) for the full model.
