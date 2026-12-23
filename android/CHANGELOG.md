# Buraq for Android changelog

## 1.0.0-rc.40

- Security: a web page can now only open receiving links of this service in the app. Before, it could also hand the app a nearby code or a link to another server, and the app would look it up without asking.

## 1.0.0-rc.39

- Security: Open now goes by a received file's name, not by the type its sender claimed. An app package named `photo.jpg` could bring up the installer before.
- Received app packages open from the system's Downloads, so Buraq's own permission to install updates is never used for a file someone sent you.
- Security: a received file can no longer be saved under a hidden name. It gets a `_` in front.
- Security: a backup of your links now needs a passphrase of at least 8 characters, as on the web. Before, 4 were enough. Older backups still open.

## 1.0.0-rc.37

- Downloads now resume after a lost connection or an app restart when you open the link again. Before, a failed download started over from the beginning.
- Upload progress is now safe on disk before each piece is sent, so an upload can also resume after a power cut. An upload that breaks inside the app now ends with an error instead of hanging.
- When an upload stops because its link ended or its files changed, the app now says so properly and cleans up after it.
- Nearby sends keep working on a busy or hostile network: connections from strangers can no longer take the places of real receivers.
- Cancelling now works at once while the app waits to try the server again.
- Transfers now fit how much memory the phone has, so smaller phones stay responsive and larger ones go faster.

## 1.0.0-rc.36

- A new design on every screen, in light and dark. Your files fold into an envelope, cross over as the upload progresses and fly off as your link. Receiving lets you break the seal and unfold them.
- Nearby now sits right beside By link when you send, and the first screen says it works without internet.
- Your links open at once, even without a connection, and are then checked for changes.
- Opening the app without a connection keeps showing you as signed in, and says Nearby still works.
- New inbox deliveries arrive as sealed envelopes, and one set of text sizes makes every screen easier to read.
- Sharing a link no longer lists Buraq itself or leaves an extra share window behind, tips wait until the screen is still, and a new 12 hour link says 12h.
- With animations turned off in Android, the app goes straight to the result.

## 1.0.0-rc.35

- Interrupted uploads have their own list on the Send screen with Resume and Close, and closing a link asks first.
- The share sheet keeps its transfer when the phone rotates, follows the light or dark theme while open, and says so when another app shares something it can’t read.
- The QR scanner has a light for dark rooms, keeps looking when it sees a code that isn’t from Buraq, and lets go of the camera as soon as it closes.
- Long transfers stay awake for their whole length, finish cleanly on Android 15, and no longer crash when a very small upload ends at once.
- The Inbox shows when it is loading or could not refresh, and being offline no longer signs you out on screen.
- Errors are in plain words, upload speeds hold steady, and Nearby codes break between words so they are easier to read out.

## 1.0.0-rc.34

- Slow uploads no longer get cut off and restarted at 45 seconds per piece. A piece that keeps moving is allowed to finish, while a stalled upload is still stopped and retried.

## 1.0.0-rc.32

- Interrupted uploads now appear as resumable items so you can continue from where they stopped or close them cleanly, and unknown-length shared files stage safely without hitting small size caps.
- Verified downloads stay safely staged until Android confirms saving them to Downloads, letting you retry saving after freeing space or restarting the app without using another download.
- Nearby Wi-Fi sharing now offers its own scannable QR pass separate from internet links, and active transfers show individual foreground progress and ask before another incoming link interrupts them.
- Fixed race conditions across upload cancellation, human verification prompts, saved-link refreshes, sign-out while offline, Inbox error reporting, and Gift Pro checkout status.

## 1.0.0-rc.31

- A new opening: the system splash now matches your theme and hands over to the Lanternwing, which lights its lamp, beats its wings and flies onto the header as the app rises in. It follows the system animation speed.
- Link settings, including a passphrase and Inbox recipients, are no longer lost when you switch tabs or rotate the phone, and the tab you were on survives rotation.
- Back now returns to Send before leaving the app, steps out of a Receive ticket, and follows the predictive back gesture on Account, Plans and Chip in.
- Stopping an upload whose link already exists asks first. Sharing into Buraq while an upload runs shows that upload instead of replacing it.
- Cancelling a link lookup now really cancels it. Unlocking stays on the ticket with a spinner, and a failed download keeps the ticket with Try again.
- Passphrase fields can be shown, handle fields no longer autocorrect or capitalise, and a typed Inbox handle is kept when you tap Done.
- The app opens without waiting on slow plan or inbox requests, Inbox pull to refresh works, and the Chip in note moved from every screen to under a finished send.

## 1.0.0-rc.30

- Nearby shares stop when their link is burned or expires.
- Disabling the saved-links lock requires device authentication.
- Restore encrypted link backups on a fresh device or move them between Android, Web, and Desktop.
- Shared file inspection and backup imports have read limits. Clipboard previews hide transfer credentials.

## 1.0.0-rc.29

- Added in-app Buraq Pro plans comparison, Monthly and Yearly subscriptions, and Gift Pro checkout directly inside the app without leaving to a browser.
- Added in-app passkey enrollment for encrypted Inbox so you can enable this phone right inside the app.
- Added an in-app Chip in screen for one-time Monero and Bitcoin tips with QR codes and wallet links.
- Fixed active and completed transfer notifications so tapping a notification opens the relevant Send or Receive screen directly, and added a structured Link Details view with clear disclosure arrows in Your Links.
- Fixed uploads and downloads stalling on mobile networks by tightening socket keepalives, anchoring foreground transfers immediately, fixing Android temp-file paths, and safeguarding Turnstile prompts.
- Refined typographic hierarchy across Settings and the app so headings, subtitles, and section labels read cleanly at a glance.

## 1.0.0-rc.28

- Fixed Android file locking and directory checks so uploads, saved links, sessions, and downloads work reliably on every phone.
- Added a branded intro loading screen that preloads your account and transfer options, and fixed the dark-mode flash when opening Account.
- Redesigned Send settings with a full-width native layout, custom expiry lifetime and custom download limit pickers, icons, single-line buttons, and smooth inline loading spinners.
- Overhauled guided tips into compact, high-contrast luminous-white coaching cards with spring animations and plain, jargon-free copy throughout the app.

## 1.0.0-rc.26

- First Android release with end-to-end encrypted sending, receiving, Nearby LAN transfers, QR Scan Pass and scanner, Share Sheet quick-send, encrypted Inbox, and in-app verified updates.
