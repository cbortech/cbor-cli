import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const CLI = fileURLToPath(new URL('../dist/cbor.mjs', import.meta.url));

interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

function run(
  args: string[],
  stdin?: Buffer | string,
  opts?: { cwd?: string }
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, cwd: opts?.cwd },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(err);
          return;
        }
        resolve({
          stdout,
          stderr: stderr.toString('utf-8'),
          code: err ? (err.code as number) : 0,
        });
      }
    );
    child.stdin!.end(stdin ?? '');
  });
}

const text = (r: RunResult): string => r.stdout.toString('utf-8');
const hex = (r: RunResult): string => r.stdout.toString('hex');

// {"a": 1} encoded as CBOR
const MAP_A1 = Buffer.from('a1616101', 'hex');
// {"a": 1, "a": 2} — duplicate map key (validity violation)
const DUP_KEY = Buffer.from('a2616101616102', 'hex');

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cbor-cli-test-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('cbor --version', () => {
  test('prints the package version', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf-8')
    );
    const r = await run(['--version']);
    expect(r.code).toBe(0);
    expect(text(r).trim()).toBe(pkg.version);
  });
});

describe('cbor compile', () => {
  test('compiles CDN from stdin to CBOR on stdout', async () => {
    const r = await run(['compile'], '{"a": 1}');
    expect(r.code).toBe(0);
    expect(hex(r)).toBe('a1616101');
  });

  test('compiles a CDN sequence to a CBOR sequence', async () => {
    const r = await run(['compile'], '1 2');
    expect(hex(r)).toBe('0102');
  });

  test('supports the hash extension', async () => {
    const r = await run(['compile'], "hash'foo'");
    expect(hex(r)).toBe(
      '58202c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae'
    );
  });

  test('supports the uuid extension', async () => {
    const r = await run(
      ['compile'],
      "uuid'019e226f-78d8-7892-8c91-79013e6905e2'"
    );
    expect(hex(r)).toBe('50019e226f78d878928c9179013e6905e2');
  });

  test('supports the b32 and h32 extensions', async () => {
    const b32 = await run(['compile'], "b32'MZXW6'");
    expect(hex(b32)).toBe('43666f6f'); // "foo"
    const h32 = await run(['compile'], "h32'CPNMU'");
    expect(hex(h32)).toBe('43666f6f');
  });

  test('supports the float extension', async () => {
    const f16 = await run(['compile'], "float'7ef0'");
    expect(hex(f16)).toBe('f97ef0'); // NaN as float16
    const f64 = await run(['compile'], "float'3ff0000000000000'");
    expect(hex(f64)).toBe('fb3ff0000000000000'); // 1.0 as float64
  });

  test('supports the same extension', async () => {
    const ok = await run(['compile'], "same<<b64'AA', h'00'>>");
    expect(ok.code).toBe(0);
    expect(hex(ok)).toBe('4100');
  });

  test('same mismatch fails in strict mode, warns with --no-strict', async () => {
    const strict = await run(['compile'], "same<<h'00', h'01'>>");
    expect(strict.code).toBe(1);
    expect(strict.stderr).toContain('different CBOR bytes');
    const lenient = await run(
      ['compile', '--no-strict'],
      "same<<h'00', h'01'>>"
    );
    expect(lenient.code).toBe(0);
    expect(lenient.stderr).toContain('warning');
    expect(hex(lenient)).toBe('4100');
  });

  test('supports the set extension (tag 258)', async () => {
    const r = await run(['compile'], 'SET<<["a","b","c"]>>');
    expect(hex(r)).toBe('d90102 83 6161 6162 6163'.replace(/\s+/g, ''));
  });

  test('supports the map extension (tag 259)', async () => {
    const r = await run(['compile'], 'MAP<<{"a": 1, "b": 2}>>');
    expect(hex(r)).toBe('d90103 a2 6161 01 6162 02'.replace(/\s+/g, ''));
  });

  test('supports the t1/b1 concatenation extensions (built into @cbortech/cbor)', async () => {
    const t1 = await run(['compile'], "t1<<'foo', 'bar'>>");
    expect(hex(t1)).toBe('66666f6f626172'); // "foobar"
    const b1 = await run(['compile'], "b1<<h'0102', h'0304'>>");
    expect(hex(b1)).toBe('4401020304'); // h'01020304'
  });

  test('supports the ilts/ilbs indefinite-length extensions (built in)', async () => {
    const ilts = await run(['compile'], "ilts<<'foo', 'bar'>>");
    expect(hex(ilts)).toBe('7f63666f6f63626172ff');
    const ilbs = await run(['compile'], "ilbs<<h'0102', h'0304'>>");
    expect(hex(ilbs)).toBe('5f420102420304ff');
  });

  test('supports dt/DT (bare epoch number vs tag 1, built in)', async () => {
    const bare = await run(['compile'], "dt'2024-01-01T00:00:00Z'");
    expect(hex(bare)).toBe('1a65920080');
    const tagged = await run(['compile'], "DT'2024-01-01T00:00:00Z'");
    expect(hex(tagged)).toBe('c11a65920080');
  });

  test('supports ip/IP (bare byte string vs tag 52, built in)', async () => {
    const bare = await run(['compile'], "ip'192.0.2.1'");
    expect(hex(bare)).toBe('44c0000201');
    const tagged = await run(['compile'], "IP'192.0.2.1'");
    expect(hex(tagged)).toBe('d83444c0000201');
  });

  test('supports cri/CRI (bare CRI array vs tag 99, built in)', async () => {
    const bareHex = '832382676578616d706c6563636f6d816470617468';
    const bare = await run(['compile'], "cri'https://example.com/path'");
    expect(hex(bare)).toBe(bareHex);
    const tagged = await run(['compile'], "CRI'https://example.com/path'");
    expect(hex(tagged)).toBe('d863' + bareHex);
  });

  test('DT/IP/CRI keep their notation through a full compile/decompile round-trip', async () => {
    for (const cdn of [
      "DT'2024-01-01T00:00:00Z'",
      "IP'192.0.2.1'",
      "CRI'https://example.com/path'",
    ]) {
      const compiled = await run(['compile'], cdn);
      const back = await run(['decompile', '--indent', '0'], compiled.stdout);
      expect(text(back).trim()).toBe(cdn);
    }
  });

  test('reads a file and writes to -o', async () => {
    const inFile = join(dir, 'in.cdn');
    const outFile = join(dir, 'out.cbor');
    await writeFile(inFile, '[1, 2, 3]');
    const r = await run(['compile', inFile, '-o', outFile]);
    expect(r.code).toBe(0);
    expect((await readFile(outFile)).toString('hex')).toBe('83010203');
  });

  test('fails with a message on invalid CDN', async () => {
    const r = await run(['compile'], '{invalid');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('cbor:');
  });
});

