# Changes

## 1.0.0-rc.40

- Security: receiving with a nearby code now refuses a folder that other people on this computer can change, as receiving from a link already did. Someone else could have swapped the file there.

## 1.0.0-rc.39

- Security: a received file can no longer be saved under a hidden name. One called `.bash_profile` or `.zshenv`, saved in your home folder, would have run the next time you opened a terminal. It now gets a `_` in front.
- Security: on Windows and macOS, received files are marked as coming from the internet, so the system checks or warns before it opens one, as it does for a browser download.
- Security: a web page that opens Buraq can only bring its window forward. Anything else that comes with the request is ignored.
- The app's window has only the permissions it uses.
- Checking someone's safety number names their devices only once they have accepted you or sent you something.
- The Linux app is about 8 MB smaller once installed, because names only a debugger uses are no longer in it.

## 1.0.0-rc.38

- Hiding a link's QR code now turns it back into the link: its squares gather into the letters and its card becomes the line under them. Before, it shrank to a thin line, flashed, and the link appeared all at once.
- Pressing the button again while the code is turning takes it back from where it is.

## 1.0.0-rc.37

- An interrupted download now picks up again even if its partial file was deleted or damaged. Only the missing pieces are downloaded again, and it does not use up another of the link's downloads.
- Upload progress is now safe on disk before each piece is sent, so an upload can also resume after a power cut. An upload that breaks inside the app now ends with an error instead of hanging.
- When an upload stops because its link ended or its files changed, the app now says so properly and cleans up after it.
- Nearby sends keep working on a busy or hostile network: connections from strangers can no longer take the places of real receivers.
- Cancelling now works at once while the app waits to try the server again.
- Linux: you can save to a folder your own private group may write to, which is how many systems create folders. Folders that other people can change are still refused.

## 1.0.0-rc.36

- Sending and receiving have a new look. Your files are a sheet of paper that folds into an envelope, crosses over as the upload progresses, and flies off as your link. Receiving unfolds it again.
- Nearby now sits right beside By link when you send, and the first screen says it works without internet.
- New inbox deliveries arrive as sealed envelopes, and the account page is simpler, with your plan and what you have used in one table.
- Nothing moves while the app is waiting, and with reduced motion turned on it goes straight to the result.

## 1.0.0-rc.35

- Several Send with Buraq requests that arrive while the app is starting now go together. Before, only the last one was kept.
- Files dropped in while something is sending wait their turn and are offered next, and a quick double click no longer starts the same send or download twice.
- Sizes just under the next unit read naturally, so nothing shows as 1000 KB.

## 1.0.0-rc.34

- Slow uploads no longer get cut off and restarted at 45 seconds per piece. A piece that keeps moving is allowed to finish, while a stalled upload is still stopped and retried.

## 1.0.0-rc.33

- Returning to Send now reuses fresh transfer settings, Billing and Gifts share cached account data, and the inbox refreshes automatically when deliveries change.
- Signing out clears cached account data immediately, and upload and link state transitions in Send are more reliable.

## 1.0.0-rc.32

- Nearby sharing now has its own scannable QR code distinct from internet links, and live transfer cards update immediately when a link closes, expires, or reaches its download limit.
- Opening a second link while a download is running asks before interrupting the active transfer, and pre-download save errors keep the link open so you can pick another folder without losing a download.
- Download checkpoints journal verified frames incrementally for large files, offline link closes retry automatically when back online, and sign-out clears local credentials immediately.
- Fixed guest-mode sends, Inbox pagination and per-account key isolation, and progress meter resets when falling back from Nearby to cloud download.

## 1.0.0-rc.30

- Added portable encrypted links backups. Inbox notifications and saved deliveries require a verified sending key before attributing a delivery to your own device. Signed storage URLs from public services use approved public addresses.

Each release's lines become its notes on the download page. One line each, plain words, at most twelve lines and 240 characters a line.

## 1.0.0-rc.28

- Added custom download limits alongside custom expiry lifetimes in Send settings.
- Overhauled guided tips into compact, high-contrast luminous-white coaching cards with smooth spring entry, and added inline button loading spinners.

## 1.0.0-rc.24

- Added focused, event-triggered walkthrough tips that stay out of the way on launch and explain live handoff, local saved links, saved-links locking, Nearby transfers, inbox privacy and plan controls as you reach them.
- Tips can be dismissed or hidden globally, and replayed anytime from the bottom of Account.

## 1.0.0-rc.22

- Buraq now starts quietly in the tray (or menu bar on macOS) when you sign into your computer so inbox arrivals, Nearby transfers and right-click sends are ready right away. Turn it off anytime under Account.
- Account now lets you gift Buraq Pro to another handle, and shows a welcome note when someone gifts Pro to you.

## 1.0.0-rc.21

- Clicking QR on a link or in Saved links now opens a focused Scan Pass card over the window instead of shifting the layout, with expiry and passphrase cues, one-click link copying and a Save PNG option.

## 1.0.0-rc.20

- Nearby: every link you send also gets six words. Someone on the same Wi-Fi types them into Receive and gets the file straight from this computer, encrypted the whole way, without going through the internet.
- Without internet, or for a file larger than your plan allows, Send nearby shares by the six words alone, with no upload and no size limit.
- Opening a link takes it straight from the sender's computer when it is on your network, and from Buraq's servers otherwise.
- Account has a switch to turn Nearby off.

## 1.0.0-rc.19

- On macOS, Send with Buraq under Quick Actions in Finder now shows the Buraq mark instead of the generic action symbol.

## 1.0.0-rc.18

