#!/usr/bin/env bash
# Local AI Desktop. Separate, CPU-only embedding process. No model downloads.
set -euo pipefail
root="$(cd -- "$(dirname -- "$0")/.." && pwd)"
model="${1:-$root/.local-work/embeddings/Qwen3-Embedding-0.6B-Q8_0.gguf}"
if [[ ! -r "$model" ]]; then
  printf 'Missing model %s. See docs/GRAPH_MEMORY.md\n' "$model" >&2
  exit 1
fi
export CUDA_VISIBLE_DEVICES="" GGML_VK_VISIBLE_DEVICES=""
exec "$root/runtime/llama/llama-server" --host 127.0.0.1 --port "${GRAPH_PORT:-18947}" \
  -m "$model" --alias "${GRAPH_MODEL:-Qwen3-Embedding-0.6B}" --embedding --pooling last \
  --device none -ngl 0 --no-kv-offload --no-op-offload -t "${GRAPH_THREADS:-3}" \
  -tb "${GRAPH_THREADS:-3}" -c 8192 -b 2048 -ub 2048
