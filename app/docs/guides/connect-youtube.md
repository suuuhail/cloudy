# Connect YouTube (your own Google Cloud app)

**Time:** about 15 minutes the first time.

**You need:**
- a Google account that owns (or manages) the YouTube channel;
- Cloudy running at its https address, `https://cloudy.vernatix.com`;
- optionally, a phone-verified channel (https://www.youtube.com/verify), which allows videos longer than 15 minutes.

**Why your own app:** until your company is registered and Google verifies your app, you use your own Google Cloud project. It can upload to your own channel. You'll see an "unverified app" warning when you connect, which is expected and safe, because it's your app.

---

## Step 1: Create a Google Cloud project

1. Go to **https://console.cloud.google.com** and sign in with the account that owns the channel.
2. Open the project picker (top bar) → **New project** → name it `Cloudy` → **Create**, then select it.

## Step 2: Enable the YouTube Data API

**APIs & Services → Library**, search **YouTube Data API v3**, then **Enable**.

## Step 3: Set up the consent screen

1. **Google Auth Platform** (also called **OAuth consent screen**) → **Get started**:
   - App name: `Cloudy`; user support email: yours;
   - Audience: **External**;
   - Contact email: yours, then **Create**.
2. **Data access → Add or remove scopes**. Add these three, then **Save**:
   - `https://www.googleapis.com/auth/youtube.upload`
   - `https://www.googleapis.com/auth/youtube.readonly`
   - `https://www.googleapis.com/auth/youtube.force-ssl` (lets Cloudy delete a video it uploaded early when you unschedule or cancel the post; see "How scheduling works on YouTube")
3. **Audience:**
   - While the app is in **Testing**, add your own Google account under **Test users**.
   - **Recommended:** click **Publish app** to move it to **In production**.
     - **Why:** in Testing, Google expires the connection **every 7 days** and you'd have to reconnect weekly.
     - **What you'll see:** in production without verification, the consent screen warns "Google hasn't verified this app". Choose **Advanced → Go to Cloudy (unsafe)**.
     - **Is it allowed:** yes, for your own use (up to 100 users).

## Step 4: Create the OAuth client

1. **Google Auth Platform → Clients → Create client.**
2. Application type: **Web application**; name: `Cloudy`.
3. **Authorized redirect URIs.** Add this one:
   - `https://cloudy.vernatix.com/api/connect/youtube/callback`

   It must match exactly: `https`, the host, and the path. (Running Cloudy on your PC as well? See the last section for the two extra addresses.)
4. **Create.** Copy the **Client ID** and **Client secret**, or download the JSON. Newer consoles show the secret only once.

## Step 5: Enter the app in Cloudy

1. **Settings → Platform apps → YouTube.**
2. Paste the **Client ID** and **Client secret**, then **Save**.
   - The secret is stored encrypted and never shown again; the screen shows "•••• saved".
   - The page also shows the redirect URI Cloudy expects, with a copy button, so you can double-check Step 4.

## Step 6: Connect your channel

1. **Channels → Connect a channel → YouTube → Continue with Google.**
2. Pick the Google account. If it manages several channels or Brand Accounts, pick the **channel** you want.
3. You'll see "Google hasn't verified this app" → **Advanced → Go to Cloudy (unsafe)** → **Continue**/**Allow**.
4. You're sent back to Cloudy, and the channel card appears with your channel name and the uploads left today.

## More than one channel

Each channel is its own channel card, and all of them use the same Google app from Steps 1 to 5. Repeat Step 6 and pick a different channel (or a different Google account) each time. You do not need to repeat Steps 1 to 5.

## How scheduling works on YouTube

- **Public + scheduled:** Cloudy uploads the video about an hour early as *private*, with YouTube's own "publish at" time. **YouTube makes it public at exactly the scheduled minute, even if Cloudy is down by then.** Cloudy checks afterwards and marks it published.
- **Changing your mind after the early upload:** **Unschedule** or **Cancel** still works until 5 minutes before the post time. Cloudy deletes the private video from YouTube first (it never deletes a video that is already public), then moves the post to drafts or cancels it. This needs the `youtube.force-ssl` permission from Step 3: a channel connected before 2026-11-26 must be **reconnected once** (Channels → the channel card → Reconnect). If Cloudy can't take the video back, it tells you at once that the video will still go public at its time.
- **Unlisted or private + scheduled, or "Post now":** Cloudy uploads at the scheduled time. Cloudy's publisher (the every-minute cron job on Hostinger) must be running then.
- **Shorts:** videos of 3 minutes or less in vertical or square format appear as Shorts automatically. Cloudy warns above 2:55, because videos close to 3:00 can end up as regular videos.

## Limits to know

- **Uploads:** 100 per day per Google Cloud project, shared by every channel you connect through this project. The channel card shows what's left.
- **Text:** titles up to 100 characters, descriptions up to 5,000 bytes, and **no `<` or `>` characters** in either.
- **"Made for kids":** you must answer it on every video (a legal requirement). Cloudy won't pre-select it.

## If something goes wrong

| Symptom | Fix |
|---|---|
| `redirect_uri_mismatch` on Google's page | The redirect URI in Step 4 must match exactly, including `https`, the host and the path: `https://cloudy.vernatix.com/api/connect/youtube/callback`. Add the one shown in **Settings → Platform apps**. It is built from the `APP_URL` variable in hPanel, so that must be exactly `https://cloudy.vernatix.com`. |
| "Google revoked access (or the 7-day Testing limit passed)" | Do Step 3's **Publish app**, then **Reconnect** on the channel card. |
| "YouTube API daily quota used up" / "upload limit" | Wait for the daily reset (midnight Pacific time). Posts wait and retry while still within their lateness window. |
| "Access blocked: Cloudy has not completed the Google verification process" | You're in Testing and your account isn't a test user. Add it under **Audience → Test users**, or publish the app (Step 3). |
| "Couldn't take it back from YouTube: reconnect this YouTube channel" | Add the third scope in Step 3 if it is missing, then **Reconnect** the channel and allow everything Google asks for. Then press Unschedule or Cancel again (until 5 minutes before the post time). |
| Uploaded video stays private after its scheduled time | Open the delivery: Cloudy marks it **needs review** and shows YouTube's status. Unverified projects used to be forced private; Google lifted this on 2026-11-02. If you still see it, verify your channel. |

## Later: going public

When your company is registered, you'll:
1. submit the app for Google OAuth verification;
2. request a YouTube API quota extension;
3. let customers connect their channels through your verified app.

## Running Cloudy on your PC as well

To connect from a copy of Cloudy on your PC, add these two redirect URIs to the same OAuth client in Step 4 (Google allows `http` for `localhost` only):
- `http://localhost:5173/api/connect/youtube/callback` (with `npm run dev`)
- `http://localhost:8787/api/connect/youtube/callback` (with the built app)

A channel connected on the PC is separate from one connected on Hostinger. Connect it again at `https://cloudy.vernatix.com` for the hosted app.
