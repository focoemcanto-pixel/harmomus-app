import { getCloudflareContext } from "@opennextjs/cloudflare";

import type { AudioRange } from "@/lib/r2/get-audio-stream";

type StoredAudioMetadata = {
  size: number;
  httpEtag: string;
  uploaded: Date;
};

type PrivateAudioBucket = {
  head(key: string): Promise<StoredAudioMetadata | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<(StoredAudioMetadata & { body: ReadableStream<Uint8Array> }) | null>;
};

export function isPrivateProductionAudio(key: string) {
  return /^incoming\/[a-z0-9]+(?:-[a-z0-9]+)*\/(soprano|contralto|tenor|todos)\.mp3$/.test(key);
}

export function resolvePrivateAudioRange(range: AudioRange, size: number) {
  const start = range.suffix ? Math.max(0, size - range.suffix) : range.start;
  const end = range.suffix ? size - 1 : Math.min(range.end ?? size - 1, size - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new Error("Audio range not satisfiable");
  }
  return { start, end, length: end - start + 1 };
}

export async function getPrivateProductionAudio(key: string, range?: AudioRange) {
  const { env } = getCloudflareContext();
  const bucket = (env as unknown as { HARMOMUS_SYNC_INBOX?: PrivateAudioBucket }).HARMOMUS_SYNC_INBOX;
  if (!bucket) throw new Error("Private audio bucket unavailable");

  const metadata = range ? await bucket.head(key) : null;
  if (range && !metadata) throw new Error("Private audio unavailable");
  const slice = range && metadata ? resolvePrivateAudioRange(range, metadata.size) : null;
  const object = await bucket.get(key, slice ? { range: { offset: slice.start, length: slice.length } } : undefined);
  if (!object) throw new Error("Private audio unavailable");

  return {
    Body: { transformToWebStream: () => object.body },
    ContentType: "audio/mpeg",
    ContentLength: slice?.length ?? object.size,
    ContentRange: slice ? `bytes ${slice.start}-${slice.end}/${object.size}` : undefined,
    ETag: object.httpEtag,
    LastModified: object.uploaded,
  };
}
