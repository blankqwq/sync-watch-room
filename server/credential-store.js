import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function readKey(path) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 32) throw new Error("Invalid credential key file");
    return readFileSync(file);
  } finally {
    closeSync(file);
  }
}

export function createCredentialStore(dataDir, filename) {
  const path = join(dataDir, filename);

  function getKey(create) {
    try {
      return readKey(path);
    } catch (error) {
      if (!create || error.code !== "ENOENT") throw new Error("无法读取凭证加密密钥");
    }
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}`;
      try {
        writeFileSync(temporary, randomBytes(32), { flag: "wx", mode: 0o600, flush: true });
        // Publish the complete key without replacing one created by another process.
        try { linkSync(temporary, path); } catch (error) { if (error.code !== "EEXIST") throw error; }
      } finally {
        rmSync(temporary, { force: true });
      }
      return readKey(path);
    } catch {
      throw new Error("无法创建凭证加密密钥");
    }
  }

  function encrypt(value, field, createKey = false) {
    const key = getKey(createKey);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(field));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((part) => part.toString("base64url")).join(".");
  }

  function decrypt(value, field) {
    const key = getKey(false);
    try {
      const [iv, tag, data] = value.split(".").map((part) => Buffer.from(part, "base64url"));
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(field));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("无法解密凭证");
    }
  }

  return { encrypt, decrypt };
}
