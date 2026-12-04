import { GetObjectCommand } from "@aws-sdk/client-s3";

import { r2BucketName, r2Client } from "@/lib/r2/client";
import { getPrivateProductionAudio, isPrivateProductionAudio } from "@/lib/r2/private-production-audio";

export interface AudioRange {
  start: number;
  end?: number;
  suffix?: number;
}

function serializeAudioRange(range?: AudioRange) {
  if (!range) return undefined;
  if (range.suffix) return `bytes=-${range.suffix}`;
  return `bytes=${range.start}-${range.end ?? ""}`;
}

export async function getAudioStream(key: string, range?: AudioRange) {
  if (isPrivateProductionAudio(key)) return getPrivateProductionAudio(key, range);

  const response = await r2Client.send(
    new GetObjectCommand({
      Bucket: r2BucketName,
      Key: key,
      Range: serializeAudioRange(range),
    }),
  );

  if (!response.Body) throw new Error("Stream de áudio não encontrado no R2.");

  return response;
}
