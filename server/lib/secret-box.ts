import crypto from "node:crypto";
import { config } from "../config";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";

function deriveKey(): Buffer {
  return crypto
    .createHash("sha256")
    .update(`kasir-ai-secret:${config.jwtSecret}`, "utf8")
    .digest();
}

/**
 * Mengenkripsi rahasia (API key LLM) dengan AES-256-GCM. Kunci diturunkan dari
 * JWT_SECRET sehingga database tidak pernah menyimpan API key dalam bentuk asli.
 */
export function encryptSecret(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, deriveKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), encrypted.toString("base64")].join(":");
}

/**
 * Mengembalikan null bila payload rusak, bukan format yang dikenal, atau kunci
 * server sudah berubah. Pemanggil dapat meminta pengguna memasukkan ulang key.
 */
export function decryptSecret(payload: string): string | null {
  try {
    const [version, ivBase64, tagBase64, dataBase64] = payload.split(":");
    if (version !== VERSION || !ivBase64 || !tagBase64 || !dataBase64) return null;

    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      deriveKey(),
      Buffer.from(ivBase64, "base64"),
    );
    decipher.setAuthTag(Buffer.from(tagBase64, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataBase64, "base64")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}
