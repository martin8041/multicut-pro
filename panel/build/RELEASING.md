# Releasing MultiCut Pro

1. Bump `ExtensionBundleVersion` and the `<Extension Version>` in `CSXS/manifest.xml`.
2. `python test/run_all.py --offline` (and the live suite with Premiere open).
3. `npm install` once (esbuild, for minifying), then `node build/build.js --release` writes to `dist/`.
   `--release` runs the offline suite and requires a valid HTTPS `DEFAULT_API` origin (js/cloud.js)
   and HTTPS `BUY_URL` (js/license.js). Only publish artifacts from a successful release run.
   - `MultiCutPro-<ver>.zxp`: the signed panel, for ZXP installers / Adobe Exchange
   - `MultiCutBridge-<ver>.ccx`: the UXP bridge
   - `MultiCutPro-<ver>-Setup.exe`: the per-user installer, with both of the above inside

   A regular build adds `-dev` after the version in each artifact name. `--no-minify` keeps the
   development package readable and still strips development-only code.
4. Upload the Setup.exe to the download page and set `LATEST_VERSION` / `LATEST_URL` /
   `LATEST_NOTES` in `multicut-cloud/wrangler.toml`, then `wrangler deploy`. Open panels
   show "X is available" on their next launch.

Notes:
- `build/cert/` holds the self-signed signing cert and its password. It's git-ignored, so
  **back it up**: sign every release with the same cert.
- ZXPSignCmd 4.1.103 crashes when given a timestamp server, so packages are
  untimestamped. They stay valid while the cert is (10 years).
- The Setup.exe isn't Authenticode-signed, so Windows SmartScreen will warn
  ("unknown publisher") until it's signed with a code-signing certificate.
- Installer switches: `-quiet`, `-bridge` (with -quiet: also install the bridge),
  `-target=<folder>`, `-uninstall`. It refuses to touch a linked (junction) dev copy.
- `.debug` must never ship: it switches the license check off. The build refuses it.
- The build minifies `js/*.js` and checks the minified XML engine against the source on every
  offline fixture (identical output required).
- Cloud requests use browser `fetch`. Downloads use the system `curl` to require HTTPS at every hop.
  Both avoid CEP's Node network loop, which can stop delivering network events after a panel reload.
- The GPU engine and ffmpeg are downloaded from GitHub release URLs pinned by SHA-256 in `js/asr.js`
  (FFmpeg's monthly builds are only kept two years). Mirror both on your own storage before launch.
