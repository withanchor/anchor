# A stand-in terminal: runs a command on a pseudo-terminal of its own, as a terminal window does.
#
#   python3 terminal.py <command> [argument ...]
#
# What the command writes to its terminal comes out on standard output. Each
# line on standard input is one instruction, as JSON:
#
#   {"type": "text"}   type this, as at a keyboard ("\r" is Enter, "\u0003" is Ctrl-C)
#   {"close": true}    close the terminal, as closing its window does, and end
#
# Used by the tests on macOS and Linux only. It knows nothing of what is typed.
import json
import os
import pty
import select
import sys

pid, master = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])

pending = b""
while True:
    ready, _, _ = select.select([master, 0], [], [])
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        got = os.read(0, 65536)
        if not got:
            break
        pending += got
        closing = False
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            said = json.loads(line)
            if said.get("close"):
                closing = True
                break
            os.write(master, said["type"].encode())
        if closing:
            break
# The system tells the session on this terminal that it is gone: the hang-up.
os.close(master)
os.waitpid(pid, 0)
