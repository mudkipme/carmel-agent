# Runs one command inside a runner container. The command arrives on stdin as a
# length-prefixed JSON object, which keeps secrets out of process arguments and
# avoids the host shell's quoting rules and argument limits.
import ctypes, fcntl, json, os, pty, select, signal, struct, sys, termios


def read_exactly(count):
    data = b""
    while len(data) < count:
        chunk = os.read(0, count - len(data))
        if not chunk:
            os._exit(125)
        data += chunk
    return data


spec = json.loads(read_exactly(struct.unpack(">I", read_exactly(4))[0]))


def execute():
    # Python ignores these signals, and ignored signals survive an exec.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
    PR_SET_NO_NEW_PRIVS = 38
    if ctypes.CDLL(None).prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        os.write(2, b"Unable to drop privileges for the sandboxed command\n")
        os._exit(126)
    for entry in spec["env"]:
        name, _, value = entry.partition("=")
        os.environ[name] = value
    try:
        os.chdir(spec["cwd"])
        os.execvpe(spec["cmd"][0], spec["cmd"], os.environ)
    except FileNotFoundError as error:
        os.write(2, f"{error}\n".encode())
        os._exit(127)
    except OSError as error:
        os.write(2, f"{error}\n".encode())
        os._exit(126)


def exit_code(status):
    code = os.waitstatus_to_exitcode(status)
    return code if code >= 0 else 128 - code


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data) :]


# In terminal mode, stdin carries frames of a type byte, a 32-bit length, and a
# payload: keyboard input (0) or a new size as rows and columns (1).
def run_terminal():
    child, terminal = pty.fork()
    if child == 0:
        execute()
    os.set_blocking(terminal, False)
    incoming = b""
    typed = b""
    connected = True
    status = None
    while True:
        readable, writable, _ = select.select(
            [terminal] + ([0] if connected and len(typed) < 65536 else []),
            [terminal] if typed else [],
            [],
            0 if status is not None else 1,
        )
        if terminal in readable:
            try:
                output = os.read(terminal, 65536)
            except OSError:
                output = b""
            if not output:
                break
            write_all(1, output)
        elif status is not None:
            break
        if terminal in writable:
            try:
                typed = typed[os.write(terminal, typed) :]
            except BlockingIOError:
                pass
            except OSError:
                typed = b""
        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                connected = False
                try:
                    os.killpg(child, signal.SIGHUP)
                except ProcessLookupError:
                    pass
            incoming += chunk
            while len(incoming) >= 5:
                kind, length = struct.unpack(">BI", incoming[:5])
                if len(incoming) < 5 + length:
                    break
                payload, incoming = incoming[5 : 5 + length], incoming[5 + length :]
                if kind == 0:
                    typed += payload
                elif kind == 1:
                    rows, columns = struct.unpack(">HH", payload)
                    size = struct.pack("HHHH", rows, columns, 0, 0)
                    fcntl.ioctl(terminal, termios.TIOCSWINSZ, size)
        if status is None:
            done, result = os.waitpid(child, os.WNOHANG)
            if done:
                status = result
    if status is None:
        status = os.waitpid(child, 0)[1]
    os._exit(exit_code(status))


if spec["tty"]:
    run_terminal()
if not spec["stdin"]:
    os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
execute()
