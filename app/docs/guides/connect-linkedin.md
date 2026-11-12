# Connect LinkedIn

Cloudy posts to your **personal LinkedIn profile** through an app you create yourself. Company pages are not supported: LinkedIn only opens that access to registered organisations.

You need about 10 minutes. Nothing here needs a review by LinkedIn.

## Before you start

- A LinkedIn account.
- Cloudy running at an `https` address. LinkedIn's rules say a redirect URL must be `https`, so signing in may not work from `http://localhost`.

## Step 1: Create a LinkedIn app

1. Open the [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps) and choose **Create app**.
2. Give it a name (for example "Cloudy") and a logo.
3. If LinkedIn asks for a **LinkedIn Page**, pick one you manage or create a small one. It only names the app's owner; Cloudy does not post to it.
4. Accept the terms and create the app.

## Step 2: Add the two products

On the app's **Products** tab, request both. They are granted at once:

| Product | What it allows |
|---|---|
| **Share on LinkedIn** | Posting for you (`w_member_social`) |
| **Sign In with LinkedIn using OpenID Connect** | Telling Cloudy which account signed in (`openid`, `profile`) |

## Step 3: Add the redirect URL

1. In Cloudy, open **Settings → Platform apps → LinkedIn**. Copy the redirect URL shown there. It ends in `/api/connect/linkedin/callback`.
2. In the LinkedIn app, open the **Auth** tab. Under **Authorized redirect URLs for your app**, add that URL exactly.

## Step 4: Give Cloudy the client ID and secret

1. On the LinkedIn app's **Auth** tab, copy the **Client ID** and the **Primary Client Secret**.
2. In Cloudy, paste both into **Settings → Platform apps → LinkedIn** and save. The secret is stored encrypted and is never shown again.

## Step 5: Connect your account

1. In Cloudy, open **Channels → Connect a channel → LinkedIn**.
2. Press **Continue with LinkedIn**, sign in, and allow the app.
3. You come back to Channels with your profile connected.

**More than one LinkedIn account:** sign out of LinkedIn in your browser, sign in as the other account, and connect again. Each account becomes its own channel. They all use the same LinkedIn app.

## What to expect

- **Reconnect every 60 days.** LinkedIn ends an app's permission after 60 days and offers no automatic renewal for apps like this. The channel card counts down and turns to "expiring" two weeks before. Reconnecting is Step 5 again; your scheduled posts are kept.
- **Post types:** text, one image, 2 to 20 images, or one video (MP4, 3 seconds to 30 minutes, up to 500 MB).
- **Every post needs text**, up to 3,000 characters.
- **Links** in the text stay plain links. LinkedIn does not build a preview card for posts made this way.
- **No double-check after posting.** LinkedIn does not let apps like this read your posts, so Cloudy cannot confirm a post is visible. If a post's result is ever unclear, Cloudy asks you to look at your profile and say whether it is there. It never posts a second time on its own.

## If something goes wrong

| Message | What to do |
|---|---|
| "The redirect URL is not registered…" | Repeat Step 3. The URL must match exactly, including `https` |
| "LinkedIn refused the client ID or secret" | Copy both again in Step 4 |
| "This sign-in does not allow posting" | Add **Share on LinkedIn** in Step 2, then connect again |
| "LinkedIn did not say who signed in" | Add **Sign In with LinkedIn using OpenID Connect** in Step 2, then connect again |
| "LinkedIn retired the API version…" | Set `LINKEDIN_API_VERSION` to a current version (for example the current year and month, `YYYYMM`) and restart |