describe('implicit decompile (no subcommand)', () => {
  test('cbor <file> decompiles the file', async () => {
    const file = join(dir, 'implicit.cbor');
    await writeFile(file, MAP_A1);
    const r = await run([file]);
    expect(r.code).toBe(0);
    expect(text(r)).toBe('{"a": 1}\n');
  });

  test('piped stdin with no arguments is decompiled', async () => {
    const r = await run([], MAP_A1);
    expect(r.code).toBe(0);
    expect(text(r)).toBe('{"a": 1}\n');
  });

  test('decompile options work without the subcommand', async () => {
    const r = await run(['--indent', '0', '-'], MAP_A1);
    expect(r.code).toBe(0);
    expect(text(r).trim()).toBe('{"a":1}');
  });

  test('value flags before the file are not mistaken for input', async () => {
    const file = join(dir, 'implicit2.cbor');
    const out = join(dir, 'implicit2.cdn');
    await writeFile(file, MAP_A1);
    const r = await run(['-o', out, file]);
    expect(r.code).toBe(0);
    expect(await readFile(out, 'utf-8')).toBe('{"a": 1}\n');
  });

  test('a positional after -- is treated as a file even if named like a subcommand', async () => {
    await writeFile(join(dir, 'compile'), MAP_A1);
    const r = await run(['--', 'compile'], undefined, { cwd: dir });
    expect(r.code).toBe(0);
    expect(text(r)).toBe('{"a": 1}\n');
  });

  test('--help still shows the command list', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(text(r)).toContain('COMMANDS');
    expect(text(r)).toContain('decompile');
  });
});

