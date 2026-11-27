# Connect a Facebook Page (pasted token, your own Meta app)

**Time:** about 10 minutes the first time.

**You need:**
- a **Facebook Page** that you manage (Meta's API posts as a Page; it cannot post to a personal profile);
- your Meta app (the same one Instagram uses), with your Facebook account as its admin;
- Cloudy running at its https address, `https://cloudy.vernatix.com`. Facebook downloads your photos and reels from Cloudy's own signed links (`/m/…`), as Instagram does.

**How it works:** you make a token in Meta's **Graph API Explorer**, make it long-lived, and paste it into Cloudy. Cloudy lists the Pages it can post to, you pick one, and Cloudy keeps **only that Page's token** (a Page token made from a long-lived token does not run out). Your app stays in *development mode*; that works for Pages of people who have a role on the app, such as you.

> Meta reorganises its dashboard often. If a label below differs slightly, look for the nearest equivalent.

> Cloudy's Facebook support was built from Meta's documentation and has not been tried with a real token yet. If something here does not match what you see, tell the owner of the spec (`docs/spec/platforms/facebook.md`, §9 lists the open points).

---

## Step 1: Give your Meta app the Page permissions

1. Go to **https://developers.facebook.com/apps**, open your app (the one you use for Instagram).
2. **Use cases → Add use cases**, and add the one for managing a Page (Meta calls it **"Manage everything on your Page"**). If it is already there, open it.
3. In that use case, make sure these permissions are added (**Customize → Permissions**): `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `pages_read_user_content`.
4. Leave the app in **Development** mode. No App Review is needed for your own Page.

## Step 2: Make a token in Graph API Explorer

1. Open **https://developers.facebook.com/tools/explorer**.
2. **Meta App:** pick your app.
3. **User or Page:** choose **User Token**.
4. **Permissions:** add `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` and `pages_read_user_content`.
5. Click **Generate Access Token**. Facebook asks which Pages the app may use: **tick your Page** (or several), then allow.

This token lasts only an hour or two. Do not paste it yet.

## Step 3: Make it long-lived

1. Click the blue **ⓘ** next to the token, then **Open in Access Token Tool** (or go to **https://developers.facebook.com/tools/debug/accesstoken** and paste the token there).
2. At the bottom, click **Extend Access Token** and confirm with your Facebook password if asked.
3. **Copy the new long-lived token** Meta shows (it is different from the first one).

## Step 4: Paste it into Cloudy

1. In Cloudy: **Channels → Connect a channel → Facebook → I'm ready**.
2. Paste the long-lived token and click **Connect**.
3. If the token covers several Pages, Cloudy asks which one. Pick it and click **Connect this Page**. To connect another of them, paste the same token again and pick the other Page.
4. Cloudy shows **Connected** with the Page name and when the token runs out (normally **Never**).

If Cloudy says the token "runs out within hours", you pasted the short one: do Step 3 again.

## Posting

In Launch pad, tick the Facebook Page and choose a **post type**:
- **Text**: words only;
- **Photo**: one JPEG, PNG or GIF up to 10 MB, with optional alt text;
- **Reel**: one vertical video, **3 to 90 seconds**, at least 540 × 960 and 24 fps (your 1080 × 1920 clips are fine), with an optional title.

Cloudy limits Facebook text to 2,200 characters, the same as Instagram, so one caption fits both. A reel uploads 20 minutes before its time and goes live at its time. Facebook allows 30 posts per Page per rolling 24 hours through the API.

## When something goes wrong

- **"Facebook access expired or was revoked"**: you changed your Facebook password, or Meta ended the token. Make a new long-lived token (Steps 2 and 3) and use **Reconnect** on the channel.
- **"Your Facebook account no longer has a role on this Page"**: someone removed you from the Page. Get the role back, then reconnect.
- **"The Meta app is missing a Page permission"**: add the permissions of Step 1, then make a new token.
- **"Facebook could not download the video"**: Cloudy's media link was not reachable from the internet. Check **Settings → System**.
