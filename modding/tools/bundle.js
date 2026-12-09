// Construct 3 WebView2 asset bundle (assets.dat) reader/writer.
// Format: "c3ab" u64(0x10) | "fdir" u64 dirLen u32 count {u64 0,u64 off,u64 size,u64 size,u8 flag,u32 nameLen,name}* | "blob" u64 blobLen data
const fs = require('fs');
function read(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 4) !== 'c3ab' || b.toString('latin1', 0x10, 0x14) !== 'fdir') throw new Error('not a c3ab bundle');
  const dirEnd = 0x1c + Number(b.readBigUInt64BE(0x14));
  let p = 0x1c; const n = b.readUInt32BE(p); p += 4;
  const raw = [];
  for (let i = 0; i < n; i++) {
    const off = Number(b.readBigUInt64BE(p + 8)), size = Number(b.readBigUInt64BE(p + 16)), flag = b[p + 32], nl = b.readUInt32BE(p + 33);
    raw.push({ name: b.toString('utf8', p + 37, p + 37 + nl), off, size, flag }); p += 37 + nl;
  }
  if (p !== dirEnd || b.toString('latin1', p, p + 4) !== 'blob') throw new Error('unexpected layout');
  const blobStart = p + 12, blobLen = Number(b.readBigUInt64BE(p + 4));
  const files = raw.map(e => ({ name: e.name, flag: e.flag, data: b.subarray(blobStart + e.off, blobStart + e.off + e.size) }));
  return { header: b.subarray(0, 0x10), files, trailer: b.subarray(blobStart + blobLen) };
}
function write(file, { header, files, trailer }) {
  const dir = [], parts = []; let off = 0;
  for (const f of files) {
    const nm = Buffer.from(f.name, 'utf8'), e = Buffer.alloc(37 + nm.length);
    e.writeBigUInt64BE(0n, 0); e.writeBigUInt64BE(BigInt(off), 8); e.writeBigUInt64BE(BigInt(f.data.length), 16); e.writeBigUInt64BE(BigInt(f.data.length), 24);
    e[32] = f.flag; e.writeUInt32BE(nm.length, 33); nm.copy(e, 37); dir.push(e); parts.push(f.data); off += f.data.length;
  }
  const cnt = Buffer.alloc(4); cnt.writeUInt32BE(files.length);
  const dirBody = Buffer.concat(dir);
  const fdir = Buffer.alloc(12); fdir.write('fdir', 0, 'latin1'); const dirAll = Buffer.concat([cnt, dirBody]); fdir.writeBigUInt64BE(BigInt(dirAll.length), 4);
  const blob = Buffer.alloc(12); blob.write('blob', 0, 'latin1'); blob.writeBigUInt64BE(BigInt(off), 4);
  fs.writeFileSync(file, Buffer.concat([header, fdir, dirAll, blob, ...parts, trailer]));
}
module.exports = { read, write };
if (require.main === module) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'unpack') { const path = require('path'); const bun = read(a);
    for (const f of bun.files) { const o = path.join(b, f.name); fs.mkdirSync(path.dirname(o), { recursive: true }); fs.writeFileSync(o, f.data); }
    console.log(`unpacked ${bun.files.length} files to ${b}`);
  } else if (cmd === 'roundtrip') { write(b, read(a)); console.log('identical:', fs.readFileSync(a).equals(fs.readFileSync(b))); }
  else console.log('usage: node bundle.js unpack <assets.dat> <outdir> | roundtrip <in> <out>');
}
