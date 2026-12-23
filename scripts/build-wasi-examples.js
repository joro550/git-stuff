import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import wabtFactory from 'wabt';
import { main as compile } from 'assemblyscript/asc';

const output = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'plugins');
const examples = [
  ['angular-trust-html', 'bypassSecurityTrustHtml', '\twarning\tReview this Angular trust bypass; verify the value is safe.'],
  ['typescript-ts-ignore', '@ts-ignore', '\twarning\tReview this TypeScript suppression; consider a documented @ts-expect-error.'],
];

// These deliberately lexical examples implement the stdin / TSV protocol without host access.
function source(pattern, message) {
  const escaped = (value) => [...Buffer.from(value)].map((byte) => `\\${byte.toString(16).padStart(2, '0')}`).join('');
  const payload = `${message}\n`;
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2 256)
  (data (i32.const 70000) "${escaped(pattern)}")
  (data (i32.const 71000) "${escaped(payload)}")
  (func $emit (param $ptr i32) (param $len i32)
    i32.const 0 local.get $ptr i32.store
    i32.const 4 local.get $len i32.store
    i32.const 1 i32.const 0 i32.const 1 i32.const 8 call $write drop)
  (func $number (param $n i32) (local $p i32)
    i32.const 90010 local.set $p
    (loop $digits
      local.get $p i32.const 1 i32.sub local.tee $p
      local.get $n i32.const 10 i32.rem_u i32.const 48 i32.add i32.store8
      local.get $n i32.const 10 i32.div_u local.tee $n br_if $digits)
    local.get $p i32.const 90010 local.get $p i32.sub call $emit)
  (func (export "_start") (local $size i32) (local $pos i32) (local $line i32) (local $j i32) (local $found i32)
    (block $read_done
      (loop $reading
        local.get $size i32.const 65536 i32.ge_u br_if $read_done
        i32.const 0 i32.const 1024 local.get $size i32.add i32.store
        i32.const 4 i32.const 65536 local.get $size i32.sub i32.store
        i32.const 0 i32.const 0 i32.const 1 i32.const 8 call $read
        if unreachable end
        i32.const 8 i32.load i32.eqz br_if $read_done
        local.get $size i32.const 8 i32.load i32.add local.set $size
        br $reading))
    i32.const 1 local.set $line
    (block $done
      (loop $scan
        local.get $pos local.get $size i32.ge_u br_if $done
        i32.const 1024 local.get $pos i32.add i32.load8_u i32.const 10 i32.eq
        if
          local.get $line i32.const 1 i32.add local.set $line
          i32.const 0 local.set $found
        else
          local.get $found i32.eqz
          local.get $pos i32.const ${Buffer.byteLength(pattern)} i32.add local.get $size i32.le_u
          i32.and
          if
            i32.const 0 local.set $j
            (block $different
              (loop $compare
                local.get $j i32.const ${Buffer.byteLength(pattern)} i32.ge_u
                if
                  local.get $line call $number
                  i32.const 71000 i32.const ${Buffer.byteLength(payload)} call $emit
                  i32.const 1 local.set $found
                  br $different
                end
                i32.const 1024 local.get $pos i32.add local.get $j i32.add i32.load8_u
                i32.const 70000 local.get $j i32.add i32.load8_u
                i32.ne br_if $different
                local.get $j i32.const 1 i32.add local.set $j
                br $compare))
          end
        end
        local.get $pos i32.const 1 i32.add local.set $pos
        br $scan))))
`;
}

await fs.mkdir(output, { recursive: true });
const wabt = await wabtFactory();
for (const [name, pattern, message] of examples) {
  const wat = source(pattern, message);
  const module = wabt.parseWat(`${name}.wat`, wat);
  module.validate();
  await fs.writeFile(path.join(output, `${name}.wasm`), Buffer.from(module.toBinary({}).buffer));
  module.destroy();
}
for (const name of ['angular-subscriptions', 'typescript-unsafe', 'typescript-debug', 'typescript-switch']) {
  const result = await compile([
    path.join(output, `${name}.ts`), '--outFile', path.join(output, `${name}.wasm`),
    '--runtime', 'stub', '--optimize', '--noAssert', '--baseDir', path.resolve(import.meta.dirname, '..'),
    '--use', 'abort=examples/plugins/checks/pluginAbort',
  ]);
  if (result.error) throw new Error(result.stderr.toString());
}
