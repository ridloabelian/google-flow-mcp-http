import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export interface DetectedImageFormat {
  ext: "png" | "jpg" | "webp" | "gif";
  mimeType: string;
}

export interface SavedReferenceImage {
  filename: string;
  localPath: string;
  bytes: number;
  mimeType: string;
  sha256: string;
}

export function detectImageFormat(buf: Buffer): DetectedImageFormat | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: "png", mimeType: "image/png" };
  }

  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mimeType: "image/jpeg" };
  }

  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mimeType: "image/webp" };
  }

  if (buf.length >= 6) {
    const header = buf.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") {
      return { ext: "gif", mimeType: "image/gif" };
    }
  }

  return null;
}

function parseIpv6Hextets(ip: string): number[] | null {
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4Part = working.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Part)) return null;
    const octets = ipv4Part.split(".").map((n) => Number.parseInt(n, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const parts = working.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (parts.length === 2 && missing < 0) return null;

  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;

  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

export function isPrivateIpAddress(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (net.isIP(clean) === 0) return true;

  if (net.isIPv4(clean)) {
    const [a, b, c] = clean.split(".").map((n) => Number.parseInt(n, 10));
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }

  const hextets = parseIpv6Hextets(clean);
  if (!hextets) return true;

  const allZeroExceptLast = hextets.slice(0, 7).every((h) => h === 0);
  if (allZeroExceptLast && (hextets[7] === 0 || hextets[7] === 1)) {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:w.x.y.z)
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const ipv4 = [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ].join(".");
    return isPrivateIpAddress(ipv4);
  }

  const g0 = hextets[0];
  if (g0 >= 0xfc00 && g0 <= 0xfdff) return true; // ULA fc00::/7
  if (g0 >= 0xfe80 && g0 <= 0xfebf) return true; // Link-local fe80::/10
  if ((g0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  if (g0 === 0x0064 && hextets[1] === 0xff9b) return true; // NAT64
  if (g0 === 0x2001 && hextets[1] === 0x0db8) return true; // Documentation
  return false;
}

export async function assertSafeReferenceUrl(
  rawUrl: string,
  allowPrivateUrls: boolean,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_REFERENCE_URL: Invalid reference image URL "${rawUrl}".`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("UNSAFE_REFERENCE_URL: Reference URLs with embedded credentials are not allowed.");
  }

  if (parsed.protocol !== "https:" && !(allowPrivateUrls && parsed.protocol === "http:")) {
    throw new Error(
      `UNSAFE_REFERENCE_URL: Reference URL protocol "${parsed.protocol}" is blocked (use https:, or enable FLOW_ALLOW_PRIVATE_REFERENCE_URLS=true for local http).`,
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("INVALID_REFERENCE_URL: Reference URL hostname is missing.");
  }

  if (!allowPrivateUrls) {
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal")
    ) {
      throw new Error(`UNSAFE_REFERENCE_URL: Blocked private/local hostname "${hostname}".`);
    }

    if (net.isIP(hostname) !== 0) {
      if (isPrivateIpAddress(hostname)) {
        throw new Error(`UNSAFE_REFERENCE_URL: Blocked private or loopback IP "${hostname}".`);
      }
    } else {
      let resolved: Array<{ address: string }>;
      try {
        resolved = await dns.lookup(hostname, { all: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`UNSAFE_REFERENCE_URL: DNS resolution failed for "${hostname}": ${msg}`);
      }
      if (!resolved || resolved.length === 0) {
        throw new Error(`UNSAFE_REFERENCE_URL: Hostname "${hostname}" did not resolve to any IP.`);
      }
      for (const entry of resolved) {
        if (isPrivateIpAddress(entry.address)) {
          throw new Error(
            `UNSAFE_REFERENCE_URL: Hostname "${hostname}" resolved to private/loopback IP "${entry.address}".`,
          );
        }
      }
    }
  }

  return parsed;
}

export function saveReferenceImageBuffer(params: {
  uploadsDirAbs: string;
  buffer: Buffer;
  maxBytes: number;
  filenameHint?: string;
}): SavedReferenceImage {
  const { uploadsDirAbs, buffer, maxBytes } = params;
  if (buffer.byteLength === 0) {
    throw new Error("INVALID_REFERENCE_IMAGE: Reference image payload is empty.");
  }
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `REFERENCE_TOO_LARGE: Reference image size (${buffer.byteLength} bytes) exceeds max limit (${maxBytes} bytes).`,
    );
  }

  const detected = detectImageFormat(buffer);
  if (!detected) {
    throw new Error(
      "INVALID_REFERENCE_IMAGE: Unrecognized image magic bytes (supported: PNG, JPEG, WebP, GIF).",
    );
  }

  fs.mkdirSync(uploadsDirAbs, { recursive: true });
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const filename = `ref_${sha256.slice(0, 12)}.${detected.ext}`;
  const localPath = path.join(uploadsDirAbs, filename);

  if (!fs.existsSync(localPath)) {
    const tmpPath = `${localPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, localPath);
  }

  return {
    filename,
    localPath,
    bytes: buffer.byteLength,
    mimeType: detected.mimeType,
    sha256,
  };
}

export function saveReferenceImageBase64(params: {
  uploadsDirAbs: string;
  imageBase64: string;
  maxBytes: number;
  filenameHint?: string;
}): SavedReferenceImage {
  const trimmed = params.imageBase64.trim();
  let rawBase64 = trimmed;
  if (trimmed.startsWith("data:")) {
    const match = trimmed.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,([\s\S]+)$/i);
    if (!match) {
      throw new Error(
        "INVALID_REFERENCE_IMAGE: Data URL must have an image/*;base64,<data> header.",
      );
    }
    rawBase64 = match[1];
  }

  const compact = rawBase64.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new Error("INVALID_REFERENCE_IMAGE: Malformed base64 image string.");
  }

  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > params.maxBytes + 3) {
    throw new Error(
      `REFERENCE_TOO_LARGE: Decoded base64 image (~${estimatedBytes} bytes) exceeds max limit (${params.maxBytes} bytes).`,
    );
  }

  const buffer = Buffer.from(compact, "base64");
  return saveReferenceImageBuffer({
    uploadsDirAbs: params.uploadsDirAbs,
    buffer,
    maxBytes: params.maxBytes,
    filenameHint: params.filenameHint,
  });
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLengthRaw = response.headers.get("content-length");
  if (contentLengthRaw) {
    const declared = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `REFERENCE_TOO_LARGE: Remote image Content-Length (${declared} bytes) exceeds max limit (${maxBytes} bytes).`,
      );
    }
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `REFERENCE_TOO_LARGE: Remote image (${buf.byteLength} bytes) exceeds max limit (${maxBytes} bytes).`,
      );
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `REFERENCE_TOO_LARGE: Remote image stream exceeded max limit (${maxBytes} bytes).`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  }

  return Buffer.concat(chunks, total);
}

