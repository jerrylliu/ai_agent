/**
 * 客户端实例标识 & uuid 生成
 *
 * 为什么需要 clientId：
 * 磁盘节点用 frn 标识，而 frn 只在"同一台机器的同一卷"内唯一。后端是多用户
 * 共享进程，识别缓存如果只按 userId + volume + frn 存，会把别人机器的结论
 * 当成自己的。因此首次运行生成一个 uuid 持久化到 localStorage，每个请求都带上，
 * 让后端能真正区分"哪台机器"。
 */

const CLIENT_ID_KEY = "miaoma_client_id";

/** 无法读写 localStorage 时（隐私模式等）本进程内复用的兜底值 */
let fallbackClientId: string | null = null;

/** 生成 uuid v4 形状的字符串（后端 zod 校验要求 uuid） */
export function createUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 取当前客户端实例标识（首次调用时生成并持久化） */
export function getClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_KEY);
    if (existing && existing.length >= 8) return existing;
    const id = createUuid();
    window.localStorage.setItem(CLIENT_ID_KEY, id);
    return id;
  } catch {
    if (!fallbackClientId) fallbackClientId = createUuid();
    return fallbackClientId;
  }
}
