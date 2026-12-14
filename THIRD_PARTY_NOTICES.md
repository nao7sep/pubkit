# Third-Party Notices

PubKit is a source-only repository licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)). It does not bundle or redistribute third-party binaries in its repository or `npm pack` archive; running `npm install` obtains the following runtime packages directly from npm under their own licences:

## Runtime Packages

- **sharp** (`^0.35.6`) — Apache-2.0 License (<https://github.com/lovell/sharp>)
  - Dynamically loads prebuilt **libvips** (LGPL-3.0-or-later; corresponding source at <https://github.com/libvips/libvips> and <https://github.com/lovell/sharp-libvips>) together with standard image codec libraries (`libpng`, `libwebp`, `libjpeg-turbo`, `libaom` / `libheif`).
- **ffmpeg-static** (`^5.3.0`) — GPL-3.0-or-later wrapper package (<https://github.com/eugeneware/ffmpeg-static>)
  - On `npm install`, `ffmpeg-static` downloads a prebuilt **FFmpeg** executable for the host platform/architecture directly from its upstream GitHub releases. Check the installed binary's own licence banner (`ffmpeg -L`) and upstream `ffmpeg-static` release documentation before redistributing any downloaded binary (for example, some upstream builds include `--enable-nonfree` components and are not legally redistributable). FFmpeg source code is available at <https://ffmpeg.org/download.html>.
