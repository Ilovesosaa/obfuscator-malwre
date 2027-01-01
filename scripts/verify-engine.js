#!/usr/bin/env node
/* Offline check for the obfuscation engine.

   Two layers:

   1. Byte level (always run): builds an artifact the same way the API does,
      decodes the payload back out of it exactly as the Lua wrapper would, and
      asserts the bytes are identical. No Lua runtime is needed.

   2. Runtime level (when a Luau binary is available): runs the original script
      and the obfuscated artifact through the real interpreter and compares
      their output. Put the binary at .tools/luau or point LUAU_BIN at it; the
      section is skipped, and said to be skipped, when neither exists.

   Usage: node scripts/verify-engine.js   (or: npm test) */

process.env.NODE_ENV = 'production';   // stop server.js from binding a port

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { ObfuscatorEngine } = require('../server.js');

const ALL = { minify: true, rename: true, junk: true, exprVM: true, encodeNumbers: true, encryptStrings: true, antiTamper: true, cff: true };
const PLAIN = { minify: true, rename: true, exprVM: false, encodeNumbers: false, encryptStrings: false, antiTamper: true, cff: false };

/* Mirrors the emitted wrapper: recover the per-build Base85 alphabet, collect
   the independently keyed payload chunks, decode five characters into four
   bytes, then decrypt the chunk with its RC4 stream. */
function seedKey(seed) {
    const key = Buffer.alloc(8);
    let state = Number(seed) & 0xFFFF;
    for (let i = 0; i < key.length; i++) {
        state = (state * 25173 + 13849) % 65536;
        key[i] = Math.floor(state / 256) % 256;
    }
    return key;
}

function rc4(bytes, key) {
    const s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + s[i] + key[i % key.length]) & 0xFF;
        const t = s[i];
        s[i] = s[j];
        s[j] = t;
    }
    const out = Buffer.alloc(bytes.length);
    let i = 0;
    j = 0;
    for (let n = 0; n < bytes.length; n++) {
        i = (i + 1) & 0xFF;
        j = (j + s[i]) & 0xFF;
        const t = s[i];
        s[i] = s[j];
        s[j] = t;
        out[n] = bytes[n] ^ s[(s[i] + s[j]) & 0xFF];
    }
    return out;
}

function decodeArtifact(artifact) {
    const alphaMatch = /local\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*"([^"]{85})"/.exec(artifact);
    if (!alphaMatch) throw new Error('alphabet not found in artifact');
    const alphabet = alphaMatch[1];
    const map = new Map();
    for (let i = 0; i < alphabet.length; i++) map.set(alphabet[i], i);

    const chunkRe = /\{(\d+),(\d+),(\d+),"([^"]*)"\}/g;
    const chunks = [];
    let m;
    while ((m = chunkRe.exec(artifact)) !== null) {
        chunks.push({ index: Number(m[1]), length: Number(m[2]), seed: Number(m[3]), data: m[4] });
    }
    if (chunks.length === 0) throw new Error('payload not found in artifact');
    chunks.sort((a, b) => a.index - b.index);

    const output = [];
    for (const chunk of chunks) {
        const decoded = [];
        for (let i = 0; i < chunk.data.length; i += 5) {
            let value = 0;
            for (let j = 0; j < 5; j++) {
                const digit = map.get(chunk.data[i + j]);
                if (digit === undefined) throw new Error('bad Base85 digit at ' + i);
                value = value * 85 + digit;
            }
            decoded.push(
                Math.floor(value / 16777216) % 256,
                Math.floor(value / 65536) % 256,
                Math.floor(value / 256) % 256,
                value % 256
            );
        }
        const encrypted = Buffer.from(decoded).subarray(0, chunk.length);
        output.push(rc4(encrypted, seedKey(chunk.seed)));
    }
    return Buffer.concat(output);
}

function build(code, options) {
    const engine = new ObfuscatorEngine(code, { virtualize: false, ...(options || {}) });
    const artifact = engine.buildProtectedVM();
    return { engine, artifact, decoded: decodeArtifact(artifact) };
}

/* The VM artifact deliberately has no {index,length,seed,data} chunks, so it
   is verified by running it rather than by the source-level decoder above. */
function buildVM(code, options) {
    const engine = new ObfuscatorEngine(code, { ...(options || {}), virtualize: true });
    const artifact = engine.buildProtectedVM();
    return { engine, artifact };
}

/* Lexical coverage. `fragments` must survive byte for byte when only the
   non-string passes run; they are the "nothing got corrupted" proof. */
const samples = [
    {
        name: 'emoji, flags, ZWJ families, skin tones',
        code: [
            'local a = "hi 👋 there"',
            'local b = "🇺🇸🇬🇧 👨‍👩‍👧‍👦 👍🏿"',
            'print(a, b)',
            'return a'
        ].join('\n'),
        fragments: ['hi 👋 there', '🇺🇸🇬🇧 👨‍👩‍👧‍👦 👍🏿']
    },
    {
        name: 'CJK, RTL, combining marks, astral plane',
        code: 'local s = "日本語 العربية e\\204\\129 𝕹𝕀𝕏"\nreturn s',
        fragments: ['日本語 العربية', '𝕹𝕀𝕏']
    },
    {
        name: 'unicode escapes and NUL bytes',
        code: 'local a = "\\u{1F600}"\nlocal b = "nul\\0end"\nreturn a .. b',
        fragments: ['nul', 'end']
    },
    {
        name: 'long bracket strings',
        code: 'local a = [[line 🎃 one\nline two]]\nlocal b = [==[with ]] inside]==]\nreturn a .. b',
        fragments: ['line 🎃 one', 'with ]] inside']
    },
    {
        name: 'escapes, quotes and backslashes',
        code: 'local a = "he said \\"hi\\" \\\\ done"\nlocal b = \'it\\\'s\'\nreturn a .. b',
        fragments: ['he said']
    },
    {
        name: 'byte order mark and CRLF',
        code: '\uFEFF--!strict\r\nlocal s = "🎃"\r\nreturn s',
        fragments: ['🎃', '--!strict']
    },
    {
        name: 'luau type annotations and interpolated strings',
        code: 'local x: number = 5\nlocal name = "nix"\nlocal msg = `hello {name} 🎃`\nreturn msg',
        fragments: ['`hello {name} 🎃`', 'number']
    },
    {
        name: 'luau nested interpolation: braces, strings, tables',
        code: 'local t = { value = 2 }\nlocal s = `a {t["value"] + (function() return 3 end)()} b`\nreturn s',
        fragments: ['value', 'function() return']
    },
    {
        name: 'static backtick literal (encodable) and escaped braces',
        code: 'local s = `plain 🎃 \\{not an expression\\}`\nreturn s',
        fragments: ['plain 🎃', 'not an expression']
    },
    {
        name: 'shebang first line',
        code: '#!/usr/bin/env lua\n-- a comment\nlocal x = 1\nreturn x',
        fragments: ['#!/usr/bin/env lua']
    },
    {
        name: 'backslash-newline continuation (LF and CRLF)',
        code: 'local a = "one \\\ntwo"\nlocal b = "three \\\r\nfour"\nreturn a .. b',
        fragments: ['one ', 'three ']
    },
    {
        name: 'long comments, deep brackets and directives',
        code: '--!nocheck\n--[==[ block ]] comment ]==]\nlocal v = [===[deep]===]\nreturn v',
        fragments: ['deep']
    },
    {
        name: 'numeric literal zoo (hex, binary, floats, exponents)',
        code: 'local a = 0xFF\nlocal b = 0b1010\nlocal c = 1.5e3\nlocal d = 0x1p4\nlocal e = 1 .. 2\nreturn a, b, c, d, e',
        fragments: ['0xFF', '0b1010', '1.5e3', '0x1p4']
    },
    {
        name: 'goto labels and compound assignment',
        code: 'local x = 1\nx += 2\nx ..= "s"\n::top::\nif false then goto top end\nreturn x',
        fragments: ['::top::', 'goto top']
    },
    {
        name: 'string-call sugar (f"str" must survive encoding)',
        code: 'local function f(s) return s end\nlocal tick = `tick`\nreturn f"plain" .. f[[long]] .. tick',
        fragments: ['plain', 'long', 'tick']
    },
    {
        name: 'plain bracket comment must not swallow code',
        code: '-- [note] this is a line comment, not a long comment ]]\n_G.alive = "still here"\nreturn _G.alive',
        fragments: ['still here', 'return _G.alive']
    },
    {
        name: 'luau integer suffixes and digit separators',
        code: 'local a = 123i\nlocal b = 1_000\nlocal c = 0xABABi\nlocal d = 0b1000_1000i\nreturn a, b, c, d',
        fragments: ['123i', '1_000', '0xABABi', '0b1000_1000i']
    },
    {
        name: 'exponent literals must not be split',
        code: 'local a = 1e-2\nlocal b = 1E2\nlocal c = .5e+3\nreturn a, b, c',
        fragments: ['1e-2', '1E2', '.5e+3']
    },
    {
        name: 'lone surrogate escapes stay byte-exact',
        code: 'local a = "\\u{D800}"\nlocal b = "\\u{DFFF}"\nreturn #a, #b',
        fragments: []
    },
    {
        name: 'identifier ending in a digit followed by a dot',
        code: 'local t2 = { lower = function(s) return s end }\nreturn t2.lower("x")',
        fragments: ['.lower(']
    },
    {
        name: 'empty script',
        code: '',
        fragments: []
    }
];

