// How long R2 takes to copy a file of 5 GB inside itself (githost/githost#601): a repository started from a template
// has its files in Git LFS copied, and 5 GB is the most one may be. Sends 100 MB, has R2 make 5 GB of it, times one
// CopyObject, and deletes all three objects, under tmp/try-copy/. Reads R2_S3_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID
// and R2_SECRET_ACCESS_KEY, prints none of them.
//
//   node scripts/try-r2-copy.ts
import { randomUUID } from "node:crypto";
import { directR2, presign } from "../packages/lib/src/presign.ts";

const r2 = directR2(process.env);
if (r2 === undefined) throw new Error("set the four R2 settings");

const PART = 100_000_000;
const PARTS = 50;
const folder = `tmp/try-copy/${randomUUID()}`;
const [part, whole, copy] = [
  `${folder}/part`,
  `${folder}/whole`,
  `${folder}/copy`,
];

interface Ask {
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array<ArrayBuffer> | string;
}

/** One request of R2's S3 API: its answer's text. S3 may say a copy failed in a 200's body. */
async function ask(method: string, key: string, a: Ask = {}): Promise<string> {
  const url = new URL(r2?.endpoint ?? "");
  url.pathname = `/${r2?.bucket ?? ""}/${key}`;
  if (r2 === undefined) throw new Error("no R2");
  const { headers = {}, query = {}, body } = a;
  const to = await presign({
    method,
    url,
    headers,
    query,
    region: "auto",
    service: "s3",
    credentials: r2,
    at: new Date(),
    expires: 3600,
  });
  const res = await fetch(to, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await res.text();
  if (!res.ok || text.includes("<Error>"))
    throw new Error(
      `${method}: ${String(res.status)} ${/<Code>([^<]*)/.exec(text)?.[1] ?? ""}`,
    );
  return text;
}

/** What `name` holds in an answer's XML. */
function told(xml: string, name: string): string {
  const value = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  if (value === undefined) throw new Error(`R2 didn't say its ${name}`);
  return value;
}

const from = (key: string) => ({
  "x-amz-copy-source": `/${r2.bucket}/${key}`,
});

let uploadId: string | undefined;
try {
  await ask("PUT", part, { body: new Uint8Array(PART) });
  uploadId = told(
    await ask("POST", whole, { query: { uploads: "" } }),
    "UploadId",
  );
  const query = { uploadId };
  const parts: string[] = [];
  for (let n = 1; n <= PARTS; n++) {
    const said = await ask("PUT", whole, {
      query: { ...query, partNumber: String(n) },
      headers: from(part),
    });
    parts.push(
      `<Part><PartNumber>${String(n)}</PartNumber><ETag>${told(said, "ETag")}</ETag></Part>`,
    );
  }
  await ask("POST", whole, {
    query,
    body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
  });
  uploadId = undefined;
  const began = Date.now();
  await ask("PUT", copy, { headers: from(whole) });
  console.log(
    `5 GB copied in ${((Date.now() - began) / 1000).toFixed(1)} s by one CopyObject`,
  );
} finally {
  if (uploadId !== undefined)
    await ask("DELETE", whole, { query: { uploadId } });
  for (const key of [part, whole, copy]) await ask("DELETE", key);
  console.log("deleted what it made");
}
