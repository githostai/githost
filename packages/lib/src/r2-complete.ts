// An upload in parts, finished. R2 takes a complete once: when it worked and its answer, or the write after it, was
// lost, R2 refuses the next one, though every byte is there (githost#858).
import type {
  R2Bucket,
  R2Object,
  R2UploadedPart,
} from "@cloudflare/workers-types";

/**
 * The object `parts` make at `key`, or the one an earlier complete made there. For a key only this upload writes.
 * R2's refusal throws where there's no object. One call, and one more after a refusal.
 */
async function completeUpload(
  bucket: Pick<R2Bucket, "head" | "resumeMultipartUpload">,
  upload: { readonly key: string; readonly uploadId: string },
  parts: readonly R2UploadedPart[],
): Promise<R2Object> {
  try {
    return await bucket
      .resumeMultipartUpload(upload.key, upload.uploadId)
      .complete(parts.map((p) => ({ ...p })));
  } catch (error) {
    const there = await bucket.head(upload.key).catch(() => null);
    if (there === null) throw error;
    return there;
  }
}

export { completeUpload };
