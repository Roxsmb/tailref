'use strict';
/* Paket içindeki ikili dosyaların biçimini ve CPU mimarisini başlıktan okur.
   verify-package.js Windows/Linux/macOS paketlerinde native modülün ve medya
   araçlarının hedef mimariye ait olduğunu bu yardımcıyla doğrular. Saf
   fonksiyonlar burada tutulur; testler sentetik başlıklarla çalıştırabilir. */

/* İlk baytlardan ikili biçim: PE (MZ), ELF, Mach-O. */
function binaryFormat(head) {
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return 'pe';
  if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 &&
      head[2] === 0x4c && head[3] === 0x46) return 'elf';
  const magic = head.length >= 4 ? head.readUInt32BE(0) : 0;
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe,
       0xcafebabe, 0xcafebabf].includes(magic)) {
    return 'macho';
  }
  return null;
}

function cpuName(cpuType) {
  switch (cpuType >>> 0) {
    case 0x00000007: return 'x86';       /* CPU_TYPE_X86 */
    case 0x01000007: return 'x64';       /* CPU_TYPE_X86_64 */
    case 0x0000000c: return 'arm';       /* CPU_TYPE_ARM */
    case 0x0100000c: return 'arm64';     /* CPU_TYPE_ARM64 */
    default: return null;
  }
}

/* Mach-O başlığından mimari(ler). Evrensel (fat) dosyalarda birden fazla
   mimari olabilir; bu yüzden `x64+arm64` gibi birleşik ad döndürürüz. */
function machoArchitectures(head) {
  if (head.length < 8) return [];
  const magic = head.readUInt32BE(0);
  if (magic === 0xcafebabe || magic === 0xcafebabf) {
    const count = head.readUInt32BE(4);
    const entrySize = magic === 0xcafebabf ? 32 : 20;
    const arches = [];
    for (let i = 0; i < count; i += 1) {
      const offset = 8 + i * entrySize;
      if (offset + 4 > head.length) break;
      const name = cpuName(head.readUInt32BE(offset));
      if (name && !arches.includes(name)) arches.push(name);
    }
    return arches;
  }
  /* Sabitler dosyanın kendi bayt sırasıyla yazılır. `readUInt32BE` küçük
     endian dosyada 0xcefaedfe/0xcffaedfe verir; CPU alanı da küçük endian
     okunmalıdır. (Ters çevirmek arm64/x64 paketleri "bilinmeyen" yapıyordu.) */
  const littleEndian = magic === 0xcefaedfe || magic === 0xcffaedfe;
  const cpuType = littleEndian ? head.readUInt32LE(4) : head.readUInt32BE(4);
  const name = cpuName(cpuType);
  return name ? [name] : [];
}

/* PE/ELF/Mach-O başlığından CPU mimarisi. Bilinmeyen biçimde null döner;
   çağıran taraf bunu denetim hatası sayar. */
function binaryArchitecture(head, format) {
  if (!format || head.length < 20) return null;
  if (format === 'pe') {
    if (head.length < 0x40) return null;
    const peOffset = head.readUInt32LE(0x3c);
    if (peOffset + 6 > head.length || head.readUInt32LE(peOffset) !== 0x00004550) {
      return null;
    }
    switch (head.readUInt16LE(peOffset + 4)) {
      case 0x014c: return 'x86';
      case 0x8664: return 'x64';
      case 0x01c4: return 'arm';
      case 0xaa64: return 'arm64';
      default: return null;
    }
  }
  if (format === 'elf') {
    const littleEndian = head[5] === 1;
    const machine = littleEndian ? head.readUInt16LE(18) : head.readUInt16BE(18);
    switch (machine) {
      case 0x03: return 'x86';
      case 0x3e: return 'x64';
      case 0x28: return 'arm';
      case 0xb7: return 'arm64';
      default: return null;
    }
  }
  if (format === 'macho') {
    const arches = machoArchitectures(head);
    return arches.length ? arches.join('+') : null;
  }
  return null;
}

function architectureMatches(actual, expected) {
  return !expected || (typeof actual === 'string' && actual.split('+').includes(expected));
}

module.exports = {
  binaryFormat,
  binaryArchitecture,
  architectureMatches,
  machoArchitectures,
};
