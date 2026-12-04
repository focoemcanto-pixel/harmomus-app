import { env, pipeline } from "@huggingface/transformers";

env.allowLocalModels = false;
if (env.backends.onnx.wasm) {
  env.backends.onnx.wasm.numThreads = 1;
}

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<Float32Array>) => void) | null;
  postMessage: (message: { kind: "processing" | "done" | "error"; text?: string }) => void;
};

worker.onmessage = async ({ data }) => {
  try {
    const transcribe = await pipeline("automatic-speech-recognition", "Xenova/whisper-tiny", {
      dtype: "q8",
      device: "wasm",
    });
    worker.postMessage({ kind: "processing" });
    const output = await transcribe(data, {
      language: "portuguese",
      task: "transcribe",
      chunk_length_s: 25,
      stride_length_s: 4,
      return_timestamps: true,
    });
    const result = Array.isArray(output) ? output[0] : output;
    const text = result?.chunks?.map((chunk) => chunk.text.trim()).filter(Boolean).join("\n") || result?.text.trim();
    worker.postMessage(text ? { kind: "done", text } : { kind: "error" });
  } catch {
    worker.postMessage({ kind: "error" });
  }
};