export async function fetchReferenceImageUrl(params: {
  uploadsDirAbs: string;
  url: string;
  maxBytes: number;
  allowPrivateUrls: boolean;
  filenameHint?: string;
  timeoutMs?: number;
}): Promise<SavedReferenceImage> {
  const timeoutMs = params.timeoutMs ?? 20_000;
  const maxRedirects = 3;
  let currentUrl = params.url;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafeReferenceUrl(currentUrl, params.allowPrivateUrls);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(safeUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "image/png, image/jpeg, image/webp, image/gif, image/*;q=0.8",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new Error(
            `REFERENCE_FETCH_FAILED: HTTP ${response.status} redirect missing Location header.`,
          );
        }
        if (hop === maxRedirects) {
          throw new Error("REFERENCE_FETCH_FAILED: Exceeded maximum redirect hops (3).");
        }
        currentUrl = new URL(location, safeUrl).toString();
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          `REFERENCE_FETCH_FAILED: HTTP ${response.status} while fetching reference image.`,
        );
      }

      const buffer = await readResponseWithLimit(response, params.maxBytes);
      return saveReferenceImageBuffer({
        uploadsDirAbs: params.uploadsDirAbs,
        buffer,
        maxBytes: params.maxBytes,
        filenameHint: params.filenameHint,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`REFERENCE_FETCH_FAILED: Timed out after ${timeoutMs}ms fetching reference image.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error("REFERENCE_FETCH_FAILED: Unexpected redirect loop.");
}

export function validateLocalReferencePath(rawPath: string, maxBytes: number): string {
  const absPath = path.resolve(rawPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`REFERENCE_MISSING: Reference file not found at ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`INVALID_REFERENCE_IMAGE: Reference path is not a regular file: ${absPath}`);
  }
  if (stat.size === 0) {
    throw new Error(`INVALID_REFERENCE_IMAGE: Reference file is empty: ${absPath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `REFERENCE_TOO_LARGE: Reference file (${stat.size} bytes) exceeds max limit (${maxBytes} bytes).`,
    );
  }
  return absPath;
}
