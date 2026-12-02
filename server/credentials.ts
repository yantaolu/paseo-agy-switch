import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** macOS 登录钥匙串中 agy 官方使用的 service / account 名称 */
const KEYCHAIN_SERVICE = "gemini";
const KEYCHAIN_ACCOUNT = "antigravity";
/** go-keyring 写入 macOS 钥匙串时使用的 base64 信封前缀 */
const GO_KEYRING_BASE64_PREFIX = "go-keyring-base64:";

/** Linux / SSH 模式下 agy 官方的 OAuth 凭据文件路径 */
export function oauthTokenFilePath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export interface CredentialSnapshot {
  storage: "macos-keychain" | "file";
  /** macOS 保存 `security -w` 原始输出（便于无损还原 hex/utf8），文件模式保存 base64 */
  encoding: "keychain-w" | "base64";
  payload: string;
}

export function currentStorageKind(): "macos-keychain" | "file" {
  // 在 macOS 桌面环境下 agy 默认使用登录钥匙串，SSH 或显式强制文件存储时落盘文件
  if (
    process.platform === "darwin" &&
    !process.env.SSH_CONNECTION &&
    process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1"
  ) {
    return "macos-keychain";
  }
  return "file";
}

/**
 * 将 `security find-generic-password -w` 的输出无损转为供 `-X` 写入的十六进制串。
 * 当钥匙串原始字节含换行或非打印字符时，macOS `security -w` 会直接返回偶数长度的十六进制串；
 * 否则返回原 UTF-8 字符串，需手动按 UTF-8 转 hex。
 */
export function keychainOutputToHex(raw: string): string {
  const isEvenHex = raw.length >= 2 && raw.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(raw);
  if (isEvenHex) {
    const decoded = Buffer.from(raw, "hex");
    // 若解码后包含换行/控制字节或以 JSON 对象开头，说明 `security -w` 本身输出的就是 hex 编码
    const hasNonPrintable = decoded.some((byte) => byte < 0x20 || byte > 0x7e);
    const looksLikeJson = decoded.toString("utf8").trimStart().startsWith("{");
    if (hasNonPrintable || looksLikeJson) {
      return raw.toLowerCase();
    }
  }
  return Buffer.from(raw, "utf8").toString("hex");
}

/** 将快照转为写入 macOS 钥匙串所需的十六进制串（文件快照自动套用 go-keyring-base64 信封） */
export function credentialToKeychainHex(snapshot: CredentialSnapshot): string {
  if (snapshot.encoding === "keychain-w") {
    return keychainOutputToHex(snapshot.payload);
  }
  const envelope = `${GO_KEYRING_BASE64_PREFIX}${snapshot.payload}`;
  return Buffer.from(envelope, "utf8").toString("hex");
}

/** 将快照还原为文件存储所需的原始 JSON 字节（自动解开 go-keyring-base64 信封） */
export function credentialToFileBytes(snapshot: CredentialSnapshot): Buffer {
  if (snapshot.encoding === "base64") {
    return Buffer.from(snapshot.payload, "base64");
  }
  const decoded = Buffer.from(keychainOutputToHex(snapshot.payload), "hex");
  const asText = decoded.toString("utf8");
  if (asText.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    return Buffer.from(asText.slice(GO_KEYRING_BASE64_PREFIX.length), "base64");
  }
  return decoded;
}

/** 从凭据 JSON 的 id_token_email 字段提取邮箱（不输出任何 Token） */
export function extractEmailFromCredential(snapshot: CredentialSnapshot): string | null {
  try {
    const jsonText = credentialToFileBytes(snapshot).toString("utf8");
    const parsed = JSON.parse(jsonText) as { id_token_email?: unknown };
    if (typeof parsed.id_token_email === "string" && parsed.id_token_email.includes("@")) {
      return parsed.id_token_email.trim();
    }
  } catch {
    // 非 JSON 或缺少该字段时返回 null，交由日志回退识别
  }
  return null;
}

