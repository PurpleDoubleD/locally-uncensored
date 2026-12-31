#!/usr/bin/env bash
# The parts the AppImage needs to play MP4 clips (GitHub #286, #394, #413).
#
#   scripts/appimage-video-plugins.sh install          on the build machine, before `tauri build`
#   scripts/appimage-video-plugins.sh check <AppDir>   after it
#
# The window is WebKitGTK, which plays video through GStreamer. The AppImage
# brings its own GStreamer and looks nowhere else (linuxdeploy-plugin-gstreamer
# sets GST_PLUGIN_SYSTEM_PATH_1_0 to the AppImage alone), and it gets exactly
# the plugins that lie in the build machine's plugin folder. libwebkit2gtk pulls
# in plugins-base and plugins-good only: they open an MP4 and decode VP8/VP9,
# not H.264. So every clip ComfyUI wrote stayed black, whatever codecs the
# user's own system had.
#
# From Ubuntu's own signed archive:
#   gstreamer1.0-libav         H.264, H.265 and AAC through FFmpeg
#   gstreamer1.0-plugins-bad   two of its 136 plugins, taken out of the package
#                              instead of installing it (about 80 packages more
#                              that nothing here uses): the H.264/H.265 parsers,
#                              and the WebVTT encoder WebKit asks for
# Licences: Ubuntu's FFmpeg build is GPL v2 or later, as are x264 and x265 that
# it links; the two plugins are LGPL. LU itself is AGPL v3. Everything this
# brings is listed in third-party/LINUX-VIDEO-NOTICES.md.
set -euo pipefail

from_bad=(libgstvideoparsersbad.so libgstsubenc.so)
must_ship=(gstreamer-1.0/libgstlibav.so gstreamer-1.0/libgstvideoparsersbad.so gstreamer-1.0/libgstsubenc.so)

case "${1:-}" in
  install)
    sudo apt-get install -y --no-install-recommends \
      gstreamer1.0-libav libgstreamer-plugins-bad1.0-0 gstreamer1.0-tools
    folder="/usr/lib/$(uname -m)-linux-gnu/gstreamer-1.0"
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    ( cd "$work" && apt-get download gstreamer1.0-plugins-bad && dpkg -x gstreamer1.0-plugins-bad_*.deb unpacked )
    for plugin in "${from_bad[@]}"; do
      sudo install -m 0644 "$work/unpacked$folder/$plugin" "$folder/$plugin"
    done
    # A plugin that does not load is left out by GStreamer without a word.
    for element in avdec_h264 avdec_h265 avdec_aac h264parse h265parse webvttenc; do
      gst-inspect-1.0 --exists "$element" || { echo "FAIL: GStreamer has no $element here, the AppImage would not play MP4 clips" >&2; exit 1; }
    done
    echo "ok  GStreamer decodes H.264, H.265 and AAC on this machine"
    ;;
  check)
    lib="${2:?the AppDir}/usr/lib"
    for file in "${must_ship[@]}"; do
      [ -f "$lib/$file" ] || { echo "FAIL: $file is not in $lib, the AppImage does not play MP4 clips" >&2; exit 1; }
    done
    ls "$lib"/libavcodec.so.* >/dev/null 2>&1 || { echo "FAIL: libavcodec is not in $lib, the AppImage does not play MP4 clips" >&2; exit 1; }
    echo "ok  the AppImage brings its H.264 decoder"
    ;;
  *)
    echo "usage: $0 install | check <AppDir>" >&2
    exit 2
    ;;
esac
