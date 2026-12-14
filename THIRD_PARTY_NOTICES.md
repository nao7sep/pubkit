# Third-Party Notices

PubKit is distributed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`; see [LICENSE](LICENSE)). Standalone portable distributions also include the third-party components described below.

## FFmpeg (9.1)

PubKit bundles static builds of `ffmpeg` version `9.1` under `GPL-3.0-or-later` (built with `--enable-gpl --enable-version3` and without `--enable-nonfree` components).

- **Upstream FFmpeg 9.1 source release:** <https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz> (Git tag `n9.1`: <https://github.com/FFmpeg/FFmpeg/releases/tag/n9.1>, commit `74e4393595`)
- **macOS (`arm64`):** Static `ffmpeg` build from [martin-riedl.de](https://ffmpeg.martin-riedl.de/) (`1795207104_9.1`)
  - `ffmpeg.zip` archive SHA-256: `1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1`
  - Exact build configuration, linked library versions, and builder scripts: <https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/versions.txt> and <https://gitlab.com/martin-riedl/ffmpeg-build-script>
  - Principal statically linked libraries include `x264`, `x265`, `libopus`, `lame`, `libvorbis`, `libwebp`, `libvpx`, `aom`, `dav1d`, `rav1e`, `svt-av1`, `libass`, `libvmaf`, `freetype`, `harfbuzz`, `openssl`, and `libxml2`.
- **Windows (`x64`):** Static `ffmpeg.exe` from the `ffmpeg-9.1-essentials_build.zip` release published by [GyanD/codexffmpeg](https://github.com/GyanD/codexffmpeg/releases/tag/9.1)
  - `ffmpeg-9.1-essentials_build.zip` archive SHA-256: `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd`
  - Exact build scripts, library list, and upstream source references: <https://github.com/GyanD/codexffmpeg/releases/tag/9.1> and <https://www.gyan.dev/ffmpeg/builds/#libraries> (GPLv3 static build linking `x264`, `x265`, `libopus`, `libmp3lame`, `libvorbis`, `libwebp`, `libvpx`, `libaom`, `libdav1d`, `libsvtav1`, `libass`, `gnutls`, and companion codecs).

## sharp and libvips

- **sharp** (`^0.35.6`) — Apache-2.0 License (<https://github.com/lovell/sharp>)
- **libvips** (dynamically loaded via `@img/sharp-libvips-*`) — GNU Lesser General Public License v3.0 or later (`LGPL-3.0-or-later`; corresponding source at <https://github.com/libvips/libvips> and <https://github.com/lovell/sharp-libvips>, together with standard image codec libraries `libpng`, `libwebp`, `libjpeg-turbo`, `libaom` / `libheif`). The upstream licence files are also included inside `node_modules/sharp` and `node_modules/@img/` in portable archives.

## AppKit-TS (MIT License)

Copyright (c) 2026 Yoshinao Inoguchi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Node.js Runtime (Portable Binaries — MIT License)

Standalone portable executables embed the Node.js runtime built from official [Node.js](https://nodejs.org/) releases under the MIT License (<https://github.com/nodejs/node/blob/main/LICENSE>).

Copyright Node.js contributors. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