- Account now shows active sharing space and 24-hour upload allowance bars, the end date and renewal note for Pro paid by hand (with a warning in the last seven days), and quick links to Privacy, Terms and source code.
- Added a light and dark theme toggle in the header.
- Send lets you add more files or a folder to an existing selection, remove individual items before sending, and see a live expiry countdown on the issued ticket.
- Saved links now show a Passphrase badge on locked links and an Email button next to Copy and QR.
- Receive adds a Send something back button once a file is saved.

## 1.0.0-rc.17

- Send warns before starting (and while uploading) if the chosen expiry is too short for the file size at your upload speed, with a one-click option to pick a longer expiry.
- Uploads stop right away if the link expires mid-upload instead of showing Reconnecting and continuing to upload.
- Polished share link box with clean padding, brand typography and visible underscores.
- Receive now shows the sender's actual upload speed across parallel pieces when following a live upload.

## 1.0.0-rc.16

- The upload screen keeps showing uploaded and total size when people start downloading, and shows downloads used on a separate line (omitted for links with no download limit).
- The download screen always shows received and total size counting up, including while following a live upload.

## 1.0.0-rc.15

- Someone downloading while you still upload gets pieces sooner: the first ones are small, and piece size follows your upload speed so a new one lands about every 10 seconds.
- While the sender is still uploading, Receive says what is happening: how much is up and how fast, when the next piece is due, or that the sender's upload has paused.
- A thicker progress bar, with a striped band for what the sender has uploaded so far.
- Links sent from this version need this version or newer to open. From now on, a link from a newer version asks you to update instead of asking for a passphrase.

## 1.0.0-rc.14

- Transfers size themselves to your computer: fewer threads and parallel decryption on older or smaller machines, full speed on large ones.
- The evening behind Send and Receive is now still pictures that slide once when the scene changes, in place of video. It always shows, and the app is nearly 12 MB smaller.
- Much lighter while sending and receiving: the wing settles after a few seconds, progress redraws four times a second, and uploads keep their pieces on disk unless the computer has plenty of memory to spare.
- While a file is still uploading, the send screen shows when people are already downloading it.
- Before the link exists, a quiet line says where it will appear, in place of the placeholder text in the link box.
- Inbox setup shows its code in a card you can select or copy, with a Cancel button.

## 1.0.0-rc.13

- Accounts that can deliver only to their own devices get Send to my devices, and typing someone else's handle explains what Pro adds instead.

## 1.0.0-rc.12

- An Email button next to Copy link opens your own mail app with the link filled in. Buraq never sees who you send it to.
- Plans that offer it can send links with no download limit, and those links show No limit everywhere.

## 1.0.0-rc.11

- Fixed a blank ticket on Send and Receive in the macOS app.

## 1.0.0-rc.10

- Each film and still behind Send and Receive is stored under a name taken from its content, so after an update the app never plays an older clip.

## 1.0.0-rc.9

- Send and Receive use the boarding-pass layout of the web app, and Links and Account are full pages in one five-tab bar.
- The evening behind Send and Receive is now one moving film: the valley slides away onto the road while files travel and comes to rest at a lit cottage when they arrive.
- The background no longer animates on its own, so the app uses much less processor and graphics power while it is open.
- Clearer wording for sign-in, guest verification, inbox setup, the saved-links lock and the tray menu.

## 1.0.0-rc.8

- Verified contacts now require both the account and the handle to match, so a verified account relabelled with another handle is never shown as Verified or sent files meant for someone else.
- Verified contact files refuse dangling symlinks instead of treating the list as empty, and upgraded installs backfill the own-account owner check automatically.
- Same-site sign-in checks now reject sibling hosts on shared multi-label suffixes such as co.uk and fly.dev.

## 1.0.0-rc.6

- Redesigned Send and Receive screens with an animated stage backdrop.
- The window opens centred at a size fitted to your screen and remembers the size you leave it at across launches.

## 1.0.0-rc.5

- Sending to an inbox now checks that the service answered for exactly the people you chose, so it can never slip in someone else to receive the key.
- If a handle you verified now belongs to a different account, nothing is sent and you’re asked to compare safety numbers again. Deliveries claiming to be from them show as Unconfirmed.
- If the list of people you verified can’t be read, nothing is sent instead of carrying on as if nobody were verified.
- Sign-in pages and download addresses from the service must now be HTTPS on the internet, never this computer or your local network.
- Updates on Windows now install correctly when a folder name contains a curly apostrophe, as in O’Connor.
- The app refuses an update that lists an impossible size before downloading anything.
- Saved sessions, inbox keys and verified contacts are refused when another user owns them or they are reached through a link.

## 1.0.0-rc.4

- The app now tells the service its version, so if it ever falls behind, you’re asked to update instead of meeting a confusing error.
- Updates arrive once the hosted service runs them, so the app and the service always match.
- Release candidates now compare as numbers, so the app sees rc.10 as newer than rc.9.

## 1.0.0-rc.3

- Post-quantum protection: inbox keys are now sealed with ML-KEM-768 alongside X25519, so a link sent today stays private even against a future quantum computer.
- Every connection the app makes now uses the post-quantum X25519MLKEM768 key exchange wherever the server offers it.
- This computer's inbox key renews itself on first start. Anything sent to an inbox before this version needs sending again.

## 1.0.0-rc.2

- On macOS, downloads to folders reached through a system link, such as those under /tmp, are no longer refused.
- The web app is now part of each signed release, so anyone can check that the hosted one matches this source.

## 1.0.0-rc.1

- The first public release candidate, built in public from open source. The program in every installer can be rebuilt byte for byte.
- New builds for Windows on Arm and for Linux on ARM64.
- Signing out keeps this computer's inbox key, so your inbox and its earlier messages open again when you sign back in.
- Verify a contact by comparing a safety number, and see which deliveries came from a verified device.
