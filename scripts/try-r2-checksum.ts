// Whether R2 refuses bytes that don't match the SHA-256 signed into a PUT (githost/githost#601): Git LFS files go
// straight to R2, so what's stored is only as true as this. Puts and deletes one object of 5 bytes under
// tmp/try-checksum/. Reads R2_S3_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, prints none of them.
//
//   node scripts/try-r2-checksum.ts
import { createHash, randomUUID } from "node:crypto";
import { directR2, presign, presignPut } from "../packages/lib/src/presign.ts";

const r2 = directR2(process.env);
if (r2 === undefined) throw new Error("set the four R2 settings");

const key = `tmp/try-checksum/${randomUUID()}`;
const bytes = "hello";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const signed = await presignPut(r2, key, 5, sha(bytes), new Date(), 300);
const other = Buffer.from(sha("other"), "hex").toString("base64");

const put = async (headers: Record<string, string>, body: string) => {
  const res = await fetch(signed.url, { method: "PUT", headers, body });
  const code = /<Code>([^<]*)/.exec(await res.text())?.[1] ?? "";
  return `${String(res.status)} ${code}`.trim();
};
const object = async (method: string, headers: Record<string, string> = {}) => {
  const url = new URL(r2.endpoint);
  url.pathname = `/${r2.bucket}/${key}`;
  const to = await presign({
    method,
    url,
    headers,
    region: "auto",
    service: "s3",
    credentials: r2,
    at: new Date(),
    expires: 300,
  });
  return await fetch(to, { method, headers });
};

console.log(
  "other bytes, the signed hash:   ",
  await put(signed.headers, "jello"),
);
console.log("the right bytes, no hash:       ", await put({}, bytes));
console.log("other bytes, no hash:           ", await put({}, "jello"));
console.log(
  "other bytes, their own hash:    ",
  await put(
    {
      "x-amz-checksum-sha256": Buffer.from(sha("jello"), "hex").toString(
        "base64",
      ),
    },
    "jello",
  ),
);
console.log(
  "the right bytes, another hash:  ",
  await put({ "x-amz-checksum-sha256": other }, bytes),
);
console.log(
  "stored after all of those:      ",
  (await object("HEAD")).status === 404 ? "nothing" : "SOMETHING",
);
console.log(
  "the right bytes, the signed hash:",
  await put(signed.headers, bytes),
);
const kept = await object("HEAD", { "x-amz-checksum-mode": "ENABLED" });
console.log("stored after that:              ", kept.status);
console.log(
  "R2 says what its hash is:       ",
  kept.headers.get("x-amz-checksum-sha256") ===
    signed.headers["x-amz-checksum-sha256"]
    ? "yes"
    : "no",
);
console.log(
  "deleted:                        ",
  (await object("DELETE")).status,
);
