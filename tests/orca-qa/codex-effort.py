"""Read configuration from a signed-out Codex app server, then reap it."""

import json
import selectors
import subprocess
import sys
import time


def read_config(command):
    deadline = time.monotonic() + 18
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        try:
            with selectors.DefaultSelector() as ready:
                ready.register(child.stdout, selectors.EVENT_READ)
                request = {"id": 1, "method": "initialize",
                           "params": {"clientInfo": {"name": "effort-check", "version": "1"}}}
                child.stdin.write(json.dumps(request).encode() + b"\n")
                child.stdin.flush()
                buffer = b""
                while ready.select(max(0, deadline - time.monotonic())) and time.monotonic() < deadline:
                    data = child.stdout.read1(65536)
                    if not data:
                        break
                    buffer += data
                    while b"\n" in buffer:
                        line, buffer = buffer.split(b"\n", 1)
                        packet = json.loads(line)
                        if packet.get("id") == 1 and "result" in packet:
                            child.stdin.write(b'{"method":"initialized"}\n'
                                              b'{"id":2,"method":"config/read","params":{"includeLayers":false}}\n')
                            child.stdin.flush()
                        if packet.get("id") == 2:
                            return {"model_reasoning_effort": packet["result"]["config"]["model_reasoning_effort"]}
            raise SystemExit("Codex config response unavailable")
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


if __name__ == "__main__":
    print(json.dumps(read_config(sys.argv[1:])))
