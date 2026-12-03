# Changes

Each release's lines become its notes on the download page. One line each, plain words, at most twelve lines and 240 characters a line.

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