async function runSecurityInteractive(commandLine: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`写入系统钥匙串失败（退出码 ${String(code)}）${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
      }
    });
    child.stdin.write(`${commandLine}\n`);
    child.stdin.end();
  });
}

/** 读取当前系统激活的 agy 登录凭据 */
export async function readActiveCredential(): Promise<CredentialSnapshot> {
  if (currentStorageKind() === "macos-keychain") {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
        { maxBuffer: 1024 * 1024, timeout: 10_000 },
      );
      const raw = stdout.replace(/\r?\n$/, "");
      if (!raw) {
        throw new Error("系统钥匙串中的 Antigravity 凭据为空，请先在终端完成 agy 登录。");
      }
      return { storage: "macos-keychain", encoding: "keychain-w", payload: raw };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/could not be found/i.test(message)) {
        throw new Error("未在系统钥匙串中找到 agy 登录凭据，请先在终端运行 agy 登录。");
      }
      throw new Error(`读取 macOS 钥匙串失败：${message}`);
    }
  }

  const tokenFile = oauthTokenFilePath();
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(tokenFile);
  } catch {
    throw new Error(`未找到凭据文件 ${tokenFile}，请先在终端运行 agy 登录。`);
  }
  if (bytes.length === 0) {
    throw new Error("当前 agy 凭据文件为空，请先重新登录。");
  }
  return { storage: "file", encoding: "base64", payload: bytes.toString("base64") };
}

/** 将保存的凭据快照无损写回当前系统默认位置 */
export async function writeActiveCredential(snapshot: CredentialSnapshot, agyExecutablePath?: string): Promise<void> {
  if (currentStorageKind() === "macos-keychain") {
    const hex = credentialToKeychainHex(snapshot);

    // 尝试解析 agy 真实路径并加入钥匙串信任列表，减少切换后弹窗干扰
    const trustArgs: string[] = ["-T", "/usr/bin/security"];
    if (agyExecutablePath) {
      const realAgy = await fs.realpath(agyExecutablePath).catch(() => agyExecutablePath);
      if (!/[\r\n"\\]/.test(realAgy)) {
        trustArgs.push("-T", `"${realAgy}"`);
      }
    }

    // 通过 `security -i` 从 stdin 写入，防止 Token 出现在进程命令行参数中
    const cmd = [
      "add-generic-password",
      "-U",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-X",
      hex,
      ...trustArgs,
    ].join(" ");
    await runSecurityInteractive(cmd);
    return;
  }

  const bytes = credentialToFileBytes(snapshot);
  const tokenFile = oauthTokenFilePath();
  await fs.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const tmpFile = `${tokenFile}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpFile, bytes, { mode: 0o600 });
  await fs.chmod(tmpFile, 0o600);
  await fs.rename(tmpFile, tokenFile);
}

/**
 * 解析 `ps -axo pid=,comm=,args=` 输出，识别正在运行的 agy 会话/ACP 进程。
 * 排除只读查询（`agy usage` / `--version`）以及隔离登录子进程（`--login`），避免误拦截。
 */
export function parseRunningAgyPids(psOutput: string): number[] {
  const pids: number[] = [];
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const comm = match[2] ?? "";
    const args = match[3] ?? "";
    if (!Number.isInteger(pid) || pid === process.pid) continue;

    const firstArg = args.trim().split(/\s+/)[0] ?? "";
    const isAgyBinary =
      path.basename(comm) === "agy" || path.basename(firstArg) === "agy";
    if (!isAgyBinary) continue;

    const restArgs = args.trim().slice(firstArg.length).trim();
    if (/^(usage|--version|-v)\b/.test(restArgs)) continue;
    if (/(?:^|\s)--login(?:\s|$)/.test(restArgs)) continue;
    pids.push(pid);
  }
  return pids;
}

/** 检查宿主机是否存在运行中的 agy 会话进程 */
export async function findRunningAgyPids(): Promise<number[]> {
  if (process.platform === "win32") return [];
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,comm=,args="], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 5_000,
    });
    return parseRunningAgyPids(stdout);
  } catch {
    return [];
  }
}
