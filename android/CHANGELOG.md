# Buraq for Android changelog

## 1.0.0-rc.30

- Nearby shares stop when their link burns or expires. Disabling the saved-links lock requires device authentication. Encrypted links backups can be restored on a fresh device and moved between Android, Web, and Desktop. Shared files and backup imports have bounded inspection, and clipboard confirmations redact transfer credentials.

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
