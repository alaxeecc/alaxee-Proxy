#!/usr/bin/env python3
"""Send one key to the disposable browser's isolated Xvfb display only.

Never used by the extension or against a user's desktop. Caller must set the
explicit fixture flag and provide DISPLAY. The tiny allowlist avoids arbitrary
input and the X11 connection is always closed.
"""
import ctypes
import ctypes.util
import os
import sys

if os.environ.get('ALAXEE_LAB_HOST_UI') != '1' or not os.environ.get('DISPLAY') or sys.argv[1:] not in (['Escape'], ['Return'], ['Tab']):
    raise SystemExit('仅供隔离浏览器权限交互实验使用')

x11 = ctypes.CDLL(ctypes.util.find_library('X11') or 'libX11.so.6')
xtst = ctypes.CDLL(ctypes.util.find_library('Xtst') or 'libXtst.so.6')
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_ubyte
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeKeyEvent.restype = ctypes.c_int
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
display = x11.XOpenDisplay(None)
if not display:
    raise SystemExit('隔离显示不可用')
try:
    key = x11.XKeysymToKeycode(display, x11.XStringToKeysym(sys.argv[1].encode()))
    if not key or not xtst.XTestFakeKeyEvent(display, key, 1, 0) or not xtst.XTestFakeKeyEvent(display, key, 0, 0):
        raise SystemExit('隔离按键发送失败')
    x11.XFlush(display)
finally:
    x11.XCloseDisplay(display)
