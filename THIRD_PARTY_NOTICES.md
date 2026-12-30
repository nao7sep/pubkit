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
- **@img/colour** (`^1.1.0`, bundled transitive dependency of `sharp`) — MIT License (<https://github.com/lovell/colour>; copyright Heather Arthur, Josh Junon, and Dmitry Ivanov; full notice in `node_modules/@img/colour/LICENSE.md`)
- **detect-libc** (`^2.1.2`, bundled transitive dependency of `sharp`) — Apache-2.0 License (<https://github.com/lovell/detect-libc>; full notice in `node_modules/detect-libc/LICENSE`)
- **semver** (`^7.8.6`, bundled transitive dependency of `sharp`) — ISC License (<https://github.com/npm/node-semver>; copyright Isaac Z. Schlueter and Contributors; full notice in `node_modules/semver/LICENSE`)
- **libvips** (dynamically loaded via `@img/sharp-libvips-*`) — GNU Lesser General Public License v3.0 or later (`LGPL-3.0-or-later`; corresponding source at <https://github.com/libvips/libvips> and <https://github.com/lovell/sharp-libvips>, together with companion LGPLv3/BSD/MIT/MPL image libraries listed in `node_modules/@img/sharp-libvips-*/README.md` and `versions.json`, including `glib`, `pango`, `librsvg`, `libheif`, `libexif`, `fribidi`, `libpng`, `libwebp`, `mozjpeg`, `libaom`, and `cairo`). The Apache-2.0 licence for `sharp` is included in `node_modules/sharp/`, the full GPLv3 text is in [LICENSE](LICENSE), and the full verbatim LGPLv3 text is included below.

### GNU Lesser General Public License v3.0 (LGPL-3.0)

```text
                   GNU LESSER GENERAL PUBLIC LICENSE
                       Version 3, 29 June 2007

 Copyright (C) 2007 Free Software Foundation, Inc. <http://fsf.org/>
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.


  This version of the GNU Lesser General Public License incorporates
the terms and conditions of version 3 of the GNU General Public
License, supplemented by the additional permissions listed below.

  0. Additional Definitions.

  As used herein, "this License" refers to version 3 of the GNU Lesser
General Public License, and the "GNU GPL" refers to version 3 of the GNU
General Public License.

  "The Library" refers to a covered work governed by this License,
other than an Application or a Combined Work as defined below.

  An "Application" is any work that makes use of an interface provided
by the Library, but which is not otherwise based on the Library.
Defining a subclass of a class defined by the Library is deemed a mode
of using an interface provided by the Library.

  A "Combined Work" is a work produced by combining or linking an
Application with the Library.  The particular version of the Library
with which the Combined Work was made is also called the "Linked
Version".

  The "Minimal Corresponding Source" for a Combined Work means the
Corresponding Source for the Combined Work, excluding any source code
for portions of the Combined Work that, considered in isolation, are
based on the Application, and not on the Linked Version.

  The "Corresponding Application Code" for a Combined Work means the
object code and/or source code for the Application, including any data
and utility programs needed for reproducing the Combined Work from the
Application, but excluding the System Libraries of the Combined Work.

  1. Exception to Section 3 of the GNU GPL.

  You may convey a covered work under sections 3 and 4 of this License
without being bound by section 3 of the GNU GPL.

  2. Conveying Modified Versions.

  If you modify a copy of the Library, and, in your modifications, a
facility refers to a function or data to be supplied by an Application
that uses the facility (other than as an argument passed when the
facility is invoked), then you may convey a copy of the modified
version:

   a) under this License, provided that you make a good faith effort to
   ensure that, in the event an Application does not supply the
   function or data, the facility still operates, and performs
   whatever part of its purpose remains meaningful, or

   b) under the GNU GPL, with none of the additional permissions of
   this License applicable to that copy.

  3. Object Code Incorporating Material from Library Header Files.

  The object code form of an Application may incorporate material from
a header file that is part of the Library.  You may convey such object
code under terms of your choice, provided that, if the incorporated
material is not limited to numerical parameters, data structure
layouts and accessors, or small macros, inline functions and templates
(ten or fewer lines in length), you do both of the following:

   a) Give prominent notice with each copy of the object code that the
   Library is used in it and that the Library and its use are
   covered by this License.

   b) Accompany the object code with a copy of the GNU GPL and this license
   document.

  4. Combined Works.

  You may convey a Combined Work under terms of your choice that,
taken together, effectively do not restrict modification of the
portions of the Library contained in the Combined Work and reverse
engineering for debugging such modifications, if you also do each of
the following:

   a) Give prominent notice with each copy of the Combined Work that
   the Library is used in it and that the Library and its use are
   covered by this License.

   b) Accompany the Combined Work with a copy of the GNU GPL and this license
   document.

   c) For a Combined Work that displays copyright notices during
   execution, include the copyright notice for the Library among
   these notices, as well as a reference directing the user to the
   copies of the GNU GPL and this license document.

   d) Do one of the following:

       0) Convey the Minimal Corresponding Source under the terms of this
       License, and the Corresponding Application Code in a form
       suitable for, and under terms that permit, the user to
       recombine or relink the Application with a modified version of
       the Linked Version to produce a modified Combined Work, in the
       manner specified by section 6 of the GNU GPL for conveying
       Corresponding Source.

       1) Use a suitable shared library mechanism for linking with the
       Library.  A suitable mechanism is one that (a) uses at run time
       a copy of the Library already present on the user's computer
       system, and (b) will operate properly with a modified version
       of the Library that is interface-compatible with the Linked
       Version.

   e) Provide Installation Information, but only if you would otherwise
   be required to provide such information under section 6 of the GNU
   GPL, and only to the extent that such information is necessary to
   install and execute a modified version of the Combined Work
   produced by recombining or relinking the Application with a
   modified version of the Linked Version. (If you use option 4d0, the
   Installation Information must accompany the Minimal Corresponding
   Source and Corresponding Application Code. If you use option 4d1,
   you must provide the Installation Information in the manner
   specified by section 6 of the GNU GPL for conveying Corresponding
   Source.)

  5. Combined Libraries.

  You may place library facilities that are a work based on the
Library side by side in a single library together with other library
facilities that are not Applications and are not covered by this
License, and convey such a combined library under terms of your
choice, if you do both of the following:

   a) Accompany the combined library with a copy of the same work based
   on the Library, uncombined with any other library facilities,
   conveyed under the terms of this License.

   b) Give prominent notice with the combined library that part of it
   is a work based on the Library, and explaining where to find the
   accompanying uncombined form of the same work.

  6. Revised Versions of the GNU Lesser General Public License.

  The Free Software Foundation may publish revised and/or new versions
of the GNU Lesser General Public License from time to time. Such new
versions will be similar in spirit to the present version, but may
differ in detail to address new problems or concerns.

  Each version is given a distinguishing version number. If the
Library as you received it specifies that a certain numbered version
of the GNU Lesser General Public License "or any later version"
applies to it, you have the option of following the terms and
conditions either of that published version or of any later version
published by the Free Software Foundation. If the Library as you
received it does not specify a version number of the GNU Lesser
General Public License, you may choose any version ever published by
the Free Software Foundation.

  If the Library as you received it specifies that a proxy can decide
whether future versions of the GNU Lesser General Public License can
be used, that proxy's public statement of acceptance of a version
permanently authorizes you to choose that version for the Program.
```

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

## Node.js Runtime (Portable Binaries — MIT and Bundled Third-Party Licenses)

Standalone portable executables embed the Node.js runtime built from official [Node.js](https://nodejs.org/) releases under the MIT License, together with its statically linked runtime dependencies (including V8, OpenSSL, libuv, ICU, nghttp2, brotli, and zlib). Portable archives include the full upstream Node.js licence file (`NODE-LICENSE.txt`, copied directly from the Node.js distribution used to build the executable; upstream reference: <https://github.com/nodejs/node/blob/main/LICENSE>).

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
