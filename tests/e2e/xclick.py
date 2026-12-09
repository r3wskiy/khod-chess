"""Real X11 pointer input for e2e (XTest via ctypes, no extra packages): python3 xclick.py <x> <y> [move-only]
Moves the pointer to (x, y) on $DISPLAY, waits, then clicks button 1 (unless «move-only»)."""
import ctypes, sys, time
x11 = ctypes.cdll.LoadLibrary('libX11.so.6')
xtst = ctypes.cdll.LoadLibrary('libXtst.so.6')
x11.XOpenDisplay.restype = ctypes.c_void_p
dpy = x11.XOpenDisplay(None)
if not dpy:
    sys.exit('no display')
x, y = int(sys.argv[1]), int(sys.argv[2])
for dx in (-6, -3, 0):  # a short path, like a real mouse
    xtst.XTestFakeMotionEvent(ctypes.c_void_p(dpy), -1, x + dx, y, 0)
    x11.XFlush(ctypes.c_void_p(dpy))
    time.sleep(0.08)
if len(sys.argv) < 4:
    xtst.XTestFakeButtonEvent(ctypes.c_void_p(dpy), 1, 1, 0)
    x11.XFlush(ctypes.c_void_p(dpy))
    time.sleep(0.05)
    xtst.XTestFakeButtonEvent(ctypes.c_void_p(dpy), 1, 0, 0)
    x11.XFlush(ctypes.c_void_p(dpy))
x11.XCloseDisplay(ctypes.c_void_p(dpy))
