# Third-Party Notices

PubKit is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)). It uses the following third-party runtime packages, each under its own licence:

## Runtime Packages

- **sharp** (`^0.35.6`) — Apache-2.0 License (<https://github.com/lovell/sharp>)
  - Dynamically loads prebuilt **libvips** (LGPL-3.0-or-later; corresponding source at <https://github.com/libvips/libvips> and <https://github.com/lovell/sharp-libvips>) together with standard image codec libraries (`libpng`, `libwebp`, `libjpeg-turbo`, `libaom` / `libheif`).
- **ffmpeg-static** (`^5.3.0`) — GPL-3.0-or-later (<https://github.com/eugeneware/ffmpeg-static>)
  - Installs a statically linked **FFmpeg** binary for the host platform/architecture under GNU GPL v3.0 (corresponding FFmpeg source at <https://ffmpeg.org/download.html> and build scripts/releases at <https://github.com/eugeneware/ffmpeg-static>).
