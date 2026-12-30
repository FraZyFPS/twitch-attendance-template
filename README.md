# Twitch stream check-ins

A dashboard and chat bot that tracks which viewers check in to your Twitch stream using channel points.

- **Daily check-in**: each viewer counts once per stream.
- **First check-in**: one winner per stream, who is also checked in.
- **Leaderboard**: a chat command shows the top 3 and the asker's own place.
- **Custom chat messages** after each check-in.
- **Live or Offline** status from your channel. A new list starts each time you go live.
- **Backups**: download, upload, or automatic copies to GitHub.

## What you need

- A Twitch Affiliate or Partner account (required for channel points).
- A Railway service running this app, with a public domain and a volume (for example mounted at `/data`).

## Setup

### 1. Create the rewards in Twitch

In Creator Dashboard, go to **Viewer Rewards**, then **Channel Points**, and add two rewards:

| Reward | Default name | Recommended limit |
| --- | --- | --- |
| Daily check-in | `check-in` | 1 per viewer per stream |
| First check-in | `check in first` | 1 per stream |

Without the limits the app still counts correctly, but viewers can spend points on a claim that doesn't count.

You can use other names: enter them under **Configuration** on the dashboard.

### 2. Register a Twitch app

At https://dev.twitch.tv/console/apps, register an application with this OAuth redirect URL:

```
https://<your-domain>/auth/callback
```

Copy the Client ID and create a Client Secret.

### 3. Set the variables

| Variable | Value |
| --- | --- |
| `TWITCH_CHANNEL` | Your channel name, as in `twitch.tv/<name>` |
| `TWITCH_CLIENT_ID` | From your Twitch app |
| `TWITCH_CLIENT_SECRET` | From your Twitch app. Keep it private |
| `ADMIN_PASSWORD` | A long password. The template may generate one for you |

Deploy after changing variables.

### 4. Connect

Open your domain, click **Connect Twitch**, and sign in as the channel owner. Other accounts are refused.
The button turns green and says **Connected**.

When the dashboard asks for a password, type any username and your `ADMIN_PASSWORD`.

## Using the dashboard

Under **Configuration** you can change:

- Both reward names.
- The leaderboard command (default `!leaderboard`).
- The chat message for each kind of check-in. Leave it blank to post nothing.

Messages can use these placeholders:

| Placeholder | Meaning |
| --- | --- |
| `{user}` | Viewer's name |
| `{amount}` | Streams they have checked in to |
| `{streak}` | Streams in a row |
| `{firsts}` | Times they were first |

Example: `{user} checked in, they now have {amount} coins.`

Chat messages and leaderboard replies are posted from your own account.
Each viewer can use the leaderboard command once every 30 seconds.

**Reset** clears all check-ins, totals, streaks and firsts. Settings and your Twitch login are kept.

## Privacy

**The dashboard is public.** Anyone with the link can see viewer names, Twitch user IDs, check-in times,
totals, reward names and chat messages. Changing, downloading, uploading and resetting data need the password.

## Keeping your data

The volume keeps data across redeploys. **Download backup** and **Upload backup** copy it by hand.

For automatic GitHub backups, add:

| Variable | Value |
| --- | --- |
| `GITHUB_BACKUP_REPO` | `owner/name` of a **private** repository you own, with at least a README |
| `GITHUB_TOKEN` | Fine-grained token for that repository with Contents read and write |
| `GITHUB_BACKUP_BRANCH` | Optional. Default `attendance-data` |

Data is restored automatically if the app starts with none.

## Good to know

- Redemptions made while the app is redeploying or down are not replayed by Twitch.
- Redemptions made while you're offline count toward the last stream.
- Run one replica only.

## Running locally

Needs Node 22 or newer. There are no dependencies to install.

```
npm test
node --env-file=.env server.js
```

Copy `.env.example` to `.env` first. Your Twitch app also needs `http://localhost:8080/auth/callback` as a redirect URL.

## License

[Mozilla Public License 2.0](LICENSE)