describe('cbor decompile', () => {
  test('decompiles CBOR from stdin to CDN', async () => {
    const r = await run(['decompile'], MAP_A1);
    expect(r.code).toBe(0);
    expect(text(r)).toBe('{"a": 1}\n');
  });

  test('--indent 0 emits single-line output', async () => {
    const r = await run(['decompile', '--indent', '0'], MAP_A1);
    expect(text(r).trim()).toBe('{"a":1}');
  });

  test('rejects a non-numeric --indent', async () => {
    const r = await run(['decompile', '--indent', 'x'], MAP_A1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--indent');
  });

  test('--int-format hex renders integers in hex', async () => {
    const r = await run(
      ['decompile', '--int-format', 'hex'],
      Buffer.from('182a', 'hex')
    );
    expect(text(r).trim()).toBe('0x2a');
  });

  test("--float-format app-extension renders floats as float'...'", async () => {
    const r = await run(
      ['decompile', '--float-format', 'app-extension'],
      Buffer.from('f93e00', 'hex') // 1.5 as a CBOR float16
    );
    expect(text(r).trim()).toBe("float'3e00'");
  });

  test('--bstr-encoding base64 renders byte strings as b64', async () => {
    const r = await run(
      ['decompile', '--bstr-encoding', 'base64'],
      Buffer.from('420203', 'hex')
    );
    expect(text(r).trim()).toBe("b64'AgM'");
  });

  test('rejects an unknown --bstr-encoding value', async () => {
    const r = await run(['decompile', '--bstr-encoding', 'nope'], MAP_A1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--bstr-encoding');
  });

  test('decompiles a CBOR sequence to multiple CDN items', async () => {
    const r = await run(['decompile'], Buffer.from('0102', 'hex'));
    expect(text(r)).toBe('1\n2\n');
  });

  test('strict mode fails on duplicate map keys', async () => {
    const r = await run(['decompile'], DUP_KEY);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('duplicate');
  });

  test('--no-strict reports duplicate keys as a warning and continues', async () => {
    const r = await run(['decompile', '--no-strict', '--indent', '0'], DUP_KEY);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('warning');
    expect(text(r).trim()).toBe('{"a":1,"a":2}');
  });
});

describe('cbor format', () => {
  test('pretty-prints CDN and preserves comments by default', async () => {
    const r = await run(['format'], '# top\n{"x": 1, }');
    expect(r.code).toBe(0);
    expect(text(r)).toContain('# top');
    expect(text(r)).toContain('"x": 1');
    expect(text(r)).not.toContain(', }');
  });

  describe('input with nothing but comments', () => {
    const src = '# a\n  // b  \n\n\n/ c / /* d\n   e */\n\n# f';

    test('is kept', async () => {
      const r = await run(['format'], src);
      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      expect(text(r)).toBe('# a\n// b\n\n/ c /\n/* d\n   e */\n\n# f\n');
      // Formatting it again changes nothing
      expect(text(await run(['format'], text(r)))).toBe(text(r));
    });

    test('with other line endings', async () => {
      const r = await run(['format'], '# a\r\n\r\n# b\r\n');
      expect(text(r)).toBe('# a\n\n# b\n');
    });

    test('--no-preserve-blank-lines', async () => {
      const r = await run(['format', '--no-preserve-blank-lines'], src);
      expect(text(r)).toBe('# a\n// b\n/ c /\n/* d\n   e */\n# f\n');
    });

    test.each([[['--no-preserve-comments']], [['--indent', '0']]])(
      'is left out with %j, like any other comment',
      async (args) => {
        const r = await run(['format', ...args], src);
        expect(r.code).toBe(0);
        expect(text(r)).toBe('\n');
      }
    );

    test('with record separators, which are blank space', async () => {
      for (const [input, output] of [
        ['\x1e# a\n# b', '# a\n# b\n'],
        ['# a\n\x1e# b\n/* c */', '# a\n# b\n/* c */\n'],
        ['# a\n\x1e\n# b\x1e', '# a\n\n# b\x1e\n'], // One is in a comment
      ])
        expect(text(await run(['format'], input))).toBe(output);
    });

    test('is written back to the file', async () => {
      const file = join(dir, 'comments.diag');
      await writeFile(file, '  # only this\n');
      const r = await run(['format', file, '-o', file]);
      expect(r.code).toBe(0);
      expect(await readFile(file, 'utf-8')).toBe('# only this\n');
    });

    test('an unclosed comment is an error, and the file is kept', async () => {
      const file = join(dir, 'unclosed.diag');
      await writeFile(file, '# a\n/* b');
      const r = await run(['format', file, '-o', file]);
      expect(r.code).toBe(1);
      expect(await readFile(file, 'utf-8')).toBe('# a\n/* b');
    });
  });

  test.each(['# a\n/* b', '1\n/* b', '1 "b', '1 ] 2', '1 {1: 2, 1: 3} ['])(
    '--no-strict: nothing is written if %j ends early',
    async (src) => {
      const file = join(dir, 'broken.diag');
      await writeFile(file, src);
      for (const command of ['format', 'compile']) {
        const r = await run([command, '--no-strict', file, '-o', file]);
        expect(r.code).toBe(1);
        expect(r.stderr).toMatch(/^cbor: (?!warning)/m);
        expect(await readFile(file, 'utf-8')).toBe(src);
        expect((await run([command, '--no-strict'], src)).stdout).toHaveLength(
          0
        );
      }
    }
  );

  test('--no-strict goes on after other violations', async () => {
    const r = await run(['format', '--no-strict'], '[1"a"]\n4');
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/^cbor: warning: /);
    expect(text(r)).toBe('[1, "a"]\n4\n');
  });

  test('--no-preserve-comments strips comments', async () => {
    const r = await run(
      ['format', '--no-preserve-comments'],
      '# top\n{"x": 1}'
    );
    expect(text(r)).not.toContain('# top');
  });

  test('formats a multi-item sequence', async () => {
    const r = await run(['format', '--indent', '0'], '1,2');
    expect(text(r)).toBe('1\n2\n');
  });

  test('--commas trailing emits trailing commas', async () => {
    // Nested input, so the outer array renders multi-line even with
    // inline-leaf-containers (the default) — inlined containers never get
    // a trailing comma.
    const r = await run(['format', '--commas', 'trailing'], '[[1, 2], 3]');
    expect(text(r)).toContain('3,');
  });

  test('--split-cdn (default: on) splits a string whose content parses as CDN', async () => {
    // The embedded value has a nested array, so inline-leaf-containers (the
    // default) doesn't collapse it to one line and splitCdn still applies —
    // a flat leaf like `{"a":1}` would collapse instead and stay unsplit.
    const on = await run(['format', '--indent', '2'], '"{\\"a\\":[1,2]}"');
    expect(text(on)).toContain('" +');
    expect(text(on).trim().endsWith('"}"')).toBe(true);
    const off = await run(
      ['format', '--no-split-cdn', '--indent', '2'],
      '"{\\"a\\":[1,2]}"'
    );
    expect(text(off).trim()).toBe('"{\\"a\\":[1,2]}"');
  });

  test('--split-newline (default: on) splits a string at newlines', async () => {
    const on = await run(['format', '--indent', '2'], '"line1\\nline2"');
    expect(text(on)).toBe('"line1\\n" +\n  "line2"\n');
    const off = await run(
      ['format', '--no-split-newline', '--indent', '2'],
      '"line1\\nline2"'
    );
    expect(text(off).trim()).toBe('"line1\\nline2"');
  });

  test('--preserve-concatenation (default: on) keeps source "a" + "b" parts', async () => {
    const preserved = await run(['format', '--indent', '2'], '"a" + "b"');
    expect(text(preserved)).toBe('"a" +\n  "b"\n');
    const joined = await run(
      ['format', '--no-preserve-concatenation', '--indent', '2'],
      '"a" + "b"'
    );
    expect(text(joined).trim()).toBe('"ab"');
  });

  test('--preserve-raw-string (default: on) keeps `…` literals as written', async () => {
    const preserved = await run(['format'], '`say "hi"`');
    expect(text(preserved).trim()).toBe('`say "hi"`');
    const converted = await run(
      ['format', '--no-preserve-raw-string'],
      '`say "hi"`'
    );
    expect(text(converted).trim()).toBe('"say \\"hi\\""');
  });

  test('--indent 0 joins concatenation and strips comments (single-line output)', async () => {
    const joined = await run(['format', '--indent', '0'], '"a" + "b"');
    expect(text(joined)).toBe('"ab"\n');
    const stripped = await run(
      ['format', '--indent', '0'],
      '{ # comment\n  "x": 1\n}'
    );
    expect(text(stripped)).toBe('{"x":1}\n');
  });

  test('--inline-leaf-containers (default: on) keeps leaf containers on one line', async () => {
    const src = '{"a": [1, 2, 3], "b": {"c": 1}}';
    const inline = await run(['format'], src);
    expect(text(inline)).toBe('{\n  "a": [1, 2, 3],\n  "b": {"c": 1}\n}\n');
    const off = await run(['format', '--no-inline-leaf-containers'], src);
    expect(text(off)).toContain('[\n');
  });

  test('--preserve-number-format (default: on) keeps original literal spelling', async () => {
    const preserved = await run(['format', '--indent', '0'], '0xff');
    expect(text(preserved).trim()).toBe('0xff');
    const normalized = await run(
      ['format', '--indent', '0', '--no-preserve-number-format'],
      '0xff'
    );
    expect(text(normalized).trim()).toBe('255');
  });

  test('--preserve-blank-lines (default: on) re-emits a blank line between entries', async () => {
    const preserved = await run(['format', '--indent', '2'], '[1,\n\n2]');
    expect(text(preserved)).toBe('[\n  1,\n\n  2\n]\n');
    const off = await run(
      ['format', '--indent', '2', '--no-preserve-blank-lines'],
      '[1,\n\n2]'
    );
    expect(text(off)).not.toContain('\n\n');
  });

  test('--preserve-blank-lines (default: on) re-emits a blank line between top-level sequence items', async () => {
    const preserved = await run(['format', '--indent', '2'], '1,\n\n2');
    expect(text(preserved)).toBe('1\n\n2\n');
    const off = await run(
      ['format', '--indent', '2', '--no-preserve-blank-lines'],
      '1,\n\n2'
    );
    expect(text(off)).toBe('1\n2\n');
    const singleLine = await run(['format', '--indent', '0'], '1,\n\n2');
    expect(text(singleLine)).toBe('1\n2\n');
  });

  test('--preserve-app-prefix (default: on) keeps the original notation', async () => {
    const src = "dt<<'2024-01-01T00:00:00Z'>>";
    const preserved = await run(['format', '--indent', '0'], src);
    expect(text(preserved).trim()).toBe(src);
    const regenerated = await run(
      ['format', '--indent', '0', '--no-preserve-app-prefix'],
      src
    );
    expect(text(regenerated).trim()).toBe("dt'2024-01-01T00:00:00Z'");
  });

  test('--preserve-app-sequence is a deprecated alias for --preserve-app-prefix', async () => {
    const src = "dt<<'2024-01-01T00:00:00Z'>>";
    const regenerated = await run(
      ['format', '--indent', '0', '--no-preserve-app-sequence'],
      src
    );
    expect(text(regenerated).trim()).toBe("dt'2024-01-01T00:00:00Z'");
  });

  test('--preserve-app-prefix takes precedence over the deprecated --preserve-app-sequence alias', async () => {
    const src = "dt<<'2024-01-01T00:00:00Z'>>";
    const r = await run(
      [
        'format',
        '--indent',
        '0',
        '--preserve-app-prefix',
        '--no-preserve-app-sequence',
      ],
      src
    );
    expect(text(r).trim()).toBe(src);
  });

  test('--modern-concat (default: off) renders preserved concatenation as t1<<...>>', async () => {
    const off = await run(['format', '--indent', '2'], '"a" + "b"');
    expect(text(off)).toBe('"a" +\n  "b"\n');
    const on = await run(
      ['format', '--indent', '2', '--modern-concat'],
      '"a" + "b"'
    );
    expect(text(on).trim()).toBe('t1<<"a", "b">>');
  });

  test('--modern-stream-syntax (default: off) renders indefinite-length strings as ilts<<...>>', async () => {
    const off = await run(['format', '--indent', '2'], '(_ "a", "b")');
    expect(text(off).trim()).toBe('(_ "a", "b")');
    const on = await run(
      ['format', '--indent', '2', '--modern-stream-syntax'],
      '(_ "a", "b")'
    );
    expect(text(on).trim()).toBe('ilts<<"a", "b">>');
  });
});

describe('cbor toHex', () => {
  test('emits an annotated hex dump', async () => {
    const r = await run(['toHex'], MAP_A1);
    expect(r.code).toBe(0);
    expect(text(r)).toContain('A1');
    expect(text(r)).toContain('--');
  });

  test('--comment-style "#" switches the comment marker', async () => {
    const r = await run(['toHex', '--comment-style', '#'], MAP_A1);
    expect(text(r)).toContain('#');
    expect(text(r)).not.toContain('--');
  });

  test('labels RFC 9277 tags', async () => {
    // 55799(1668546929([])) — self-described CBOR + CoAP Content-Format 112
    const r = await run(['toHex'], Buffer.from('d9d9f7da6374017180', 'hex'));
    expect(text(r)).toContain('Tag 55799 (self-described CBOR)');
    expect(text(r)).toContain('Tag 1668546929 (CoAP Content-Format 112)');
  });

  test('--no-annotate emits plain hex', async () => {
    const r = await run(['toHex', '--no-annotate'], MAP_A1);
    expect(text(r).trim()).toBe('a1616101');
  });
});

describe('cbor fromHex', () => {
  test('round-trips an annotated dump back to CBOR', async () => {
    const dump = await run(['toHex'], MAP_A1);
    const r = await run(['fromHex'], text(dump));
    expect(r.code).toBe(0);
    expect(hex(r)).toBe('a1616101');
  });

  test('--format plain parses bare hex with whitespace', async () => {
    const r = await run(['fromHex', '--format', 'plain'], 'a1 61 61\n01');
    expect(hex(r)).toBe('a1616101');
  });

  test('--format plain rejects non-hex characters', async () => {
    const r = await run(['fromHex', '--format', 'plain'], 'xyz');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('non-hex');
  });

  test('--format plain rejects odd-length hex', async () => {
    const r = await run(['fromHex', '--format', 'plain'], 'a16');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('odd-length');
  });
});

describe('cbor validate', () => {
  test('valid CBOR reports ok and exits 0', async () => {
    const r = await run(['validate'], MAP_A1);
    expect(r.code).toBe(0);
    expect(text(r)).toContain('ok (1 item)');
  });

  test('duplicate map keys report a warning and exit 1', async () => {
    const r = await run(['validate'], DUP_KEY);
    expect(r.code).toBe(1);
    expect(text(r)).toContain('warning');
    expect(text(r)).toContain('duplicate map key');
  });

  test('truncated CBOR reports invalid and exits 1', async () => {
    const r = await run(['validate'], Buffer.from('a261', 'hex'));
    expect(r.code).toBe(1);
    expect(text(r)).toContain('invalid');
  });

  test('report lines go to stdout; only the invalid case also writes to stderr', async () => {
    const ok = await run(['validate'], MAP_A1);
    expect(ok.stderr).toBe('');
    const warn = await run(['validate'], DUP_KEY);
    expect(warn.stderr).toBe('');
    const invalid = await run(['validate'], Buffer.from('a261', 'hex'));
    expect(invalid.stderr).toContain('cbor:');
  });

  test('any thrown error (not just parse/decode) reaches the invalid case', async () => {
    const badType = await run(['validate', '--type', 'bogus'], '1');
    expect(badType.code).toBe(1);
    expect(text(badType)).toContain('invalid');
    expect(badType.stderr).toContain('cbor:');

    const badFile = await run(['validate', join(dir, 'does-not-exist')]);
    expect(badFile.code).toBe(1);
    expect(text(badFile)).toContain('invalid');
    expect(badFile.stderr).toContain('cbor:');
  });

  test('--type cdn validates CDN text', async () => {
    const r = await run(['validate', '--type', 'cdn'], '{"a": 1} true');
    expect(r.code).toBe(0);
    expect(text(r)).toContain('ok (2 items)');
  });

  test('a CDN syntax error reports invalid with its location', async () => {
    const r = await run(['validate', '--type', 'cdn'], '{"a": }');
    expect(r.code).toBe(1);
    expect(text(r)).toContain('invalid');
    expect(r.stderr).toContain('line 1');
  });

  test('--type hex validates an annotated hex dump', async () => {
    const dump = await run(['toHex'], MAP_A1);
    const r = await run(['validate', '--type', 'hex'], text(dump));
    expect(r.code).toBe(0);
    expect(text(r)).toContain('ok (1 item)');
  });

  test('file name appears in the report', async () => {
    const file = join(dir, 'valid.cbor');
    await writeFile(file, MAP_A1);
    const r = await run(['validate', file]);
    expect(text(r)).toContain(file);
  });

  describe('--cddl', () => {
    let schema: string;
    beforeAll(async () => {
      schema = join(dir, 'person.cddl');
      await writeFile(schema, 'person = { name: tstr, ? age: uint }');
    });

    test('a matching item reports ok', async () => {
      const r = await run(
        ['validate', '--type', 'cdn', '--cddl', schema],
        '{"name": "kudo", "age": 42}'
      );
      expect(r.code).toBe(0);
      expect(text(r)).toContain('ok (1 item)');
    });

    test('a mismatching item is reported as a cddl violation and exits 1', async () => {
      const r = await run(
        ['validate', '--type', 'cdn', '--cddl', schema],
        '{"name": 42}'
      );
      expect(r.code).toBe(1);
      expect(text(r)).toContain('cddl violation');
      expect(text(r)).toContain('/name');
      expect(text(r)).toContain('invalid (1 item, 1 CDDL violation)');
    });

    test('--cddl-rule validates against a named rule instead of the root', async () => {
      const rule = join(dir, 'rule.cddl');
      await writeFile(rule, 'person = { name: tstr }\nage = uint');
      const asAge = await run(
        ['validate', '--type', 'cdn', '--cddl', rule, '--cddl-rule', 'age'],
        '42'
      );
      expect(asAge.code).toBe(0);
      const asPerson = await run(
        ['validate', '--type', 'cdn', '--cddl', rule, '--cddl-rule', 'age'],
        '"not a number"'
      );
      expect(asPerson.code).toBe(1);
      expect(text(asPerson)).toContain('cddl violation');
    });

    test('a regular validity warning and a cddl violation are both counted in the summary', async () => {
      const dupKeySchema = join(dir, 'dup-key.cddl');
      await writeFile(dupKeySchema, 'x = { a: tstr }');
      const r = await run(
        ['validate', '--cddl', dupKeySchema],
        DUP_KEY // {"a": 1, "a": 2} — duplicate key, and "a" fails the tstr rule
      );
      expect(r.code).toBe(1);
      expect(text(r)).toContain('warning: duplicate map key');
      expect(text(r)).toContain('cddl violation');
      expect(text(r)).toContain(
        'invalid (1 item, 1 warning, 1 CDDL violation)'
      );
    });

    test('a missing --cddl file is reported as invalid', async () => {
      const r = await run(
        ['validate', '--type', 'cdn', '--cddl', join(dir, 'missing.cddl')],
        '1'
      );
      expect(r.code).toBe(1);
      expect(text(r)).toContain('invalid');
    });

    test('invalid CDDL source itself is reported as invalid', async () => {
      const bad = join(dir, 'bad.cddl');
      await writeFile(bad, 'foo = {');
      const r = await run(['validate', '--type', 'cdn', '--cddl', bad], '1');
      expect(r.code).toBe(1);
      expect(text(r)).toContain('invalid');
      expect(r.stderr).toContain('CDDL parse error');
    });
  });
});

describe('--cddl on compile / decompile / format', () => {
  // {-1: "hi", "p": <<[1, "x"]>>}
  const TITLED = Buffer.from('a22062686961704482016178', 'hex');
  let schema: string;
  beforeAll(async () => {
    schema = join(dir, 'titled.cddl');
    await writeFile(
      schema,
      'msg = { ? &(title: -1) => tstr, ? p: bstr .cbor inner }\ninner = [uint, tstr]'
    );
  });

  test("compile resolves e'...' names defined by the schema", async () => {
    const r = await run(
      ['compile', '--cddl', schema],
      `{e'title': "hi", "p": <<[1, "x"]>>}`
    );
    expect(r.code).toBe(0);
    expect(hex(r)).toBe(TITLED.toString('hex'));
  });

  test("decompile spells schema-named keys as e'...' and expands .cbor bytes", async () => {
    const r = await run(
      ['decompile', '--indent', '0', '--cddl', schema],
      TITLED
    );
    expect(r.code).toBe(0);
    expect(text(r)).toBe(`{e'title':"hi","p":<<[1,"x"]>>}\n`);
    const plain = await run(['decompile', '--indent', '0'], TITLED);
    expect(text(plain)).toBe(`{-1:"hi","p":h'82016178'}\n`);
  });

  test('--cddl works with implicit decompile', async () => {
    const file = join(dir, 'titled.cbor');
    await writeFile(file, TITLED);
    const r = await run(['--cddl', schema, '-i', '0', file]);
    expect(r.code).toBe(0);
    expect(text(r)).toBe(`{e'title':"hi","p":<<[1,"x"]>>}\n`);
  });

  test("format rewrites schema-named keys as e'...'", async () => {
    const r = await run(['format', '--cddl', schema], '{-1: "a"}');
    expect(r.code).toBe(0);
    expect(text(r)).toBe(`{e'title': "a"}\n`);
  });

  test('an item that does not match the schema fails', async () => {
    const r = await run(['compile', '--cddl', schema], '{-1: 5}');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('CDDL validation failed');
  });

  test('--cddl-rule selects the rule to validate against', async () => {
    const r = await run(
      ['compile', '--cddl', schema, '--cddl-rule', 'inner'],
      '[1, "x"]'
    );
    expect(r.code).toBe(0);
    expect(hex(r)).toBe('82016178');
  });
});

describe('--extensions', () => {
  // tag 37 over 16 bytes — decompiles to UUID'…' only when uuid is enabled
  const UUID_TAGGED = Buffer.from(
    'd82550019e226f78d878928c9179013e6905e2',
    'hex'
  );

  test('default enables builtins and extras alike', async () => {
    const r = await run(['compile'], "[dt'2024-01-01T00:00:00Z', hash'foo']");
    expect(r.code).toBe(0);
  });

  test('none disables an extra extension (uuid tag renders generically)', async () => {
    const on = await run(['decompile', '--indent', '0'], UUID_TAGGED);
    expect(text(on).trim()).toBe("UUID'019e226f-78d8-7892-8c91-79013e6905e2'");
    const off = await run(
      ['decompile', '--indent', '0', '--extensions', 'none'],
      UUID_TAGGED
    );
    expect(text(off).trim()).toBe("37(h'019e226f78d878928c9179013e6905e2')");
  });

  test('none wraps disabled prefixes in CPA999 with a warning', async () => {
    const r = await run(
      ['compile', '--extensions', 'none'],
      "dt'2024-01-01T00:00:00Z'"
    );
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('warning');
    const back = await run(['decompile', '--indent', '0'], r.stdout);
    expect(text(back).trim()).toBe('999(["dt","2024-01-01T00:00:00Z"])');
  });

  test('a comma-separated allowlist enables exactly those extensions', async () => {
    const dt = await run(
      ['compile', '--extensions', 'dt,t1'],
      "dt'2024-01-01T00:00:00Z'"
    );
    expect(hex(dt)).toBe('1a65920080');
    const t1 = await run(['compile', '--extensions', 'dt,t1'], "t1<<'a','b'>>");
    expect(hex(t1)).toBe('626162');
    const hash = await run(
      ['compile', '--extensions', 'dt,t1', '--unresolved', 'error'],
      "hash'foo'"
    );
    expect(hash.code).toBe(1);
  });

  test('--unresolved error rejects disabled prefixes', async () => {
    const r = await run(
      ['compile', '--extensions', 'none', '--unresolved', 'error'],
      "dt'2024-01-01T00:00:00Z'"
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('dt');
  });

  test('validate surfaces disabled-extension usage as a hint, not a failure', async () => {
    const r = await run(
      ['validate', '--type', 'cdn', '--extensions', 'none'],
      "dt'2024-01-01T00:00:00Z'"
    );
    expect(r.code).toBe(0);
    expect(text(r)).toContain('hint');
    expect(text(r)).toContain('ok (1 item)');
  });

  test('an unknown extension name fails with the available list', async () => {
    const r = await run(['compile', '--extensions', 'bogus'], '1');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('bogus');
    expect(r.stderr).toContain('uuid');
  });

  test('works with the implicit decompile command', async () => {
    const r = await run(['--extensions', 'none', '--indent', '0'], UUID_TAGGED);
    expect(r.code).toBe(0);
    expect(text(r).trim()).toBe("37(h'019e226f78d878928c9179013e6905e2')");
  });
});

describe('round-trips', () => {
  test('compile → decompile → compile is stable', async () => {
    const src = '{"name": "cbor", "versions": [1, 2, 3], "data": h\'0203\'}';
    const bytes1 = await run(['compile'], src);
    const cdn = await run(['decompile'], bytes1.stdout);
    const bytes2 = await run(['compile'], text(cdn));
    expect(hex(bytes2)).toBe(hex(bytes1));
  });

  test('toHex → fromHex is stable for a sequence', async () => {
    // includes a float16 NaN with payload (f97ef0), which must survive
    const seq = Buffer.from('0102a1616101f97ef0', 'hex');
    const dump = await run(['toHex'], seq);
    const back = await run(['fromHex'], text(dump));
    expect(hex(back)).toBe('0102a1616101f97ef0');
  });
});
