# Connect Instagram (manual token, your own Meta app)

**Time:** about 20 minutes the first time.

**You need:**
- an Instagram account switched to **Professional** (Business or Creator);
- a Facebook login, to use Meta for Developers;
- the media tunnel from [public-media-tunnel.md](public-media-tunnel.md). Instagram downloads your images and videos from a public link, so the tunnel must be running whenever a post is due.

**Why manual:** until your company is registered and Meta approves your app, the app stays in *development mode*. In that mode it can publish only to accounts that have a role on the app, such as your own. That's all we need for now, and it needs no App Review or business verification.

> Meta reorganises its dashboard often. If a label below differs slightly, look for the nearest equivalent. The steps are the same.

---

## Step 1: Make your Instagram account professional

1. In the Instagram app: **Profile → ☰ → Settings and privacy → Account type and tools → Switch to professional account**.
2. Choose **Creator** or **Business**. Either works.

(Already professional? Skip this step.)

## Step 2: Create a Meta app

1. Go to **https://developers.facebook.com** and sign in. If asked, register as a developer (accept the terms, verify your account).
2. **My Apps → Create app.**
3. Name it, e.g. `CloudClipp (dev)`, and enter your contact email.
4. When asked for a **use case**, choose the Instagram one: **"Manage messaging & content on Instagram"**.
5. If asked about a business portfolio, choose **"I don't want to connect a business portfolio yet"**.
6. Finish creating the app. It starts in **Development** mode. Leave it there.

## Step 3: Add the publishing permission

1. In the app dashboard, open **Use cases → (the Instagram use case) → Customize** (or **"API setup with Instagram business login"**).
2. Under **Permissions**, make sure these two are added:
   - `instagram_business_basic`
   - `instagram_business_content_publish`
3. Add them if they're missing. In development mode this needs no review.

## Step 4: Add your Instagram account as a tester

1. **App roles → Roles → Add People → Instagram Tester**, then type your Instagram username and submit.
2. Accept the invitation, from either:
   - Instagram on the web: **https://www.instagram.com/accounts/manage_access/ → Tester invites → Accept**, or
   - the app: **Settings → Website permissions / Apps and websites → Tester invites**.

## Step 5: Generate the access token

1. Back in the Instagram use case: **API setup with Instagram business login → 1. Generate access tokens → Add account**.
2. Log in to Instagram in the pop-up and allow access.
3. Your account appears in the list. Click **Generate token**.
4. **Copy the token now.** Meta shows it only once. It is long-lived (about **60 days**).

Treat this token like a password: anyone who has it can post to your account. Don't paste it into chats or commit it anywhere.

## Step 6: Connect it in CloudClipp

1. Make sure the media tunnel is running and `MEDIA_PUBLIC_URL` is set ([public-media-tunnel.md](public-media-tunnel.md)). Check it under **Settings → Media publishing → Test public access**.
2. Go to **Channels → Connect a channel → Instagram**.
3. Paste the token and click **Connect**.
4. CloudClipp checks the token with Instagram and shows your **@username** and account type. Confirm.

The channel card then shows:
- **token expiry:** CloudClipp refreshes the token automatically, starting 24 hours after you connect;
- **posts left today:** Instagram allows about 50 API posts per rolling 24 hours, and CloudClipp reads the exact number from Instagram.

## If something goes wrong

| Symptom | Fix |
|---|---|
| "Switch this account to a professional account" | Do Step 1, then generate a new token (Step 5). |
| "Instagram access expired or was revoked" | The token expired (more than 60 days without a successful refresh), you changed your password, or you removed the app. Repeat Step 5 and use **Reconnect** on the channel card. |
| "The Meta app is missing a permission" | Repeat Step 3, then generate a new token. |
| Post **blocked: media link not reachable** | The tunnel isn't running, or `MEDIA_PUBLIC_URL` is wrong. Start the tunnel; the post continues automatically if it is still within its lateness window. |
| "Daily Instagram publishing limit reached" | Wait for the 24-hour window. Posts wait in `retry_wait` and publish when allowed (unless they pass their lateness limit). |
| Can't find "Instagram Tester" | Make sure you picked the Instagram use case in Step 2. In some layouts, the tester role sits under **App roles → Roles → Instagram Testers**. |

## Later: going public

When your company is registered, you'll:
1. complete Meta **business verification**;
2. switch to **Instagram login (OAuth)** so clients can connect their own accounts;
3. submit **App Review** for `instagram_business_content_publish`.

Until then, only accounts with a role on your app can be connected.
