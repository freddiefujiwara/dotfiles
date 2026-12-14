#!/usr/bin/env python3
"""Draw key list wallpaper and set it as X root pixmap via libX11."""
from PIL import Image, ImageDraw, ImageFont
import ctypes, pathlib

W, H = 1920, 1080
img = Image.new("RGB", (W, H), (18, 18, 24))
d = ImageDraw.Draw(img)
font_path = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
title = ImageFont.truetype(font_path, 44)
body = ImageFont.truetype(font_path, 32)
small = ImageFont.truetype(font_path, 24)
d.text((140, 80), "ThinkPad Keys", font=title, fill=(240, 240, 240))
lines = [
    ("Windows + Enter", "Open terminal (screen 3)"),
    ("Windows + d", "App search"),
    ("Windows + 1", "Chrome (screen 1)"),
    ("Windows + 2", "Viber (screen 2)"),
    ("Windows + 3", "Terminal (screen 3)"),
    ("Windows + number", "Switch screen"),
    ("Windows + Shift + number", "Move app to that screen"),
    ("Windows + Shift + q", "Close current app"),
    ("Windows + Shift + x", "Lock screen"),
    ("Print", "Screenshot (full)"),
    ("Windows + Shift + s", "Screenshot (select area)"),
    ("Volume keys / Windows + PgUp/PgDn", "Volume"),
    ("Windows + F5 / F6", "Brightness"),
]
y = 180
for key, desc in lines:
    d.text((140, y), key, font=body, fill=(140, 200, 255))
    d.text((760, y), desc, font=body, fill=(230, 230, 230))
    y += 58
d.text((140, y + 30), "One app per screen, maximized. No split windows.",
       font=small, fill=(160, 160, 170))
out = pathlib.Path.home()/".config/i3/wallpaper.png"
img.save(out)

x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
disp = x11.XOpenDisplay(None)
assert disp, "cannot open display"
screen = x11.XDefaultScreen(ctypes.c_void_p(disp))
root = x11.XRootWindow(ctypes.c_void_p(disp), screen)
depth = x11.XDefaultDepth(ctypes.c_void_p(disp), screen)
visual = x11.XDefaultVisual(ctypes.c_void_p(disp), screen)
pixmap = x11.XCreatePixmap(ctypes.c_void_p(disp), root, W, H, depth)
gc = x11.XCreateGC(ctypes.c_void_p(disp), pixmap, 0, None)
raw = img.convert("RGBX").tobytes()
# XImage struct: allocate generously
class XImage(ctypes.Structure):
    _fields_ = [("width", ctypes.c_int), ("height", ctypes.c_int),
                ("xoffset", ctypes.c_int), ("format", ctypes.c_int),
                ("data", ctypes.c_char_p), ("byte_order", ctypes.c_int),
                ("bitmap_unit", ctypes.c_int), ("bitmap_bit_order", ctypes.c_int),
                ("bitmap_pad", ctypes.c_int), ("depth", ctypes.c_int),
                ("bytes_per_line", ctypes.c_int), ("bits_per_pixel", ctypes.c_int),
                ("red_mask", ctypes.c_ulong), ("green_mask", ctypes.c_ulong),
                ("blue_mask", ctypes.c_ulong), ("obdata", ctypes.c_void_p)]
x11.XCreateImage.restype = ctypes.POINTER(XImage)
buf = ctypes.create_string_buffer(raw, len(raw))
image = x11.XCreateImage(ctypes.c_void_p(disp), visual, depth, 2, 0,
                         buf, W, H, 32, W * 4)
assert image, "XCreateImage failed"
x11.XPutImage(ctypes.c_void_p(disp), pixmap, gc, image, 0, 0, 0, 0, W, H)
atom = x11.XInternAtom(ctypes.c_void_p(disp), b"_XROOTPMAP_ID", False)
pix = ctypes.c_ulong(pixmap)
x11.XChangeProperty(ctypes.c_void_p(disp), root, atom, 20, 32, 0,
                    ctypes.byref(pix), 1)  # XA_PIXMAP=20, PropModeReplace=0
x11.XSetWindowBackgroundPixmap(ctypes.c_void_p(disp), root, pixmap)
x11.XClearWindow(ctypes.c_void_p(disp), root)
x11.XFlush(ctypes.c_void_p(disp))
x11.XSetCloseDownMode(ctypes.c_void_p(disp), 1)  # RetainPermanent
x11.XCloseDisplay(ctypes.c_void_p(disp))
print("wallpaper set", out)
