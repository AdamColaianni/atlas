"""Asks an X11 window to close, the way a window manager's close button does.

    python3 close-window.py <window id> [<window id> ...]

It sends the window the WM_DELETE_WINDOW message directly, so it works under
any window manager (xdotool's `windowquit` and `wmctrl -c` ask the window
manager to do it, and a small one may not answer that request).
Nothing is clicked or typed, and the window does not need the focus.
"""
import ctypes
import ctypes.util
import sys


class ClientMessage(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", ctypes.c_long * 5),
    ]


class Event(ctypes.Union):
    # An XEvent is as large as 24 longs, whatever it holds.
    _fields_ = [("message", ClientMessage), ("pad", ctypes.c_long * 24)]


def main() -> int:
    x11 = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XInternAtom.restype = ctypes.c_ulong
    x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(Event)]
    x11.XFlush.argtypes = [ctypes.c_void_p]
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    display = x11.XOpenDisplay(None)
    if not display:
        print("close-window: no display", file=sys.stderr)
        return 1
    protocols = x11.XInternAtom(display, b"WM_PROTOCOLS", 0)
    delete = x11.XInternAtom(display, b"WM_DELETE_WINDOW", 0)
    for text in sys.argv[1:]:
        window = int(text, 0)
        event = Event()
        event.message.type = 33  # ClientMessage
        event.message.send_event = 1
        event.message.display = display
        event.message.window = window
        event.message.message_type = protocols
        event.message.format = 32
        event.message.data[0] = delete
        event.message.data[1] = 0  # CurrentTime
        x11.XSendEvent(display, window, 0, 0, ctypes.byref(event))
    x11.XFlush(display)
    x11.XCloseDisplay(display)
    return 0


sys.exit(main())
