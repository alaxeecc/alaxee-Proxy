#!/usr/bin/env python3
"""Input a generated fixture directory into the isolated browser's file picker.

Only runs with the explicit lab flag and a temporary fixture directory. Never
interacts with or references a real browser profile or a user-selected path.
"""
import base64
import zlib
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
x11.XGetGeometry.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
x11.XTranslateCoordinates.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong)]
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
x11.XGetImage.restype = ctypes.c_void_p
x11.XGetPixel.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
x11.XGetPixel.restype = ctypes.c_ulong
x11.XDestroyImage.argtypes = [ctypes.c_void_p]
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
    # Capture only this disposable Xvfb display as a small one-bit diagnostic.
    # The image contains no real desktop, profile, or user data.
    screen = x11.XDefaultScreen(display)
    width, height = x11.XDisplayWidth(display, screen), x11.XDisplayHeight(display, screen)
    image = x11.XGetImage(display, x11.XDefaultRootWindow(display), 0, 0, width, height, 0xffffffff, 2)
    if image:
        try:
            bits = bytearray((width * height + 7) // 8)
            for y in range(height):
                for x in range(width):
                    color = x11.XGetPixel(image, x, y)
                    if ((color >> 16 & 255) + (color >> 8 & 255) + (color & 255)) > 384:
                        index = y * width + x
                        bits[index // 8] |= 1 << (7 - index % 8)
            encoded = base64.b64encode(zlib.compress(bits, 9)).decode()
            print(f'::notice title=Fixture dimensions::{width}x{height}', flush=True)
            for i in range(0, len(encoded), 3500):
                print(f'::notice title=Fixture screenshot {i//3500:03d}::{encoded[i:i+3500]}', flush=True)
        finally:
            x11.XDestroyImage(image)
    # The temporary GTK chooser has a "Select folder" button near the
    # lower-right. Xvfb has no window manager, so keyboard activation may not
    # reach the button; click only the verified fixture dialog by its geometry.
    chooser = next((int(w, 16) for w, title in windows if title == 'Select the extension directory.'), None)
    if chooser is None:
        raise SystemExit('未找到隔离文件夹对话框')
    root_id = ctypes.c_ulong()
    px, py = ctypes.c_int(), ctypes.c_int()
    width, height, border, depth = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
    if not x11.XGetGeometry(display, chooser, ctypes.byref(root_id), ctypes.byref(px), ctypes.byref(py), ctypes.byref(width), ctypes.byref(height), ctypes.byref(border), ctypes.byref(depth)):
        raise SystemExit('隔离对话框尺寸不可用')
    sx, sy, child = ctypes.c_int(), ctypes.c_int(), ctypes.c_ulong()
    if not x11.XTranslateCoordinates(display, chooser, root_id.value, 0, 0, ctypes.byref(sx), ctypes.byref(sy), ctypes.byref(child)):
        raise SystemExit('隔离对话框坐标不可用')
    if width.value < 200 or height.value < 100:
        raise SystemExit('隔离对话框尺寸异常')
    print(f'geometry={sx.value},{sy.value},{width.value},{height.value}', flush=True)
    xtst.XTestFakeMotionEvent(display, -1, sx.value + width.value - 65, sy.value + height.value - 70, 0)
    xtst.XTestFakeButtonEvent(display, 1, 1, 0)
    xtst.XTestFakeButtonEvent(display, 1, 0, 0)
    x11.XFlush(display)
finally:
    x11.XCloseDisplay(display)
