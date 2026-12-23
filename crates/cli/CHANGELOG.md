# Changes

## 1.0.0-rc.40

- Security: receiving with a nearby code now refuses a folder that other people on this computer can change, as receiving from a link already did. Someone else could have swapped the file there.
- Security: a plan name or a release date the server sends can no longer carry characters that control the terminal.

## 1.0.0-rc.39

- Security: a received file can no longer be saved under a hidden name. One called `.bash_profile` or `.zshenv`, saved in your home folder, would have run the next time you opened a terminal. It now gets a `_` in front.
- Security: on Windows and macOS, received files are marked as coming from the internet, so the system checks or warns before it opens one, as it does for a browser download.
- Names from other people can no longer hide invisible characters or line breaks in what the terminal shows.

## 1.0.0-rc.37

- An interrupted download now picks up again even if its partial file was deleted or damaged. Only the missing pieces are downloaded again, and it does not use up another of the link's downloads.
- Upload progress is now safe on disk before each piece is sent, so an upload can also resume after a power cut. An upload that breaks inside the app now ends with an error instead of hanging.
- When an upload stops because its link ended or its files changed, the app now says so properly and cleans up after it.
- Nearby sends keep working on a busy or hostile network: connections from strangers can no longer take the places of real receivers.
- Cancelling now works at once while the app waits to try the server again.
- Linux: you can save to a folder your own private group may write to, which is how many systems create folders. Folders that other people can change are still refused.

## 1.0.0-rc.35

- Sizes just under the next unit read naturally: 999.6 KB now shows as 1 MB instead of 1000 KB.

## 1.0.0-rc.34

- Slow uploads no longer get cut off and restarted at 45 seconds per piece. A piece that keeps moving is allowed to finish, while a stalled upload is still stopped and retried.

## 1.0.0-rc.32

- Download checkpoints now journal verified frames incrementally so large downloads stay fast and resume reliably without losing progress.
- Resumed uploads verify existing progress against the server, clean up cancelled or offline-closed links reliably, and avoid stale progress spikes when switching between Nearby and cloud transfers.
- Sign-out clears local credentials immediately even when offline, Inbox sync loads full paginated history, and Inbox keys stay strictly isolated per signed-in account.

## 1.0.0-rc.30

- Signed storage URLs from public services now connect only to approved public addresses. Storage connections use direct DNS resolution and preserve TLS hostname verification.

Each release's lines become its notes on the download page and in `buraq update`.
One line each, plain words, at most twelve lines and 240 characters a line.

## 1.0.0-rc.20

- Nearby: `buraq send --nearby` gives six words instead of a link. `buraq get` with those words on another computer on the same Wi-Fi or wired network takes the file straight across, encrypted, with no upload and no size limit.
- Nearby works without internet. The words only work while the sender's command is running.
- Opening a link first looks for its sender on your network for under a second, and takes the file from there when the sender's desktop app is serving it. `--no-nearby` turns this off.

## 1.0.0-rc.18

- `buraq whoami` shows when Pro paid in Monero or Bitcoin ends, warns during the last seven days, and notes when a free account is in its first week.

## 1.0.0-rc.17

- Uploads stop cleanly if the link expires before they finish, instead of retrying as a dropped connection.
- Short-expiry warnings now use this computer's recent upload speed and explain that the upload stops if the link expires first.
- Live upload progress reports total in-flight bytes and actual upload speed across parallel pieces, so receivers see the sender's real pace.

## 1.0.0-rc.15

- Someone downloading while you still upload gets pieces sooner: the first ones are small, and piece size follows your upload speed so a new one lands about every 10 seconds.
- Links sent from this version need this version or newer to open.

## 1.0.0-rc.14

- Transfers size themselves to your computer: fewer threads and parallel decryption on older or smaller machines, full speed on large ones.
- Sending a large file uses far less memory: the pieces waiting to upload are kept in a temporary file unless the computer has plenty of memory to spare.

## 1.0.0-rc.13

- Delivering to someone else's inbox explains that it comes with Pro, and that `--to self` works on every account.

## 1.0.0-rc.12

- `--max-downloads unlimited` sends a link with no download limit, on plans that offer it. Links like that show as having no limit everywhere.
- `buraq inbox --json` gives `downloads_left` as null for a link with no download limit.

## 1.0.0-rc.8

- Verified contacts now require both the account and the handle to match, so a verified account relabelled with another handle is never shown as Verified or sent files meant for someone else.
- Verified contact files refuse dangling symlinks instead of treating the list as empty, and upgraded installs backfill the own-account owner check automatically.
- Same-site sign-in checks now reject sibling hosts on shared multi-label suffixes such as co.uk and fly.dev.

## 1.0.0-rc.5

- Sending to an inbox now checks that the service answered for exactly the people you chose, so it can never slip in someone else to receive the key.
- If a handle you verified now belongs to a different account, nothing is sent and you’re asked to compare safety numbers again. Deliveries claiming to be from them show as Unconfirmed.
- If the list of people you verified can’t be read, nothing is sent instead of carrying on as if nobody were verified.
- Sign-in pages, download addresses and update redirects from the service must now be HTTPS on the internet, never this computer or your local network.
- `buraq update` refuses a release that lists an impossible size before downloading anything.
- Saved sessions, inbox keys and verified contacts are refused when another user owns them or they are reached through a link.

## 1.0.0-rc.4

- The app now tells the service its version, so if it ever falls behind, you’re asked to update instead of meeting a confusing error.
- Updates arrive once the hosted service runs them, so the app and the service always match.
- Release candidates now compare as numbers, so `buraq update` sees rc.10 as newer than rc.9.

## 1.0.0-rc.3

- Post-quantum protection: inbox keys are now sealed with ML-KEM-768 alongside X25519, so a link sent today stays private even against a future quantum computer.
- Every connection the app makes now uses the post-quantum X25519MLKEM768 key exchange wherever the server offers it.
- This terminal's inbox key renews itself on first start. Anything sent to an inbox before this version needs sending again.

## 1.0.0-rc.2

- On macOS, downloads to folders reached through a system link, such as those under /tmp, are no longer refused.
- The web app is now part of each signed release, so anyone can check that the hosted one matches this source.

## 1.0.0-rc.1

- The first public release candidate, built in public from open source. Every build can be rebuilt byte for byte.
- New builds for Windows on Arm.
- Signing out keeps this terminal's inbox key, so your inbox and its earlier messages open again when you sign back in.