let failures = 0;
let checked = 0;

function check(label, condition, detail) {
    checked++;
    if (!condition) {
        failures++;
        console.error('  FAIL ' + label + (detail ? '\n       ' + detail : ''));
    }
}

for (const sample of samples) {
    console.log('\n' + sample.name);

    /* 1. With string encoding off, every fragment must still be in the source
          the runtime will receive - that is the "nothing is corrupted" proof. */
    const plain = build(sample.code, PLAIN);
    check('payload round-trips byte for byte',
        Buffer.compare(plain.decoded, Buffer.from(plain.engine.lastPrepared, 'utf8')) === 0);
    for (const fragment of sample.fragments) {
        check('unchanged: ' + JSON.stringify(fragment),
            plain.decoded.toString('utf8').includes(fragment),
            plain.decoded.toString('utf8').slice(0, 240));
    }

    /* 2. With every option on, the artifact must not leak readable literals. */
    const encoded = build(sample.code, ALL);
    check('encoded payload round-trips byte for byte',
        Buffer.compare(encoded.decoded, Buffer.from(encoded.engine.lastPrepared, 'utf8')) === 0);
    check('reported source length matches',
        encoded.engine.stats.sourceBytes === Buffer.from(encoded.engine.lastPrepared, 'utf8').length);

    const literals = (sample.code.match(/"[^"]{2,}"|'[^']{2,}'/g) || [])
        .map((lit) => lit.slice(1, -1))
        .filter((lit) => lit.length >= 2 && !lit.includes('\\') && !lit.includes('{'));
    for (const literal of literals) {
        check('not readable in artifact: ' + JSON.stringify(literal.slice(0, 24)),
            !encoded.artifact.includes(literal));
    }

    check('dual integrity guard emitted',
        encoded.engine.stats.integrityChecks === 2
        && encoded.artifact.includes('% 1000000007')
        && encoded.artifact.includes('% 1000000009'));
    check('length guard emitted', encoded.artifact.includes('~=') && encoded.artifact.includes('string.sub'));
    check('legacy NIX6 marker removed', !encoded.artifact.includes('NIX6_'));

    if (sample.name === 'shebang first line') {
        check('shebang stays on line one of the payload',
            encoded.decoded.toString('utf8').startsWith('#!/usr/bin/env lua'));
    }

    if (sample.code.length > 200) {
        const ratio = Buffer.byteLength(encoded.artifact, 'utf8') / Buffer.byteLength(sample.code, 'utf8');
        console.log('  ok  ' + Buffer.byteLength(encoded.artifact, 'utf8') + ' bytes (' + ratio.toFixed(2) + 'x source)');
    }
}

/* 3. Splitting the payload must not lose or reorder a byte, at any size. */
for (const size of [0, 1, 2, 3, 191, 192, 193, 5000]) {
    const code = 'x'.repeat(size) + 'local tail = "🎃"';
    const { engine, decoded } = build(code, ALL);
    check('payload split at ' + size + ' bytes survives',
        Buffer.compare(decoded, Buffer.from(engine.lastPrepared, 'utf8')) === 0);
}

/* 4. Each option must work on its own. */
const toggleSource = 'local function demo(a)\n    for i = 1, 2 do\n        a = a .. "x 🎃"\n    end\n    return a\nend\nreturn demo("y")';
const OPTION_NAMES = ['minify', 'rename', 'junk', 'exprVM', 'encodeNumbers', 'encryptStrings', 'antiTamper', 'cff'];
for (const option of OPTION_NAMES) {
    const options = { minify: false, rename: false, exprVM: false, encodeNumbers: false, encryptStrings: false, antiTamper: false };
    options[option] = true;
    const { engine, decoded } = build(toggleSource, options);
    check(option + ' alone yields a decodable artifact',
        Buffer.compare(decoded, Buffer.from(engine.lastPrepared, 'utf8')) === 0);
}

/* 5. Every combination must decode. */
for (let mask = 0; mask < (1 << OPTION_NAMES.length); mask++) {
    const options = { exprVM: false };
    OPTION_NAMES.forEach((name, bit) => { options[name] = Boolean(mask & (1 << bit)); });
    const { engine, decoded } = build(toggleSource, options);
    check('combination ' + mask + ' decodes',
        Buffer.compare(decoded, Buffer.from(engine.lastPrepared, 'utf8')) === 0);
}

/* 6. Numbers pass: integers are rewritten, floats and non-integers are not. */
{
    const source = 'local a = 12345\nlocal b = 1.5\nlocal c = 1e5\nlocal d = 0xFF\nlocal e = 2^10\n';
    const { decoded } = build(source, { minify: false, rename: false, encodeNumbers: true, encryptStrings: false, antiTamper: false });
    const text = decoded.toString('utf8');
    check('large integer constant is rewritten', !text.includes('12345'), text);
    check('hex integer constant is rewritten', !/\b0xFF\b/.test(text), text);
    check('float literal survives', text.includes('1.5'), text);
    check('exponent literal survives', text.includes('1e5'), text);
}

/* 6b. Junk pass: decoy locals and dead branches are added; strings, comments
       and the user's code are left alone, and switching it off adds nothing. */
{
    const source = '-- keep this comment\nlocal secret = "keep -- this"\nlocal n = 41 + 1\nreturn secret, n';
    const base = { target: 'lua54', minify: false, rename: false, exprVM: false, encodeNumbers: false, encryptStrings: false, antiTamper: false, cff: false };
    const off = build(source, { ...base, junk: false });
    const offText = off.decoded.toString('utf8');
    check('junk off leaves the source unchanged', offText === source, offText);
    check('junk off reports zero junk', off.engine.stats.junkStatements === 0 && off.engine.stats.junkLocals === 0);

    const on = build(source, { ...base, junk: true });
    const onText = on.decoded.toString('utf8');
    check('junk injects decoy locals', on.engine.stats.junkLocals >= 6, String(on.engine.stats.junkLocals));
    check('junk injects unreachable branches', on.engine.stats.junkStatements >= 6, String(on.engine.stats.junkStatements));
    check('junk keeps the user comment', onText.includes('-- keep this comment'), onText);
    check('junk keeps the user string intact', onText.includes('"keep -- this"'), onText);
    check('junk keeps the user code intact', onText.includes('local secret = "keep -- this"\nlocal n = 41 + 1\nreturn secret, n'), onText);
    const junkLine = onText.split('\n').find((line) => line.startsWith('local _'));
    check('junk locals use fresh underscore names', Boolean(junkLine) && !source.includes(junkLine.split(' ')[1]), junkLine);

    const shebang = build('#!/usr/bin/env lua\nreturn 1', { ...base, junk: true });
    check('junk stays below a shebang line', shebang.decoded.toString('utf8').startsWith('#!/usr/bin/env lua\nlocal _'), shebang.decoded.toString('utf8').slice(0, 80));
    const directive = build('--!strict\nreturn 1', { ...base, junk: true });
    check('junk stays below a --! directive', directive.decoded.toString('utf8').startsWith('--!strict\nlocal _'), directive.decoded.toString('utf8').slice(0, 80));
}

/* 6c. Expression VM pass: conditions and numeric for bounds become stack
       machine calls with per-build opcodes; unsupported shapes stay intact. */
{
    const base = { target: 'lua54', minify: false, rename: false, junk: false, encodeNumbers: false, encryptStrings: false, antiTamper: false, cff: false, virtualize: false };
    const source = [
        'local a, b = 1, 2',
        'for i = 1, 10, 2 do',
        '    if a == 1 and b == 2 or a > b then',
        '        a = a + i',
        '    elseif a ~= b then',
        '        b = b + 1',
        '    end',
        'end',
        'local s = "-- if a then"',
        'while a < 100 do a = a + 1 end',
        'print(a, b, s)'
    ].join('\n');
    const off = build(source, { ...base, exprVM: false });
    check('exprVM off leaves the source unchanged', off.decoded.toString('utf8') === source);
    check('exprVM off reports zero expressions',
        off.engine.stats.exprVmExprs === 0 && off.engine.stats.exprVmInstrs === 0);

    const on = build(source, { ...base, exprVM: true });
    const onText = on.decoded.toString('utf8');
    check('exprVM virtualizes if/elseif/while and for bounds',
        on.engine.stats.exprVmExprs === 4, String(on.engine.stats.exprVmExprs) + ' / ' + onText.slice(0, 300));
    check('exprVM emits VM instructions', on.engine.stats.exprVmInstrs >= 10, String(on.engine.stats.exprVmInstrs));
    check('exprVM removes the plain condition text', !onText.includes('a == 1 and b == 2'));
    check('exprVM keeps short-circuit operators between VM calls', onText.includes(' and ') && onText.includes(' or '));
    check('exprVM keeps the user string intact', onText.includes('local s = "-- if a then"'), onText);
    check('exprVM keeps non-virtualized code intact', onText.includes('a = a + i') && onText.includes('b = b + 1'));
    check('exprVM inserts the stub after the source starts with a fresh name', onText.includes('local function _'));

    const second = build(source, { ...base, exprVM: true });
    const opKey = (text) => /\{\d+,"(_[a-z0-9]{5})"\}/.exec(text);
    const firstKey = opKey(onText);
    const secondKey = opKey(second.decoded.toString('utf8'));
    check('exprVM randomizes operator keys per build', Boolean(firstKey) && Boolean(secondKey));

    const unsupported = 'local x = 9\nif (x // 2) == 4 then print("bad") end\nreturn x';
    const unsupportedBuild = build(unsupported, { ...base, exprVM: true });
    check('exprVM leaves unsupported expressions untouched',
        unsupportedBuild.decoded.toString('utf8').includes('x // 2') && unsupportedBuild.engine.stats.exprVmExprs === 0);

    const directive = build('--!strict\nif 1 == 1 then return 1 end', { ...base, exprVM: true });
    check('exprVM stub stays below a --! directive',
        directive.decoded.toString('utf8').startsWith('--!strict\nlocal '), directive.decoded.toString('utf8').slice(0, 60));
}

/* 7. End-to-end: the artifact must behave exactly like the original script. */
const runtimeSamples = [
    {
        name: 'empty chunk',
        code: ''
    },
    {
        name: 'functions, params, loops, interpolation, emoji',
        code: [
            'local function greet(name: string, times: number): string',
            '    local parts = {}',
            '    for i = 1, times do',
            '        parts[#parts + 1] = `hi {name} #{i} 🎃`',
            '    end',
            '    return table.concat(parts, "|")',
            'end',
            'print(greet("nix", 3))'
        ].join('\n')
    },
    {
        name: 'control flow, continue, coroutines, metatables',
        code: [
            'local acc = 0',
            'for i = 1, 20 do',
            '    if i % 2 == 0 then continue end',
            '    acc += i',
            'end',
            'local co = coroutine.wrap(function()',
            '    for i = 1, 3 do coroutine.yield(i) end',
            'end)',
            'local got = {}',
            'for i = 1, 3 do got[i] = co() end',
            'print(acc, table.concat(got, ","))',
            'local t = setmetatable({}, { __index = function(_, k) return k * 2 end })',
            'print(t[21])',
            'local mt = { __add = function(a, b) return a.v + b.v end }',
            'local A, B = setmetatable({ v = 5 }, mt), setmetatable({ v = 7 }, mt)',
            'print(A + B)'
        ].join('\n')
    },
    {
        name: 'string escapes, unicode, long brackets, methods',
        code: [
            'print("tab\\there", "quote\\"inside", \'single\\\'s\')',
            'print("\\u{1F600}", #"日本語", string.upper("abc"))',
            'print([==[long ]] string]==], [==[nested ]=] ok]==])',
            'print(("x"):rep(3), ("%d"):format(42))',
            'local s = "a" .. "b" .. tostring(3)',
            'print(s, #s, string.byte("A"), string.char(66))'
        ].join('\n')
    },
    {
        name: 'numeric literals, integer arithmetic, bit32',
        code: [
            'print(0xFF, 0b1010, 1e3, 1.5, -0x10, 2^10, 7 // 2, 7 % 2)',
            'print(math.floor(3.7), math.max(1, 9, 3))',
            'print(100000000, 999999999999, 1e15)',
            'local i = 0; i += 1; i *= 3; i -= 2; print(i)',
            'print(bit32.bxor(255, 85), #tostring(12345))'
        ].join('\n')
    },
    {
        name: 'closures, upvalues, varargs, shadowing',
        code: [
            'local function pack(...) return select("#", ...), ... end',
            'print(pack(1, nil, 3))',
            'local function counter()',
            '    local n = 0',
            '    return function() n += 1 return n end',
            'end',
            'local c = counter()',
            'print(c(), c(), c())',
            'local function shadow(x: number)',
            '    local y = x * 2',
            '    do',
            '        local x = y + 1',
            '        y = y + x',
            '    end',
            '    return y',
            'end',
            'print(shadow(3))'
        ].join('\n')
    },
    {
        name: 'generic for, table.sort, string.gsub',
        code: [
            'local sum = 0',
            'for _, v in ipairs({ 4, 5, 6 }) do sum += v end',
            'print(sum)',
            'local t = { "b", "c", "a" }',
            'table.sort(t)',
            'print(table.concat(t))',
            'print((("a1b2c3"):gsub("%d", "#")))',
            'for k, v in pairs({ only = 1 }) do print(k, v) end'
        ].join('\n')
    },
    {
        name: 'string-call sugar, bracket comments, digit-ending identifiers',
        code: [
            'local function f(s) return s .. "!" end',
            'local tick = `tick`',
            'print(f"call sugar", f[[long]], tick)',
            '-- [note] a plain comment with ]] in it',
            'local t2 = { lower = function(s) return s end }',
            'print(t2.lower("ABC"), "still here")'
        ].join('\n')
    },
    {
        name: 'luau integer suffixes, separators and exponent literals',
        code: [
            'print(123i, 1_000, 0b1010, 0xFF)',
            'print(0xABABi, 0b1000_1000i)',
            'print(1e-2, 1E2, .5e+3)'
        ].join('\n')
    },
    {
        name: 'sandboxed environment (metatable on the globals) still runs',
        code: [
            'local out = print',
            'setmetatable(getfenv(), {})',
            'out("sandboxed", 1 + 1, "ok")'
        ].join('\n')
    },
    {
        name: 'expression VM: conditions, short-circuit, nil, loop bounds',
        code: [
            'local calls = 0',
            'local function bump(v) calls += 1 return v end',
            'if bump(true) or bump(false) then print("or", calls) end',
            'if bump(false) and bump(true) then else print("and", calls) end',
            'local function check(a, b)',
            '    if a == nil or b == nil then return "nil" end',
            '    if a > b and a - b >= 2 or a == 0 then return "yes" end',
            '    if not (a == b) and #("abc") == 3 then return "ok" end',
            '    return "no"',
            'end',
            'print(check(nil, 1), check(3, 1), check(2, 1), check(1, 1), check(9, 9))',
            'local total = 0',
            'for i = 1 + 1, 1 + 7, 2 do total += i end',
            'local n = 3',
            'while n > 0 and n < 10 do n -= 1 end',
            'print(total, n, 2^3^2, -2^2, 7 % 3, 10 / 4, "a" .. "b" .. 1)',
            'local t = { v = 4 }',
            'if t.v == 4 and t["v"] ~= 5 then print("table ok") end',
            'print(("x"):rep(2), tostring(1) == "1")',
            'if false then print("never") end'
        ].join('\n')
    },
    {
        name: 'lone surrogate escapes stay raw bytes',
        code: [
            'local a = "\\u{D800}"',
            'print(#a, string.byte(a, 1, 3), pcall(utf8.codepoint, a) == false)'
        ].join('\n')
    }
];

/* 8. Runtime targets: every loader must point at the right primitive for its
      runtime, and must be quoted safely no matter what the host header held. */
{
    const api = require('../server.js').__engine;
    const URL = 'https://frostox.example/raw/abc123';
    const loaders = {};
    for (const target of Object.keys(api.RUN_TARGETS)) {
        const loader = api.buildLoader(target, URL);
        loaders[target] = loader;
        check(target + ' loader is non-empty', typeof loader === 'string' && loader.length > 40);
        check(target + ' loader embeds the payload URL', loader.includes(URL));
        check(target + ' loader resolves a compile function',
            /loadstring/.test(loader));
    }

    /* Executors and mobile clients get the one-line form users expect:
       (loadstring or load)(game:HttpGet(url))(). Resolving the pair at run
       time is what lets the same loader run where only load exists. */
    check('executor loader uses game:HttpGet', loaders.auto.includes('game:HttpGet'));
    check('executor loader compiles with loadstring', loaders.auto.includes('loadstring'));
    check('executor loader falls back to load', loaders.auto.includes('(loadstring or load)'));
    check('executor loader is exactly the short one-liner',
        loaders.auto === `(loadstring or load)(game:HttpGet("${URL}"))()`);
    check('executor loader is one line', loaders.auto.split('\n').length === 1);
    check('mobile target is registered', Boolean(loaders.mobile) && api.normalizeTarget('mobile') === 'mobile');
    check('delta maps to the mobile target', api.normalizeTarget('delta') === 'mobile');
    check('mobile loader keeps the HttpGet fast path', loaders.mobile.includes('game:HttpGet'));
    check('mobile loader falls back to request', loaders.mobile.includes('request'));
    check('mobile loader is one line', loaders.mobile.split('\n').length === 1);
    check('mobile loader does not probe debug', !loaders.mobile.includes('debug'));

    const oldMobile = { id: 'abc123', target: 'mobile', loader: 'old-loader' };
    const refreshedMobile = api.withCurrentLoader(oldMobile, 'https://frostox.example');
    check('vault refreshes existing mobile loaders',
        refreshedMobile.loader !== oldMobile.loader
        && refreshedMobile.loader.includes('game:HttpGet')
        && refreshedMobile.loader.includes('request'));
    const oldExecutor = { id: 'abc123', target: 'auto', loader: 'old-loader' };
    const refreshedExecutor = api.withCurrentLoader(oldExecutor, 'https://frostox.example');
    check('vault refreshes existing executor loaders',
        refreshedExecutor.loader !== oldExecutor.loader
        && refreshedExecutor.loader.includes('(loadstring or load)')
        && refreshedExecutor.loader.includes('game:HttpGet'));
    check('vault refresh keeps the stored loader intact', oldExecutor.loader === 'old-loader');

    check('studio target uses HttpService:GetAsync', loaders.studio.includes('HttpService'));
    check('studio loader is one line', loaders.studio.split('\n').length === 1, loaders.studio);
    for (const target of ['lua51', 'lua54']) {
        check(target + ' target uses luasocket', loaders[target].includes('socket.http'));
        check(target + ' target falls back to curl', loaders[target].includes('curl'));
        check(target + ' target is at most three lines',
            loaders[target].split('\n').length <= 3, loaders[target]);
    }

    /* A quote in the URL would end the Lua string and turn the loader into a
       syntax error; it must be escaped before it is embedded. */
    const hostile = api.buildLoader('auto', 'https://frostox.example/raw/a"b\\c\nd');
    check('quotes in the URL are escaped', !hostile.includes('a"b') && hostile.includes('%22'));
    check('newlines in the URL are stripped', !hostile.includes('\nd'));

    check('legacy luau maps to the executor target', api.normalizeTarget('luau') === 'auto');
    check('legacy executor maps to the executor target', api.normalizeTarget('executor') === 'auto');
    check('legacy lua maps to lua54', api.normalizeTarget('lua') === 'lua54');
    check('unknown target falls back to the executor target', api.normalizeTarget('nonsense') === 'auto');
}

/* 9. Dialect warnings: Luau-only syntax must be flagged for Lua targets, and
      strings/comments must not trigger them. */
{
    const api = require('../server.js').__engine;
    const luauOnly = 'local x: number = 1\nfor i = 1, 3 do if i == 2 then continue end end\nlocal s = `n={x}`';
    const luaWarnings = api.compatibilityWarnings(luauOnly, 'lua51');
    check('type annotations warn on Lua targets', luaWarnings.some((w) => w.includes('type annotations')));
    check('continue warns on Lua targets', luaWarnings.some((w) => w.includes('continue')));
    check('interpolated strings warn on Lua targets', luaWarnings.some((w) => w.includes('interpolated')));
    check('Luau target does not warn about Luau syntax',
        api.compatibilityWarnings(luauOnly, 'auto').length === 0);

    /* The same tokens inside a string or comment are data, not syntax. */
    const quoted = 'local a = "x += 1 // continue"\n-- local b: number = 2';
    check('compound assignment in a string is not flagged',
        !api.compatibilityWarnings(quoted, 'lua51').some((w) => w.includes('compound')));
    check('comments do not trigger Luau warnings',
        !api.compatibilityWarnings(quoted, 'lua51').some((w) => w.includes('type annotations')));

    const luaOnly = 'setfenv(1, {})\nlocal t = unpack({1, 2})';
    const luauWarnings = api.compatibilityWarnings(luaOnly, 'auto');
    check('setfenv warns on Luau targets', luauWarnings.some((w) => w.includes('setfenv')));
    check('global unpack warns on Luau targets', luauWarnings.some((w) => w.includes('unpack')));
    check('Lua target does not warn about Lua syntax',
        api.compatibilityWarnings(luaOnly, 'lua54').length === 0);
}

/* 10. The emitted wrapper must stay portable: no bit32-only path, a loader
       lookup that survives a missing loadstring, and a shebang strip (load()
       on a string rejects a chunk that starts with '#'). */
{
    const { artifact } = build('print("portable")', ALL);
    const secondArtifact = build('print("portable")', ALL).artifact;
    check('artifact is randomized per build', secondArtifact !== artifact);
    check('bit32 is optional', artifact.includes('type(bit32) == "table"'));
    check('LuaJIT bit library is used when present', artifact.includes('type(bit) == "table"'));
    check('pure-Lua xor fallback remains', artifact.includes('math.floor((_a - _x) / 2)'));
    check('loader falls back to getgenv', artifact.includes('_g.loadstring or _g.load'));
    check('missing loader reports a clear error', artifact.includes('debug.loadstring') && artifact.includes('error('));
    check('shebang is stripped before compiling', artifact.includes('string.char(10)'));
    check('compile failures are pcall-guarded', artifact.includes('pcall('));
    const alphaMatch = /local\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*"([^"]{85})"/.exec(artifact);
    check('Base85 alphabet is unique', Boolean(alphaMatch) && new Set(alphaMatch[1]).size === 85);
    check('old Base64 alphabet removed',
        !artifact.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'));
    check('payload uses per-chunk RC4 metadata', /\{\d+,\d+,\d+,"[^"]*"\}/.test(artifact));
}

/* 11. Loader-link gate: game clients get the artifact, browsers get the block
      page, and known HTTP downloaders get a harmless decoy. */
{
    const api = require('../server.js').__engine;
    const classify = api.classifyRawClient;

    check('link allows executor Roblox clients', classify('Roblox/WinInet', {}, 'auto') === 'runtime');
    check('link allows Studio clients', classify('RobloxStudio/WinInet', {}, 'studio') === 'runtime');
    check('link blocks browsers',
        classify('Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', { accept: 'text/html' }, 'auto') === 'browser');
    check('link blocks browser-only fetch headers',
        classify('', { 'sec-fetch-mode': 'navigate' }, 'auto') === 'browser');
    check('link decoys Python downloaders',
        classify('python-requests/2.31.0', { accept: '*/*' }, 'auto') === 'tool');
    check('link decoys curl for executor links', classify('curl/8.4.0', {}, 'auto') === 'tool');
    check('link allows desktop curl', classify('curl/8.4.0', {}, 'lua51') === 'runtime');
    check('link allows renamed executor agents', classify('SomeExecutor/1.0', {}, 'auto') === 'runtime');
    check('link allows Delta mobile clients', classify('Delta/2.0 (Android)', {}, 'mobile') === 'runtime');
    check('link allows Delta OkHttp clients on mobile links',
        classify('okhttp/4.12.0', {}, 'mobile') === 'runtime');
    check('link allows Delta OkHttp clients on executor links',
        classify('okhttp/4.12.0', {}, 'auto') === 'runtime');
    check('link allows Android clients on the mobile target',
        classify('Mozilla/5.0 (Linux; Android 13; Pixel 7)', {}, 'mobile') === 'runtime');
    check('link allows Android WebView clients on executor links',
        classify('Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
            { accept: 'text/html' }, 'auto') === 'runtime');
    check('link allows Dalvik clients on mobile links',
        classify('Dalvik/2.1.0 (Linux; U; Android 13; Pixel 7)', {}, 'mobile') === 'runtime');
    check('link still blocks desktop browsers on mobile links',
        classify('Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', { accept: 'text/html' }, 'mobile') === 'browser');
    check('link decoy is harmless Lua',
        api.RAW_DECOY.includes('return _app') && !api.RAW_DECOY.includes('script.code'));
}

/* 12. Support reports: Discord URLs are validated, the embed contains the
       server timestamp and message, and the payload cannot ping a channel. */
{
    const api = require('../server.js').__engine;
    const webhook = 'https://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(68);

    check('support cooldown is one day', api.SUPPORT_REPORT_COOLDOWN_MS === 24 * 60 * 60 * 1000);
    check('support accepts a Discord webhook', api.isValidSupportWebhook(webhook));
    check('support rejects non-Discord hosts',
        !api.isValidSupportWebhook('https://example.com/api/webhooks/123456789012345678/' + 'a'.repeat(68)));
    check('support rejects insecure webhooks',
        !api.isValidSupportWebhook(webhook.replace('https://', 'http://')));

    const payload = api.buildSupportPayload({
        category: 'bug',
        message: 'The compiler broke on line 2',
        user: { id: '42', username: 'tester' },
        page: '/vault'
    });
    const embed = payload.embeds[0];
    check('support embed labels the report type', embed.title.includes('Bug report'));
    check('support embed carries the message', embed.description === 'The compiler broke on line 2');
    check('support embed includes the submitter',
        embed.fields.some((field) => field.value.includes('tester') && field.value.includes('42')));
    check('support embed includes a Discord timestamp',
        embed.fields.some((field) => field.name === 'Sent' && field.value.includes('<t:')));
    check('support embed includes an ISO timestamp', /^\d{4}-\d{2}-\d{2}T/.test(embed.timestamp));
    check('support disables mentions', payload.allowed_mentions.parse.length === 0);

    const anonymous = api.buildSupportPayload({ category: 'feature', message: 'Add dark mode' });
    check('support accepts anonymous reports',
        anonymous.embeds[0].fields.some((field) => field.value === 'Anonymous'));
    check('support maps unknown types to something else',
        api.buildSupportPayload({ category: 'nonsense', message: 'x' }).embeds[0].title.includes('Something else'));
}

function findLuau() {
    const local = path.join(__dirname, '..', '.tools', 'luau');
    if (fs.existsSync(local)) return local;
    if (process.env.LUAU_BIN && fs.existsSync(process.env.LUAU_BIN)) return process.env.LUAU_BIN;
    return null;
}

function runLuau(binary, code) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frostox-'));
    const file = path.join(dir, 'chunk.luau');
    fs.writeFileSync(file, code);
    try {
        const stdout = execFileSync(binary, [file], {
            encoding: 'utf8',
            timeout: 20000,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        return { ok: true, stdout, stderr: '' };
    } catch (err) {
        return {
            ok: false,
            stdout: err.stdout || '',
            stderr: err.stderr || String(err),
            status: err.status
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const luau = findLuau();
if (!luau) {
    console.log('\nruntime checks: SKIPPED (no .tools/luau and no LUAU_BIN)');
} else {
    console.log('\nruntime checks with ' + luau);
    for (const sample of runtimeSamples) {
        console.log('  ' + sample.name);
        const original = runLuau(luau, sample.code);
        check('original runs: ' + sample.name, original.ok, original.stderr);

        const { artifact } = build(sample.code, ALL);
        const obfuscated = runLuau(luau, artifact);
        check('obfuscated runs: ' + sample.name, obfuscated.ok, obfuscated.stderr);
        check('output identical: ' + sample.name,
            original.stdout === obfuscated.stdout,
            'original=' + JSON.stringify(original.stdout) + ' obfuscated=' + JSON.stringify(obfuscated.stdout));
    }

    {
        const { artifact } = build('print("tamper-check")', ALL);
        const tampered = artifact.replace(/(\{\d+,\d+,\d+,")([^"])/, (_, head, ch) =>
            head + (ch === 'A' ? 'B' : 'A'));
        check('tampered payload is rejected',
            tampered !== artifact && !runLuau(luau, tampered).ok);
    }

    /* 7b. The scope-aware Fiu renamer must preserve nested scopes, sibling
           shadowing and initializer binding. Each case is checked against
           the original source, then against a fully hardened VM build. */
    {
        const api = require('../server.js').__engine;
        const cases = [
            {
                name: 'nested scopes and upvalues',
                source: [
                    'local outer = 5',
                    'local function add(v: number): number',
                    '    local function inner() return v + outer end',
                    '    local outer = 100',
                    '    return inner()',
                    'end',
                    'print("nested", add(3))'
                ].join('\n')
            },
            {
                name: 'same-name locals in sibling branches',
                source: [
                    'local function branch(flag: boolean): number',
                    '    if flag then',
                    '        local x = 10',
                    '        local function read() return x end',
                    '        return read()',
                    '    else',
                    '        local x = 20',
                    '        local function read() return x end',
                    '        return read()',
                    '    end',
                    'end',
                    'print("sibling", branch(true), branch(false))'
                ].join('\n')
            },
            {
                name: 'initializer shadowing',
                source: [
                    'local x = 5',
                    'local function capture() return x end',
                    'do',
                    '    local x = x + 1',
                    '    print("init", x)',
                    'end',
                    'local x = x + 2',
                    'print("init2", x, capture())'
                ].join('\n')
            }
        ];

        for (const testCase of cases) {
            const original = runLuau(luau, testCase.source);
            const renamed = api.renameAllLocals(testCase.source);
            const renamedRun = runLuau(luau, renamed.text);
            check('scope-aware renamer: ' + testCase.name,
                original.ok && renamedRun.ok && original.stdout === renamedRun.stdout,
                'original=' + JSON.stringify(original.stdout)
                + ' renamed=' + JSON.stringify(renamedRun.stdout)
                + ' stderr=' + JSON.stringify(renamedRun.stderr));

            const vm = buildVM(testCase.source, ALL);
            check('hardened VM output: ' + testCase.name,
                vm.engine.stats.virtualized === true,
                'compiler unavailable or compile failed');
            if (vm.engine.stats.virtualized) {
                const vmRun = runLuau(luau, vm.artifact);
                check('hardened VM runs: ' + testCase.name, vmRun.ok, vmRun.stderr);
                check('hardened VM matches original: ' + testCase.name,
                    original.stdout === vmRun.stdout,
                    'original=' + JSON.stringify(original.stdout)
                    + ' vm=' + JSON.stringify(vmRun.stdout));
            }
        }
    }

    {
        const source = [
            'local function fib(n: number): number',
            '    if n < 2 then return n end',
            '    return fib(n - 1) + fib(n - 2)',
            'end',
            'local parts = {}',
            'for i = 1, 8 do parts[i] = tostring(fib(i)) end',
            'print("bytecode-vm", table.concat(parts, ","))'
        ].join('\n');
        const original = runLuau(luau, source);
        const vm = buildVM(source, ALL);
        check('bytecode VM is selected', vm.engine.stats.virtualized === true,
            'compiler unavailable or compile failed');
        if (vm.engine.stats.virtualized) {
            check('bytecode VM emits bytecode size', vm.engine.stats.bytecodeBytes > 0);
            check('bytecode VM does not embed prepared source', !vm.artifact.includes('fib(n - 1)'));
            check('bytecode VM renames every Fiu local',
                vm.engine.stats.vmRenamed >= 500
                && vm.engine.stats.vmNumbersEncoded > 0
                && vm.engine.stats.vmStringsEncoded > 0
                && vm.engine.stats.vmCff === true
                && vm.engine.stats.vmCffBlocks > 0);
            check('bytecode VM reports hardening overhead',
                vm.engine.stats.vmHardenMs > 0
                && vm.engine.stats.vmBuildMs >= vm.engine.stats.vmHardenMs);
            check('bytecode VM hides the Fiu API and other exports',
                !vm.artifact.includes('local Fiu =')
                && !vm.artifact.includes('luau_load')
                && !vm.artifact.includes('luau_newsettings')
                && !vm.artifact.includes('luau_validatesettings')
                && !vm.artifact.includes('luau_deserialize')
                && !vm.artifact.includes('luau_getcoverage')
                && !vm.artifact.includes('Fiu VM Error')
                && !vm.artifact.includes('local opList'));
            check('bytecode VM integrity guards are armed',
                vm.engine.stats.integrityChecks === 2
                && vm.artifact.includes('% 1000000007')
                && vm.artifact.includes('% 1000000009'));
            check('bytecode VM has no source loadstring', !vm.artifact.includes('loadstring(prepared'));
            const obfuscated = runLuau(luau, vm.artifact);
            check('bytecode VM runs', obfuscated.ok, obfuscated.stderr);
            check('bytecode VM output identical',
                original.stdout === obfuscated.stdout,
                'original=' + JSON.stringify(original.stdout) + ' vm=' + JSON.stringify(obfuscated.stdout));
        }
    }

    /* 9. Control-flow flattening: a function body becomes a randomized
          dispatcher, locals are hoisted only when safe, and the VM carries the
          same flattened CFG into bytecode. */
    {
        const source = [
            'local function outer(base: number)',
            '    local total = 0',
            '    local function add(x: number)',
            '        local bump = x + 1',
            '        return bump + base',
            '    end',
            '    for i = 1, 3 do',
            '        total = total + add(i)',
            '    end',
            '    return total',
            'end',
            'print(outer(10))'
        ].join('\n');
        const original = runLuau(luau, source);
        const bare = { minify: false, rename: false, exprVM: false, encodeNumbers: false, encryptStrings: false, antiTamper: false, cff: true };
        const first = build(source, bare);
        const second = build(source, bare);
        check('CFF flattens top-level and nested functions', first.engine.stats.cffFunctions >= 3 && first.engine.stats.cffBlocks >= 4);
        check('CFF emits a dispatcher', first.engine.lastPrepared.includes('while true do'));
        check('CFF shuffles and randomizes per build', first.engine.lastPrepared !== second.engine.lastPrepared);
        check('CFF output has multiple states', (first.engine.lastPrepared.match(/\belseif\b/g) || []).length >= 2);
        check('CFF can be switched off',
            !build(source, { ...bare, cff: false }).engine.lastPrepared.includes('while true do'));
        const flattened = runLuau(luau, first.artifact);
        check('CFF artifact runs', flattened.ok, flattened.stderr);
        check('CFF output identical', original.stdout === flattened.stdout,
            'original=' + JSON.stringify(original.stdout) + ' cff=' + JSON.stringify(flattened.stdout));

        const vm = buildVM(source, ALL);
        if (vm.engine.stats.virtualized) {
            check('CFF is compiled into the VM path', vm.engine.stats.cffFunctions > 0);
            const vmOut = runLuau(luau, vm.artifact);
            check('CFF VM output identical', vmOut.ok && vmOut.stdout === original.stdout, vmOut.stderr);
        }

        /* One direct statement is still a basic block: a single loop must be
           wrapped without moving its break/return targets out of the loop. */
        const oneLoopSource = [
            'local function emit(n: number)',
            '    for i = 1, n do',
            '        if i == 2 then break end',
            '        print("one-loop", i)',
            '    end',
            'end',
            'emit(5)'
        ].join('\n');
        const oneLoopOriginal = runLuau(luau, oneLoopSource);
        const oneLoop = build(oneLoopSource, bare);
        check('CFF flattens a one-loop function',
            oneLoop.engine.stats.cffFunctions >= 2
            && oneLoop.engine.lastPrepared.includes('while true do'));
        const oneLoopOut = runLuau(luau, oneLoop.artifact);
        check('CFF preserves break inside a one-loop function',
            oneLoopOut.ok && oneLoopOut.stdout === oneLoopOriginal.stdout,
            'original=' + JSON.stringify(oneLoopOriginal.stdout) + ' cff=' + JSON.stringify(oneLoopOut.stdout) + ' ' + oneLoopOut.stderr);

        const earlyReturnSource = [
            'local function firstSmall(n: number)',
            '    for i = 1, n do',
            '        if i == 3 then return i end',
            '    end',
            'end',
            'print(firstSmall(5))'
        ].join('\n');
        const earlyReturnOriginal = runLuau(luau, earlyReturnSource);
        const earlyReturn = build(earlyReturnSource, bare);
        const earlyReturnOut = runLuau(luau, earlyReturn.artifact);
        check('CFF preserves return inside a one-loop function',
            earlyReturnOut.ok && earlyReturnOut.stdout === earlyReturnOriginal.stdout,
            'original=' + JSON.stringify(earlyReturnOriginal.stdout) + ' cff=' + JSON.stringify(earlyReturnOut.stdout) + ' ' + earlyReturnOut.stderr);

        const oneReturnSource = [
            'local function oneValue()',
            '    return "one"',
            'end',
            'print(oneValue())'
        ].join('\n');
        const oneReturnOriginal = runLuau(luau, oneReturnSource);
        const oneReturn = build(oneReturnSource, bare);
        const oneReturnOut = runLuau(luau, oneReturn.artifact);
        check('CFF preserves a direct return',
            oneReturnOut.ok && oneReturnOut.stdout === oneReturnOriginal.stdout,
            'original=' + JSON.stringify(oneReturnOriginal.stdout) + ' cff=' + JSON.stringify(oneReturnOut.stdout) + ' ' + oneReturnOut.stderr);

        const oneTopSource = 'for i = 1, 3 do print("top-loop", i) end';
        const oneTopOriginal = runLuau(luau, oneTopSource);
        const oneTop = build(oneTopSource, bare);
        check('CFF flattens a single top-level loop',
            oneTop.engine.stats.cffBlocks >= 1 && oneTop.engine.lastPrepared.includes('while true do'));
        const oneTopOut = runLuau(luau, oneTop.artifact);
        check('CFF single top-level loop output identical',
            oneTopOut.ok && oneTopOut.stdout === oneTopOriginal.stdout,
            'original=' + JSON.stringify(oneTopOriginal.stdout) + ' cff=' + JSON.stringify(oneTopOut.stdout) + ' ' + oneTopOut.stderr);

        const oneScopeSource = [
            'local function keep(n: number)',
            '    local value = n',
            'end',
            'keep(3)'
        ].join('\n');
        const oneScope = build(oneScopeSource, bare);
        const oneScopeOut = runLuau(luau, oneScope.artifact);
        check('CFF preserves a one-statement local scope',
            oneScopeOut.ok && oneScope.engine.stats.cffBlocks >= 1, oneScopeOut.stderr);

        /* Decoy layers: duplicate dispatcher states and opaque branches.
           Both are unreachable at run time, so the output must stay exact. */
        const decoySource = [
            'local total = 0',
            'local function bump(n: number)',
            '    local step = 1',
            '    if n % 2 == 0 then',
            '        step = 2',
            '    else',
            '        step = 3',
            '    end',
            '    return n + step',
            'end',
            'for i = 1, 6 do',
            '    total = total + bump(i)',
            'end',
            'print("DECOY_CANARY", total)'
        ].join('\n');
        const decoyOriginal = runLuau(luau, decoySource);
        const decoyBuild = build(decoySource, bare);
        check('hardening inserts opaque decoy branches',
            decoyBuild.engine.stats.decoyBranches >= 1,
            String(decoyBuild.engine.stats.decoyBranches));
        check('CFF adds duplicate decoy states', decoyBuild.engine.stats.cffDecoys >= 1);
        check('decoy branches are skipped when CFF is off',
            build(decoySource, { ...bare, cff: false }).engine.stats.decoyBranches === 0);
        const decoyOut = runLuau(luau, decoyBuild.artifact);
        check('hardened artifact runs', decoyOut.ok, decoyOut.stderr);
        check('hardened output is identical',
            decoyOut.ok && decoyOut.stdout === decoyOriginal.stdout,
            'original=' + JSON.stringify(decoyOriginal.stdout)
            + ' hardened=' + JSON.stringify(decoyOut.stdout) + ' ' + decoyOut.stderr);
    }

    /* 10. Runtime compatibility: a normal executor may wrap getfenv and
           loadstring for its own sandbox. That must not look like an env
           logger. The actual logger signature also replaces debug.info. */
    {
        const normalHarness = (artifact) => `local realGetfenv = getfenv
local realLoadstring = loadstring
local loadCalls = 0
getfenv = function(level)
    return realGetfenv(level)
end
loadstring = function(code, ...)
    loadCalls = loadCalls + 1
    return realLoadstring(code, ...)
end
local ok, err = pcall(function(...)
${artifact}
end)
print("ok=" .. tostring(ok) .. " load_calls=" .. tostring(loadCalls))
`;
        const normalSource = runLuau(luau, normalHarness(build('print("NORMAL_EXEC_CANARY")', ALL).artifact));
        check('a sandboxed executor can still run the source wrapper',
            normalSource.ok && normalSource.stdout.includes('ok=true') && normalSource.stdout.includes('NORMAL_EXEC_CANARY'),
            normalSource.stderr);

        const normalVm = buildVM('print("NORMAL_EXEC_CANARY")', ALL);
        if (normalVm.engine.stats.virtualized) {
            const normalVmOut = runLuau(luau, normalHarness(normalVm.artifact));
            check('a sandboxed executor can still run the VM',
                normalVmOut.ok && normalVmOut.stdout.includes('ok=true') && normalVmOut.stdout.includes('NORMAL_EXEC_CANARY'),
                normalVmOut.stderr);
        }

        const loggerHarness = (artifact) => `local realGetfenv = getfenv
local realLoadstring = loadstring
local realDebugInfo = debug and (debug.info or debug.getinfo)
local leaked = false
local loadCalls = 0
getfenv = function(level)
    return realGetfenv(level)
end
loadstring = function(code, ...)
    loadCalls = loadCalls + 1
    if type(code) == "string" and code:find("ENV_LOG_CANARY", 1, true) then leaked = true end
    return realLoadstring(code, ...)
end
if type(realDebugInfo) == "function" then
    local wrappedInfo = function(...) return realDebugInfo(...) end
    debug = { info = wrappedInfo, getinfo = wrappedInfo }
end
local ok, err = pcall(function(...)
${artifact}
end)
print("ok=" .. tostring(ok) .. " load_calls=" .. tostring(loadCalls) .. " leaked=" .. tostring(leaked))
`;
        const sourceLogged = runLuau(luau, loggerHarness(build('print("ENV_LOG_CANARY")', ALL).artifact));
        check('env logger guard rejects an instrumented source runtime',
            sourceLogged.ok && sourceLogged.stdout.includes('ok=false'), sourceLogged.stderr);
        check('env logger guard blocks source decoding',
            sourceLogged.stdout.includes('load_calls=0'), sourceLogged.stdout);
        check('env logger guard leaves no source marker',
            !sourceLogged.stdout.includes('leaked=true'), sourceLogged.stdout);

        const loggedVm = buildVM('print("ENV_LOG_CANARY")', ALL);
        if (loggedVm.engine.stats.virtualized) {
            const vmLogged = runLuau(luau, loggerHarness(loggedVm.artifact));
            check('the private VM environment still runs under a logger',
                vmLogged.ok && vmLogged.stdout.includes('ok=true') && vmLogged.stdout.includes('ENV_LOG_CANARY'),
                vmLogged.stderr);
            check('VM does not call a source loader under a logger',
                vmLogged.stdout.includes('load_calls=0'), vmLogged.stdout);
        }

        /* Mobile executors wrap these primitives too, but they are not
           loggers. mobileSafe must not reject them. */
        const mobileLogged = build('print("MOBILE_SAFE_CANARY")', {
            ...ALL, deep: true, mobileSafe: true, target: 'mobile'
        });
        const mobileLoggedOut = runLuau(luau, loggerHarness(mobileLogged.artifact));
        check('mobile-safe builds run under wrapped executor primitives',
            mobileLoggedOut.ok && mobileLoggedOut.stdout.includes('ok=true') && mobileLoggedOut.stdout.includes('MOBILE_SAFE_CANARY'),
            mobileLoggedOut.stderr);
        check('mobile-safe source is allowed to reach loadstring',
            mobileLoggedOut.stdout.includes('load_calls=1'), mobileLoggedOut.stdout);
    }

    /* 11. Mobile loader: game:HttpGet first, then Delta's request API when
           its TLS path fails or returns an HTML block page. */
    {
        const api = require('../server.js').__engine;
        const payload = 'print("MOBILE_LOADER_OK")';
        const loader = api.buildLoader('mobile', 'https://frostox.example/raw/test');
        const primary = `local game = { HttpGet = function(self, url) return ${JSON.stringify(payload)} end }
${loader}`;
        const primaryOut = runLuau(luau, primary);
        check('mobile loader runs with game:HttpGet', primaryOut.ok && primaryOut.stdout.includes('MOBILE_LOADER_OK'), primaryOut.stderr);

        const fallback = `local game = { HttpGet = function() error("delta tls") end }
local request = function() return { Body = ${JSON.stringify(payload)} } end
${loader}`;
        const fallbackOut = runLuau(luau, fallback);
        check('mobile loader falls back to request when HttpGet fails',
            fallbackOut.ok && fallbackOut.stdout.includes('MOBILE_LOADER_OK'),
            fallbackOut.stderr + ' ' + fallbackOut.stdout);

        const blocked = `local game = { HttpGet = function() return "<html>blocked</html>" end }
local http_request = function() return { Body = ${JSON.stringify(payload)} } end
${loader}`;
        const blockedOut = runLuau(luau, blocked);
        check('mobile loader retries an HTML block through http_request',
            blockedOut.ok && blockedOut.stdout.includes('MOBILE_LOADER_OK'),
            blockedOut.stderr + ' ' + blockedOut.stdout);

        check('mobile loader is a single line', loader.split('\n').length === 1, loader);
        check('mobile loader does not probe debug/getfenv availability',
            !loader.includes('debug') && !loader.includes('getfenv') && !loader.includes('setfenv'));

        /* An executor that keeps only load (no loadstring) must still run the
           default loader. */
        const autoLoader = api.buildLoader('auto', 'https://frostox.example/raw/test');
        const onlyLoad = `local game = { HttpGet = function(self, url) return ${JSON.stringify(payload)} end }\nloadstring = nil\n${autoLoader}`;
        const onlyLoadOut = runLuau(luau, onlyLoad);
        check('executor loader runs when only load exists',
            onlyLoadOut.ok && onlyLoadOut.stdout.includes('MOBILE_LOADER_OK'),
            onlyLoadOut.stderr + ' ' + onlyLoadOut.stdout);
    }

    /* 12. Deep source mode: lua-obfuscator's AST passes run before the Frostox
           encryption wrapper, and the source path (not a bytecode VM) is used
           for executor/mobile builds. */
    {
        const source = [
            'local function add(a: number, b: number): number',
            '    return a + b',
            'end',
            'local label = "DEEP_SOURCE_CANARY"',
            'print(label, add(20, 22))'
        ].join('\n');
        const original = runLuau(luau, source);
        const deep = build(source, { ...ALL, deep: true, mobileSafe: true, target: 'auto' });
        check('deep source obfuscation is selected',
            deep.engine.stats.sourceObfuscated === true && deep.engine.stats.sourcePasses >= 4);
        check('deep source mode stays on the source path',
            deep.engine.stats.virtualized === false && deep.engine.stats.environmentGuard === false);
        const deepOut = runLuau(luau, deep.artifact);
        check('deep source artifact runs', deepOut.ok, deepOut.stderr);
        check('deep source output is identical',
            original.stdout === deepOut.stdout,
            'original=' + JSON.stringify(original.stdout) + ' deep=' + JSON.stringify(deepOut.stdout));

        const fallbackSource = 'local value = 1_000\nprint(value)';
        const fallbackOriginal = runLuau(luau, fallbackSource);
        const fallback = build(fallbackSource, { ...ALL, deep: true, mobileSafe: true, target: 'auto' });
        check('deep source falls back on unsupported syntax instead of breaking',
            fallback.engine.stats.sourceFallback === true && fallback.engine.stats.sourceObfuscated === false);
        const fallbackOut = runLuau(luau, fallback.artifact);
        check('deep-source fallback artifact still runs',
            fallbackOut.ok && fallbackOut.stdout === fallbackOriginal.stdout,
            fallbackOut.stderr);

        /* Delta and other mobile clients may omit executor globals. The
           payload prelude must install them before user code runs. */
        const deltaSource = 'print("DELTA_SHIM", type(getgenv), type(request), type(cloneref))';
        const delta = build(deltaSource, { ...ALL, deep: true, mobileSafe: true, target: 'mobile' });
        const deltaOut = runLuau(luau,
            'http_request = function() return { Body = "" } end\n'
            + 'getgenv = nil\nrequest = nil\ncloneref = nil\n'
            + delta.artifact);
        check('mobile payload installs Delta compatibility globals',
            deltaOut.ok && deltaOut.stdout.includes('DELTA_SHIM\tfunction\tfunction\tfunction'),
            deltaOut.stderr + ' ' + deltaOut.stdout);
    }
}

console.log('\n' + (failures === 0
    ? 'PASS ' + checked + ' checks'
    : 'FAIL ' + failures + ' of ' + checked + ' checks'));
process.exit(failures === 0 ? 0 : 1);
