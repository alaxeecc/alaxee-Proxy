#!/usr/bin/env python3
"""Input a generated fixture directory into the isolated browser's file picker.

Only runs with the explicit lab flag and a temporary fixture directory. Never
interacts with or references a real browser profile or a user-selected path.
"""
import ctypes
import ctypes.util
import os
import re
import sys
import time

if (os.environ.get('ALAXEE_INSTALL_LAB') != '1' or not os.environ.get('DISPLAY') or
        len(sys.argv) != 2 or not re.fullmatch(r'/tmp/alaxee-installed-lab-[A-Za-z0-9]+/fixture', sys.argv[1]) or
        not os.path.isdir(sys.argv[1])):
    raise SystemExit('仅供临时文件夹选择实验使用')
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
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
x11.XFetchName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_void_p)]
x11.XFree.argtypes = [ctypes.c_void_p]
x11.XGetInputFocus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int)]
display = x11.XOpenDisplay(None)
if not display:
    raise SystemExit('隔离显示不可用')

def key(name, down):
    code = x11.XKeysymToKeycode(display, x11.XStringToKeysym(name.encode()))
    if not code or not xtst.XTestFakeKeyEvent(display, code, int(down), 0):
        raise SystemExit('隔离按键失败')
    x11.XFlush(display)
    time.sleep(0.01)

def press(name):
    key(name, True)
    key(name, False)

try:
    # The test runs without a desktop window manager. Record the isolated X
    # window tree to diagnose whether the native chooser was actually focused.
    root, parent, count = ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_uint()
    children = ctypes.POINTER(ctypes.c_ulong)()
    focus, revert = ctypes.c_ulong(), ctypes.c_int()
    x11.XGetInputFocus(display, ctypes.byref(focus), ctypes.byref(revert))
    windows = []
    if x11.XQueryTree(display, x11.XDefaultRootWindow(display), ctypes.byref(root), ctypes.byref(parent), ctypes.byref(children), ctypes.byref(count)):
        for i in range(count.value):
            window = children[i]
            name = ctypes.c_void_p()
            if x11.XFetchName(display, window, ctypes.byref(name)) and name.value:
                windows.append((hex(window), ctypes.string_at(name).decode('utf-8', errors='replace')))
                x11.XFree(name)
        if children:
            x11.XFree(children)
    print(f'focus={hex(focus.value)} windows={windows}', flush=True)
    key('Control_L', True)
    press('l')
    key('Control_L', False)
    time.sleep(0.4)
    for char in sys.argv[1]:
        shifted = char.isupper()
        if shifted:
            key('Shift_L', True)
        press({'/': 'slash', '-': 'minus'}.get(char, char.lower()))
        if shifted:
            key('Shift_L', False)
    press('Return')
    time.sleep(1)
    # GTK folder chooser may navigate to the typed directory instead of
    # accepting it on Enter. Try its conventional Select mnemonic as well.
    key('Alt_L', True)
    press('s')
    key('Alt_L', False)
    time.sleep(0.5)
    press('Return')
finally:
    x11.XCloseDisplay(display)
