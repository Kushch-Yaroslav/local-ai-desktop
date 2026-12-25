#!/usr/bin/env python3
"""Local AI Desktop. Linux CPU and resident memory benchmark for a dedicated test server."""
from pathlib import Path
import json
import os
import statistics
import subprocess
import time
import urllib.request

root = Path(__file__).resolve().parents[1]
port = 18948
client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
base = f"http://127.0.0.1:{port}"
server = subprocess.Popen(
    [str(root / "scripts/graph-embeddings-cpu.sh")],
    env={**os.environ, "GRAPH_PORT": str(port)},
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)


def cpu_seconds():
    fields = Path(f"/proc/{server.pid}/stat").read_text().split()
    return (int(fields[13]) + int(fields[14])) / os.sysconf("SC_CLK_TCK")


try:
    for attempt in range(100):
        if server.poll() is not None:
            raise RuntimeError("Cannot start CPU server. Check model and port 18948.")
        try:
            with client.open(base + "/health", timeout=1) as response:
                if response.status == 200:
                    break
        except OSError:
            time.sleep(0.2)
    else:
        raise TimeoutError("Model did not load")

    times = []
    cpu = cpu_seconds()
    start = time.monotonic()
    for batch in range(25):
        texts = [
            f"Проверка модуля cache_{batch * 4 + i}.rs after database migration"
            for i in range(4)
        ]
        payload = json.dumps({"input": texts, "model": "Qwen3-Embedding-0.6B"}).encode()
        request = urllib.request.Request(base + "/v1/embeddings", payload,
                                         {"Content-Type": "application/json"})
        t = time.monotonic()
        with client.open(request, timeout=15) as response:
            vectors = json.load(response)["data"]
            assert len(vectors) == 4 and all(len(v["embedding"]) == 1024 for v in vectors)
        times.append((time.monotonic() - t) * 1000)
    duration = time.monotonic() - start
    print(f"100 texts: {duration:.2f}s, {100/duration:.2f} texts/s, "
          f"CPU {(cpu_seconds()-cpu)/duration*100:.1f}% (100% = one core)")
    print(f"batch P50 {statistics.median(times):.1f} ms P95 {sorted(times)[23]:.1f} ms")
    print(next(line for line in Path(f"/proc/{server.pid}/status").read_text().splitlines()
               if line.startswith("VmHWM")))
    print(f"server pid {server.pid}")
    if Path("/usr/bin/nvidia-smi").exists():
        subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv"],
                       check=False)
finally:
    server.terminate()
    server.wait(timeout=15)
