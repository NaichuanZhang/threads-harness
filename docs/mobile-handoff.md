# Mobile browser and desktop handoff

Threads Harness can deliver a file in Discord and operate its own headless
Chromium browser. Tasks that need an installed, signed-in desktop app require
an authorized session on the computer running that app.

## Discord on iPhone

Keep the file attached to the originating private Discord conversation. Open
that conversation in the iOS app and save the attachment to Files for use in
another app. Keep the message link handy so it is easy to find the attachment
again. A Discord message link requires access to the conversation, and a copied
attachment CDN URL may expire.

When a website requires sign-in, a deployment with `BROWSER_ENABLED=1`, Chromium
and a reachable `BROWSER_VIEW_URL` can offer the browser's **Live view**. Open it
from the Discord message and use **Take control**, then **Hand back** to resume
with the agent in the same browser. The URL must be reachable from the phone;
`localhost` on the phone does not reach the bot host. Keep the viewer link
private because it grants control while valid. The current canvas forwards
mouse and keyboard input. Confirm touch, software keyboard and sign-in on an
actual iPhone before relying on this workflow. A browser handoff does not open
an app on a separate computer or transfer the desktop app's sign-in.

## Continue on a Mac through ChatGPT

If the Mac is already paired, select it in **Codex** (or **Remote**) in the
ChatGPT iOS app. Attach the file to the Mac-hosted task or put it in a folder
that host can read. Give the task the exact destination and action, such as
opening an existing chat in a desktop app, uploading a video, and checking
that it arrived. Enable Computer Use and approve access to the app when
prompted. Threads Harness does not start or steer the paired session from
Discord. OpenAI documents [Remote connections](https://learn.chatgpt.com/docs/remote-connections)
and [Computer Use](https://learn.chatgpt.com/docs/computer-use).

For Muse specifically, Meta documents [Custom Connectors](https://www.meta.com/en-gb/help/superintelligence/1687253048996149/)
but does not identify a built-in Discord connector in that documentation. A
Discord connector would need separate authorization and a verified way to
submit a file to the intended Muse chat or Space. A shared Space's published web
copy can have separate saved entries. Use the intended private Space for
handoff when the task calls for it. See [Muse Spaces](https://www.meta.com/help/superintelligence/2074655449783957/).

## Release checks

Use a synthetic MP4 and a test Discord conversation. Record each result against
the iOS and Discord versions tested.

1. In Discord on iPhone, open the bot's reply, play the MP4 and save the original
   attachment to Files. Test reopening it from the original message.
2. In a browser-enabled test deployment, open **Live view** from Discord on
   iPhone. Test tapping, scrolling, software keyboard input, and handing back
   control. Confirm the agent can continue in the same browser session.
3. In ChatGPT on iPhone, select a paired Mac. Confirm it can access the file,
   use the destination app with permission, and verify the upload in the
   intended chat or Space. Record whether the destination offers both the
   expected upload control and a submission receipt.

A successful Discord attachment upload on the server does not establish
playback or saving on iOS, and a successful local web test does not establish
access to an authenticated desktop app.
