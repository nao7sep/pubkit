# Third-Party Notices

PubKit is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)). Source builds fetch and standalone portable distributions bundle the following third-party components under their own licences:

## Bundled Executables

- **FFmpeg (`9.1`)** — GNU General Public License v3.0 or later (`GPL-3.0-or-later`; verified pure-GPLv3 builds with zero `--enable-nonfree` components)
  - **macOS (`arm64`):** Release build from <https://ffmpeg.martin-riedl.de/>; corresponding FFmpeg source code is available at <https://ffmpeg.org/download.html>.
  - **Windows (`x64`):** `essentials_build` release from `GyanD/codexffmpeg` (<https://github.com/GyanD/codexffmpeg>); corresponding FFmpeg source code is available at <https://github.com/FFmpeg/FFmpeg/commit/74e4393595> and <https://ffmpeg.org/download.html>.
- **Node.js runtime** (embedded inside standalone portable `pubkit` / `pubkit.exe` Single Executable Application binaries) — MIT License (<https://nodejs.org/>).

## Runtime Packages

- **AppKit-TS** (`file:../appkit-ts`) — MIT License (<https://github.com/nao7sep/appkit-ts>)
- **sharp** (`^0.35.6`) — Apache-2.0 License (<https://github.com/lovell/sharp>)
  - Dynamically loads prebuilt **libvips** (LGPL-3.0-or-later; corresponding source at <https://github.com/libvips/libvips> and <https://github.com/lovell/sharp-libvips>) together with standard image codec libraries (`libpng`, `libwebp`, `libjpeg-turbo`, `libaom` / `libheif`).
