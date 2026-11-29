/* zipTool.js —— 文库副本压缩包的读写（只用 Node 内置模块，无第三方依赖）
 *
 * 为什么不用 unzipper / archiver：它们是 electron-builder 的 devDependencies，
 * 打包成 exe 后不会随程序分发（package.json 的 build.files 白名单只列了程序文件）。
 * 这里用 fs + zlib 直接实现 ZIP 读写，开发模式与安装包表现一致，且跨平台。
 *
 * 支持：ZIP64（大于 4GB 的文库 / 单个大文件）、UTF-8 文件名、deflate 压缩。
 * 解压时做路径穿越 / 绝对路径 / 符号链接 / 压缩包炸弹检查（压缩包可能来自别人）。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform, Writable } = require('stream');

const SIG_LOCAL = 0x04034b50;
const SIG_CD = 0x02014b50;
const SIG_DD = 0x08074b50;
const SIG_EOCD = 0x06054b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_Z64_LOC = 0x07064b50;
const FLAG_DD = 0x0008;      // 使用数据描述符（本地头之后才写 CRC / 大小）
const FLAG_UTF8 = 0x0800;    // 文件名是 UTF-8
const U32_MAX = 0xFFFFFFFF;
const U16_MAX = 0xFFFF;

// ---------- CRC32（ZIP 要求，逐块增量计算，不把大文件读进内存） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crcInit() { return U32_MAX; }
function crcUpdate(c, buf) {
  for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
  return c;
}
function crcFinal(c) { return (c ^ U32_MAX) >>> 0; }

function u16(v) { const b = Buffer.allocUnsafe(2); b.writeUInt16LE(v & U16_MAX, 0); return b; }
function u32(v) { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(v >>> 0, 0); return b; }
function u64(v) { const b = Buffer.allocUnsafe(8); b.writeBigUInt64LE(BigInt(v), 0); return b; }

function dosDateTime(mtimeMs) {
  const d = new Date(mtimeMs);
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { time: time & U16_MAX, date: date & U16_MAX };
}

// ---------- 收集待打包条目 ----------
// 用 lstat 而不是 stat：不跟随符号链接 / junction，避免把库外文件打进包里或循环递归。
async function collectZipEntries(root, excludeFile) {
  const out = [];
  const exclude = excludeFile ? path.resolve(excludeFile).toLowerCase() : '';
  const walk = async (dir, rel) => {
    const names = (await fsp.readdir(dir)).sort((a, b) => a.localeCompare(b, 'zh'));
    for (const name of names) {
      const abs = path.join(dir, name);
      if (exclude && path.resolve(abs).toLowerCase() === exclude) continue;
      let st;
      try { st = await fsp.lstat(abs); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      const r = rel ? rel + '/' + name : name;
      if (st.isDirectory()) {
        out.push({ abs, name: r + '/', isDir: true, mtime: st.mtimeMs });
        await walk(abs, r);
      } else if (st.isFile()) {
        out.push({ abs, name: r, isDir: false, size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  await walk(root, '');
  return out;
}

// ---------- 写 ZIP ----------
async function createZip(srcDir, outFile, onProgress) {
  await fsp.mkdir(path.dirname(outFile), { recursive: true });
  const entries = await collectZipEntries(srcDir, outFile);
  const fh = await fsp.open(outFile, 'w');
  const pos = { v: 0 };
  const writeBuf = async (buf) => {
    const p = pos.v;
    pos.v += buf.length;
    await fh.write(buf, 0, buf.length, p);
  };
  const central = [];
  try {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const nameBuf = Buffer.from(e.name, 'utf8');
      const { time, date } = dosDateTime(e.mtime || Date.now());
      const localOffset = pos.v;
      const method = e.isDir ? 0 : 8;
      const flags = FLAG_UTF8 | (e.isDir ? 0 : FLAG_DD);
      // ZIP64 本地扩展：8 字节原始大小 + 8 字节压缩大小（写数据描述符前先占位 0）
      const z64Local = Buffer.concat([u16(0x0001), u16(16), u64(0), u64(0)]);
      await writeBuf(Buffer.concat([
        u32(SIG_LOCAL), u16(45), u16(flags), u16(method), u16(time), u16(date),
        u32(0), u32(U32_MAX), u32(U32_MAX),
        u16(nameBuf.length), u16(z64Local.length), nameBuf, z64Local
      ]));

      let crc = 0, usize = 0, csize = 0;
      if (!e.isDir) {
        let crcState = crcInit();
        const tap = new Transform({
          transform(chunk, enc, cb) {
            crcState = crcUpdate(crcState, chunk);
            usize += chunk.length;
            cb(null, chunk);
          }
        });
        const count = new Transform({
          transform(chunk, enc, cb) { csize += chunk.length; cb(null, chunk); }
        });
        const sink = new Writable({
          write(chunk, enc, cb) {
            const p = pos.v;
            pos.v += chunk.length;
            fh.write(chunk, 0, chunk.length, p).then(() => cb(), cb);
          }
        });
        await pipeline(fs.createReadStream(e.abs), tap, zlib.createDeflateRaw({ level: 6 }), count, sink);
        crc = crcFinal(crcState);
        // ZIP64 数据描述符：CRC(4) + 压缩大小(8) + 原始大小(8)
        await writeBuf(Buffer.concat([u32(SIG_DD), u32(crc), u64(csize), u64(usize)]));
      }
      central.push({ e, nameBuf, flags, method, time, date, crc, csize, usize, localOffset });
      if (onProgress) onProgress(i + 1, entries.length);
    }

    const cdOffset = pos.v;
    for (const c of central) {
      // 中央目录 ZIP64 扩展：原始大小 / 压缩大小 / 本地头偏移，各 8 字节
      const z64 = Buffer.concat([
        u16(0x0001), u16(24), u64(c.usize), u64(c.csize), u64(c.localOffset)
      ]);
      await writeBuf(Buffer.concat([
        u32(SIG_CD), u16(45), u16(45), u16(c.flags), u16(c.method), u16(c.time), u16(c.date),
        u32(c.crc), u32(U32_MAX), u32(U32_MAX),
        u16(c.nameBuf.length), u16(z64.length), u16(0),   // 注释长度
        u16(0), u16(0), u32(0),                            // 磁盘号 / 内部属性 / 外部属性
        u32(U32_MAX),                                      // 本地头偏移（见 ZIP64 扩展）
        c.nameBuf, z64
      ]));
    }
    const cdSize = pos.v - cdOffset;
    const count = central.length;

    // ZIP64 结束记录 + 定位器（大文库必需；小文库也一并写，格式合法且不影响读取）
    const z64EocdOffset = pos.v;
    await writeBuf(Buffer.concat([
      u32(SIG_Z64_EOCD), u64(44), u16(45), u16(45), u32(0), u32(0),
      u64(count), u64(count), u64(cdSize), u64(cdOffset)
    ]));
    await writeBuf(Buffer.concat([
      u32(SIG_Z64_LOC), u32(0), u64(z64EocdOffset), u32(1)
    ]));
    // 标准 EOCD：数值在 32 位范围内就写真值（兼容性最好），超范围写占位符
    await writeBuf(Buffer.concat([
      u32(SIG_EOCD), u16(0), u16(0),
      u16(Math.min(count, U16_MAX)), u16(Math.min(count, U16_MAX)),
      u32(Math.min(cdSize, U32_MAX)), u32(Math.min(cdOffset, U32_MAX)), u16(0)
    ]));
  } catch (err) {
    // 中途失败（磁盘满、文件被占用）不能留下一个打不开的半截压缩包
    await fh.close().catch(() => {});
    await fsp.rm(outFile, { force: true }).catch(() => {});
    throw err;
  }
  await fh.close();
  return { entries: entries.length, size: pos.v };
}

// ---------- 读 ZIP 中央目录 ----------
function decodeEntryName(buf, flags) {
  if (flags & FLAG_UTF8) return buf.toString('utf8');
  // Windows 压缩包常见：未打 UTF-8 标记，中文名用 GBK。解码失败再退回 UTF-8。
  try {
    const s = new TextDecoder('gbk').decode(buf);
    return /\uFFFD/.test(s) ? buf.toString('utf8') : s;
  } catch { return buf.toString('utf8'); }
}
function zip64FromExtra(extra, need) {
  const out = {};
  let i = 0;
  while (i + 4 <= extra.length) {
    const tag = extra.readUInt16LE(i), len = extra.readUInt16LE(i + 2);
    const data = extra.subarray(i + 4, i + 4 + len);
    if (tag === 0x0001) {
      // ZIP64 扩展只按「哪些 32 位字段被置成 0xFFFFFFFF」的顺序依次存放对应字段，
      // 不是固定四段全都有；只读取确实需要的字段，才能兼容第三方压缩工具生成的包。
      let p = 0;
      for (const key of ['usize', 'csize', 'offset', 'disk']) {
        if (!need[key]) continue;
        if (data.length < p + 8) break;
        out[key] = Number(data.readBigUInt64LE(p));
        p += 8;
      }
    }
    i += 4 + len;
  }
  return out;
}
async function readZipEntries(zipPath) {
  const fh = await fsp.open(zipPath, 'r');
  try {
    const st = await fh.stat();
    const tailLen = Math.min(st.size, 66000);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, st.size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP 压缩包');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    // ZIP64 结束记录定位器就在 EOCD 前面 20 字节
    const eocdAbs = st.size - tailLen + eocd;
    if (eocdAbs >= 20) {
      const loc = Buffer.alloc(20);
      await fh.read(loc, 0, 20, eocdAbs - 20);
      if (loc.readUInt32LE(0) === SIG_Z64_LOC) {
        const zOff = Number(loc.readBigUInt64LE(8));
        const z = Buffer.alloc(56);
        await fh.read(z, 0, 56, zOff);
        if (z.readUInt32LE(0) === SIG_Z64_EOCD) {
          count = Number(z.readBigUInt64LE(24));
          cdSize = Number(z.readBigUInt64LE(40));
          cdOffset = Number(z.readBigUInt64LE(48));
        }
      }
    }
    if (count > 200000 || cdSize > 200 * 1024 * 1024 ||
        cdSize > st.size || cdOffset > st.size || cdOffset + cdSize > st.size)
      throw new Error('压缩包目录异常，已拒绝读取');
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CD) throw new Error('压缩包目录损坏');
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const external = cd.readUInt32LE(p + 38);
      let offset = cd.readUInt32LE(p + 42);
      const nameBuf = cd.subarray(p + 46, p + 46 + nameLen);
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      const need = { usize: usize === U32_MAX, csize: csize === U32_MAX, offset: offset === U32_MAX };
      if (need.usize || need.csize || need.offset) {
        const z = zip64FromExtra(extra, need);
        if (need.usize) usize = z.usize == null ? usize : z.usize;
        if (need.csize) csize = z.csize == null ? csize : z.csize;
        if (need.offset) offset = z.offset == null ? offset : z.offset;
      }
      const name = decodeEntryName(nameBuf, flags);
      const unixMode = (external >>> 16) & 0xFFFF;
      const isSymlink = (unixMode & 0o170000) === 0o120000;
      const isDirAttr = (unixMode & 0o170000) === 0o040000 || !!(external & 0x10);
      entries.push({ name, flags, method, crc, csize, usize, offset, isSymlink, isDirAttr });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, fh, fileSize: st.size };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

// ---------- 安全检查：ZIP Slip ----------
function safeEntryName(name) {
  let s = String(name).replace(/\\/g, '/');
  if (s.includes('\u0000')) return null;
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.startsWith('//')) return null;
  const segs = s.split('/').filter(x => x !== '' && x !== '.');
  if (!segs.length) return null;
  if (segs.some(x => x === '..')) return null;
  if (segs[0] === '__MACOSX' || segs.some(x => x === '.DS_Store' || x === 'Thumbs.db')) return null;
  if (segs.some(x => /[<>:"/\\|?*\u0000-\u001f]/.test(x)) && process.platform === 'win32') return null;
  return segs;
}

// ---------- 解压 ----------
// 返回实际写出的文件数；压缩包来自别人，因此每一步都做校验，失败时由调用方清理目标目录。
async function extractZip(zipPath, destDir, opts = {}) {
  const maxBytes = opts.maxBytes || 50 * 1024 * 1024 * 1024;  // 50GB 解压上限，防压缩包炸弹
  const maxFiles = opts.maxFiles || 50000;
  const { entries, fh, fileSize } = await readZipEntries(zipPath);
  try {
    const usable = [];
    let total = 0;
    for (const e of entries) {
      if (e.isSymlink) continue;
      const segs = safeEntryName(e.name);
      if (!segs) continue;
      e.segs = segs;
      e.isDir = e.name.endsWith('/') || (e.isDirAttr && e.csize === 0 && e.usize === 0);
      if (e.usize > maxBytes - total) throw new Error('压缩包解压后体积过大，已拒绝（疑似压缩包炸弹）');
      total += e.usize;
      usable.push(e);
    }
    if (usable.length > maxFiles) throw new Error('压缩包内文件过多，已拒绝');
    if (!usable.length) throw new Error('压缩包里没有可导入的文件');
    // 兼容「整个文库文件夹被压缩」的情况：若所有文件条目都挂在同一个顶层目录下，剥掉这一层
    const fileEntries = usable.filter(e => !e.isDir);
    let strip = 0;
    if (fileEntries.length && fileEntries.every(e => e.segs.length > 1 && e.segs[0] === fileEntries[0].segs[0])) {
      strip = 1;
    }
    const root = path.resolve(destDir);
    await fsp.mkdir(root, { recursive: true });
    let written = 0;
    for (const e of usable) {
      const segs = strip ? e.segs.slice(1) : e.segs;
      if (!segs.length) continue;
      const target = path.resolve(root, ...segs);
      if (target !== root && !target.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
        throw new Error('压缩包内有越界路径，已拒绝导入');
      }
      if (e.isDir) { await fsp.mkdir(target, { recursive: true }); continue; }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      // 本地头：固定 30 字节 + 文件名 + 扩展域，之后才是文件数据
      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, e.offset);
      if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new Error('压缩包数据损坏（本地头）');
      const dataStart = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      if (dataStart + e.csize > fileSize) throw new Error('压缩包数据损坏（数据越界）');
      if (e.csize === 0) {   // 空文件：没有数据流，直接落一个 0 字节文件
        await fsp.writeFile(target, Buffer.alloc(0));
        written++;
        continue;
      }
      const src = fs.createReadStream(zipPath, { start: dataStart, end: dataStart + e.csize - 1 });
      const transforms = [src];
      if (e.method === 8) transforms.push(zlib.createInflateRaw());
      else if (e.method !== 0) throw new Error('不支持的压缩方式：' + e.method);
      let crcState = crcInit(), got = 0;
      const tap = new Transform({
        transform(chunk, enc, cb) {
          crcState = crcUpdate(crcState, chunk);
          got += chunk.length;
          cb(null, chunk);
        }
      });
      transforms.push(tap);
      transforms.push(fs.createWriteStream(target));
      await pipeline(...transforms);
      if (got !== e.usize || crcFinal(crcState) !== e.crc) {
        throw new Error('文件校验失败，压缩包可能已损坏：' + segs.join('/'));
      }
      written++;
    }
    return { files: written, bytes: total, strippedRoot: strip === 1 };
  } finally {
    await fh.close().catch(() => {});
  }
}

module.exports = { createZip, extractZip, readZipEntries, safeEntryName };
