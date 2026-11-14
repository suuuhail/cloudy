# Connect Instagram (pasted token, your own Meta app with Unified login)

**Time:** about 25 minutes the first time.

**You need:**
- an Instagram account switched to **Professional** (Business or Creator);
- a Facebook login, to use Meta for Developers;
- Cloudy running at its https address, `https://cloudy.vernatix.com`. Instagram downloads your images and videos from Cloudy's own signed links at that address (`/m/…`), so **no tunnel is needed**. (Running Cloudy on your PC instead? See the last section.)

**How it works:** Meta now sets up new Instagram apps with **Unified login**, which needs a **business portfolio** to own the app. Your app stays in *development mode*, where it can publish only to accounts that have a role on it, such as your own. That needs no App Review and no business verification.

> Meta reorganises its dashboard often. If a label below differs slightly, look for the nearest equivalent. The steps are the same.

> Cloudy's Unified login support was built from Meta's documentation and has not been tried with a real token yet. If something here does not match what you see, tell the owner of the spec (`docs/spec/platforms/instagram.md`, §9 lists the open points).

---

## Step 1: Make your Instagram account professional

1. In the Instagram app: **Profile → ☰ → Settings and privacy → Account type and tools → Switch to professional account**.
2. Choose **Creator** or **Business**. Either works.

(Already professional? Skip this step.)

## Step 2: Create a Meta app

(Already have one? Skip to Step 3.)

1. Go to **https://developers.facebook.com** and sign in. If asked, register as a developer (accept the terms, verify your account).
2. **My Apps → Create app.**
3. Name it, e.g. `Cloudy (dev)`, and enter your contact email.
4. When asked for a **use case**, choose the Instagram one: **"Manage messaging & content on Instagram"**.
5. Finish creating the app. It starts in **Development** mode. Leave it there.

You create the app once. Every Instagram account you connect later uses this same app.

## Step 3: Give the app a business portfolio

1. Open **Use cases → Instagram API → Customize → API setup with Unified login**.
2. Meta says "Business portfolio selection is mandatory". Click **+ Business portfolio** and pick one you manage, or create one in your own name. (You can also do this under **App settings → Basic**.)
3. You do **not** need business verification. Meta only asks for it when an app serves accounts that have no role on it.

## Step 4: Create the login configuration

1. Still in **API setup with Unified login**, create a **configuration**.
2. **Permissions:** Cloudy needs only `instagram_basic` and `instagram_content_publish`. Meta's default adds a few more (messages, comments, ads); remove them under **Edit permissions** if Meta lets you, otherwise leave them.
3. **Token expiration:** pick the longest option offered (**never**, if it is there).
4. **Write down the expiration** shown in the configuration preview. Cloudy asks for it when you connect, so it can warn you before the token ends.

## Step 5: Add your Instagram account as a tester

1. In **Generate access tokens**, click **Add account** and invite your Instagram account as an **Instagram Tester**. (Or **App roles → Roles → Add People → Instagram Tester**.)
2. Accept the invitation on Instagram on the web: **https://www.instagram.com/accounts/manage_access/ → Tester invites → Accept** (also under **Settings → Website permissions → Apps and websites → Tester invites**).

## Step 6: Generate the access token

1. Back in **API setup with Unified login → Generate access tokens**, find your account in the list.
2. Click **Generate token** and complete the login.
3. **Copy the token now.** Meta shows it only once. Use the copy button; the token is long.

Treat this token like a password: anyone who has it can post to your account. Paste it only into Cloudy (Step 7) and, if you want a spare, your password manager. Don't put it in chats, emails or a repository.

## Step 7: Connect it in Cloudy

1. Go to **Channels → Connect a channel → Instagram** and click **I'm ready**.
2. Paste the token.
3. Under **How long does this token last?** choose **Never expires**, or **A number of days** and enter the days from Step 4.
4. Click **Connect**. Cloudy checks the token with Meta and shows your **@username**.

The channel card then shows:
- **token:** "does not expire", or a countdown that turns amber two weeks before the end and red three days before;
- **posts left today:** Cloudy reads the number from Instagram (Meta's pages mention 50 and 100 API posts per 24 hours).

Cloudy does not renew this token by itself. When it ends, generate a new one (Step 6) and use **Reconnect** on the channel card. Your scheduled posts stay.

## More than one Instagram account

Each account is its own channel, and all of them use the same Meta app. For each extra account:
1. Do Step 1 for it (professional account).
2. Add it as an **Instagram Tester** and accept the invite (Step 5).
3. Generate **its own** token (Step 6). A token for one account at a time.
4. Connect it in Cloudy (Step 7).

## If something goes wrong

| Message | What to do |
|---|---|
| "Business portfolio selection is mandatory" (in Meta) | Do Step 3. |
| "This token has no Instagram account" | Your account is not on the token. Do Step 5, then generate a new token (Step 6). |
| "This token covers several Instagram accounts" | Generate a token for one account at a time (Step 6). |
| "Switch this account to a professional account" | Do Step 1, then generate a new token (Step 6). |
| "The Meta app is missing a permission (instagram_content_publish)" | Check the configuration's permissions (Step 4), then generate a new token. |
| "Instagram access expired or was revoked" or "The Instagram token ran out" | Generate a new token (Step 6) and use **Reconnect** on the channel card. Removing the app from the business portfolio, or moving the Instagram account, also stops the token. |
| Post **blocked: media link not reachable** | Instagram could not download the file from Cloudy. Open `https://cloudy.vernatix.com/api/healthz` to check the site is up, and check that the `MEDIA_PUBLIC_URL` variable is **not set** in hPanel. The post continues automatically if it is still within its lateness window. |
| "Daily Instagram publishing limit reached" | Wait for the 24-hour window. Posts wait and publish when allowed (unless they pass their lateness limit). |
| Can't find "Instagram Tester" | Make sure the app has the Instagram use case (Step 2). In some layouts, the tester role sits under **App roles → Roles → Instagram Testers**. |

## Later: going public

When your company is registered and you want other people's accounts, you'll:
1. complete Meta **business verification**;
2. switch the paste to **Facebook Login for Business** (the sign-in behind Unified login), so accounts connect with one click;
3. submit **App Review** for `instagram_content_publish`.

Until then, only accounts with a role on your app can be connected.

## Running Cloudy on your PC instead

Your PC is not reachable from the internet, so Instagram cannot download media from it. Follow [public-media-tunnel.md](public-media-tunnel.md) to give Cloudy's media listener a public address, then check **Settings → Media publishing → Test public access**. On Hostinger none of this applies.
