# Test helper: run a command on a pseudo-terminal and answer "y" to every [y/N] question it
# asks on /dev/tty, so a --fix run of the doctor can be driven without a person.
# usage: python3 onpty.py COMMAND [ARGS...]
import os
import pty
import select
import sys

pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
buf = b''
while True:
    try:
        ready, _, _ = select.select([fd], [], [], 180)
        if not ready:
            break
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    sys.stdout.buffer.write(data)
    sys.stdout.flush()
    buf += data
    if buf.rstrip().endswith(b'[y/N]'):
        os.write(fd, b'y\n')
        buf = b''
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
