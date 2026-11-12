# Connect YouTube (your own Google Cloud app)

**Time:** about 15 minutes the first time.

**You need:**
- a Google account that owns (or manages) the YouTube channel;
- optionally, a phone-verified channel (https://www.youtube.com/verify), which allows videos longer than 15 minutes.

**Why your own app:** until your company is registered and Google verifies your app, you use your own Google Cloud project. It can upload to your own channel. You'll see an "unverified app" warning when you connect, which is expected and safe, because it's your app.

---

## Step 1: Create a Google Cloud project

1. Go to **https://console.cloud.google.com** and sign in with the account that owns the channel.
2. Open the project picker (top bar) → **New project** → name it `CloudClipp` → **Create**, then select it.

## Step 2: Enable the YouTube Data API

**APIs & Services → Library**, search **YouTube Data API v3**, then **Enable**.

## Step 3: Set up the consent screen

1. **Google Auth Platform** (also called **OAuth consent screen**) → **Get started**:
   - App name: `CloudClipp`; user support email: yours;
   - Audience: **External**;
   - Contact email: yours, then **Create**.
2. **Data access → Add or remove scopes**. Add these two, then **Save**:
   - `https://www.googleapis.com/auth/youtube.upload`
   - `https://www.googleapis.com/auth/youtube.readonly`
3. **Audience:**
   - While the app is in **Testing**, add your own Google account under **Test users**.
   - **Recommended:** click **Publish app** to move it to **In production**.
     - **Why:** in Testing, Google expires the connection **every 7 days** and you'd have to reconnect weekly.
     - **What you'll see:** in production without verification, the consent screen warns "Google hasn't verified this app". Choose **Advanced → Go to CloudClipp (unsafe)**.
     - **Is it allowed:** yes, for your own use (up to 100 users).

## Step 4: Create the OAuth client

1. **Google Auth Platform → Clients → Create client.**
2. Application type: **Web application**; name: `CloudClipp local`.
3. **Authorized redirect URIs.** Add both:
   - `http://localhost:5173/api/connect/youtube/callback` (while developing, with `npm run dev`)
   - `http://localhost:8787/api/connect/youtube/callback` (when running the built app)
4. **Create.** Copy the **Client ID** and **Client secret**, or download the JSON. Newer consoles show the secret only once.

## Step 5: Enter the app in CloudClipp

1. **Settings → Platform apps → YouTube.**
2. Paste the **Client ID** and **Client secret**, then **Save**.
   - The secret is stored encrypted and never shown again; the screen shows "•••• saved".
   - The page also shows both redirect URIs with copy buttons, so you can double-check Step 4.

## Step 6: Connect your channel

1. **Channels → Connect a channel → YouTube → Continue with Google.**
2. Pick the Google account. If it manages several channels or Brand Accounts, pick the **channel** you want.
3. You'll see "Google hasn't verified this app" → **Advanced → Go to CloudClipp (unsafe)** → **Continue**/**Allow**.
4. You're sent back to CloudClipp, and the channel card appears with your channel name and the uploads left today.

## How scheduling works on YouTube

- **Public + scheduled:** CloudClipp uploads the video about an hour early as *private*, with YouTube's own "publish at" time. **YouTube makes it public at exactly the scheduled minute, even if your PC is off by then.** CloudClipp checks afterwards and marks it published.
- **Unlisted or private + scheduled, or "Post now":** CloudClipp uploads at the scheduled time. Your PC and CloudClipp must be running then.
- **Shorts:** videos of 3 minutes or less in vertical or square format appear as Shorts automatically. CloudClipp warns above 2:55, because videos close to 3:00 can end up as regular videos.

## Limits to know

- **Uploads:** 100 per day per Google Cloud project, shared by every channel you connect through this project. The channel card shows what's left.
- **Text:** titles up to 100 characters, descriptions up to 5,000 bytes, and **no `<` or `>` characters** in either.
- **"Made for kids":** you must answer it on every video (a legal requirement). CloudClipp won't pre-select it.

## If something goes wrong

| Symptom | Fix |
|---|---|
| `redirect_uri_mismatch` on Google's page | The redirect URI in Step 4 must match exactly, including `http`, the port and the path. Add the one shown in **Settings → Platform apps**. |
| "Google revoked access (or the 7-day Testing limit passed)" | Do Step 3's **Publish app**, then **Reconnect** on the channel card. |
| "YouTube API daily quota used up" / "upload limit" | Wait for the daily reset (midnight Pacific time). Posts wait and retry while still within their lateness window. |
| "Access blocked: CloudClipp has not completed the Google verification process" | You're in Testing and your account isn't a test user. Add it under **Audience → Test users**, or publish the app (Step 3). |
| Uploaded video stays private after its scheduled time | Open the delivery: CloudClipp marks it **needs review** and shows YouTube's status. Unverified projects used to be forced private; Google lifted this on 2026-11-02. If you still see it, verify your channel. |

## Later: going public

When your company is registered, you'll:
1. submit the app for Google OAuth verification;
2. request a YouTube API quota extension;
3. let customers connect their channels through your verified app.
