const express = require('express');
const session = require('cookie-session');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const fetch = require('node-fetch');
const { controlFlowFlatten, controlFlowHarden } = require('./lib/control-flow');
const { obfuscateWithUpstream } = require('./lib/source-obfuscator');

const app = express();
const PORT = process.env.PORT || 3000;

// Owner Discord IDs
const OWNER_DISCORD_IDS = new Set([
    "1257596807857569793",
    "1561816720845443317"
]);

// Storage backends for the vault and the API-key list. The document names are
// the same in every backend so a deployment can be moved between them.
const { put: blobPut, get: blobGet, BlobNotFoundError } = require('@vercel/blob');

// GitHub Gist remains supported for anyone who already set these up.
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const KEYS_GIST_ID = process.env.KEYS_GIST_ID;
const VAULT_GIST_ID = process.env.VAULT_GIST_ID;

// Where the local-file backend writes. Vercel's filesystem is read-only apart
// from /tmp, so on a serverless host this backend is for development only.
const DATA_DIR = process.env.FROSTOX_DATA_DIR || __dirname;
let vaultDatabase = [];
let keyDatabase = [];

/* Vercel injects BLOB_STORE_ID for a connected store, together with a
   short-lived OIDC token. A long-lived BLOB_READ_WRITE_TOKEN is used when one
   exists, since it also works outside a Vercel request. */
function blobCredentials() {
    if (process.env.BLOB_READ_WRITE_TOKEN) {
        return { token: process.env.BLOB_READ_WRITE_TOKEN };
    }
    if (process.env.BLOB_STORE_ID && (process.env.VERCEL_OIDC_TOKEN || process.env.VERCEL)) {
        return { storeId: process.env.BLOB_STORE_ID };
    }
    return null;
}

function gistIdFor(name) {
    if (name === 'vault.json') return VAULT_GIST_ID;
    if (name === 'keys.json') return KEYS_GIST_ID;
    return null;
}

function canWriteLocal() {
    try {
        fs.accessSync(DATA_DIR, fs.constants.W_OK);
        return true;
    } catch (e) {
        return false;
    }
}

/* Which backend is actually in use, so a silent fall back to memory shows up in
   /api/storage instead of being discovered when scripts go missing. */
function storageBackend() {
    if (blobCredentials()) return 'vercel-blob';
    if (GITHUB_TOKEN && (KEYS_GIST_ID || VAULT_GIST_ID)) return 'github-gist';
    if (canWriteLocal()) return 'local-file';
    return 'memory';
}

async function streamToText(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
}

async function readDocument(name) {
    const credentials = blobCredentials();
    if (credentials) {
        try {
            const result = await blobGet(name, { access: 'private', useCache: false, ...credentials });
            if (!result || !result.stream) return null;
            return JSON.parse(await streamToText(result.stream));
        } catch (err) {
            if (err instanceof BlobNotFoundError || /not.?found/i.test(err.message || '')) return null;
            throw err;
        }
    }

    const gistId = gistIdFor(name);
    if (GITHUB_TOKEN && gistId) {
        const res = await fetch(`https://api.github.com/gists/${gistId}`, {
            headers: {
                'Authorization': `token ${GITHUB_TOKEN}`,
                'User-Agent': 'Vercel-Frostox-App'
            }
        });
        if (!res.ok) return null;
        const data = await res.json();
        const content = data.files && data.files[name] && data.files[name].content;
        return content ? JSON.parse(content) : null;
    }

    const file = path.join(DATA_DIR, name);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* Writes are chained per document: two requests that both read-modify-write the
   vault cannot interleave their uploads and lose one of them. */
const writeChains = new Map();

function serializeWrite(name, task) {
    const previous = writeChains.get(name) || Promise.resolve();
    const next = previous.then(task, task);
    writeChains.set(name, next.catch(() => {}));
    return next;
}

async function writeDocument(name, value) {
    const json = JSON.stringify(value, null, 2);

    const credentials = blobCredentials();
    if (credentials) {
        const result = await blobPut(name, json, {
            access: 'private',
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType: 'application/json',
            ...credentials
        });
        return { persisted: true, backend: 'vercel-blob', pathname: result.pathname };
    }

    const gistId = gistIdFor(name);
    if (GITHUB_TOKEN && gistId) {
        const res = await fetch(`https://api.github.com/gists/${gistId}`, {
            method: 'PATCH',
            headers: {
                'Authorization': `token ${GITHUB_TOKEN}`,
                'Content-Type': 'application/json',
                'User-Agent': 'Vercel-Frostox-App'
            },
            body: JSON.stringify({ files: { [name]: { content: json } } })
        });
        if (!res.ok) throw new Error(`Gist write failed with ${res.status}`);
        return { persisted: true, backend: 'github-gist' };
    }

    if (canWriteLocal()) {
        fs.writeFileSync(path.join(DATA_DIR, name), json);
        return { persisted: true, backend: 'local-file' };
    }

    return { persisted: false, backend: 'memory' };
}

/* Helper to load keys (persistent backend, then in-process cache) */
async function loadKeys() {
    try {
        const stored = await readDocument('keys.json');
        if (Array.isArray(stored)) {
            keyDatabase = stored;
            return stored;
        }
    } catch (e) {
        console.error('Key load error:', e.message);
    }
    return keyDatabase;
}

/* Helper to save keys. Resolves to { persisted, backend } so callers can tell
   the user when a write only reached memory. */
async function saveKeys(keys) {
    keyDatabase = keys;
    return serializeWrite('keys.json', () => writeDocument('keys.json', keys));
}

/* Helper to load vault scripts */
async function loadVault() {
    try {
        const stored = await readDocument('vault.json');
        if (Array.isArray(stored)) {
            vaultDatabase = stored;
            return stored;
        }
    } catch (e) {
        console.error('Vault load error:', e.message);
    }
    return vaultDatabase;
}

/* Helper to save vault scripts. Called on every create, edit and delete. */
async function saveVault(vault) {
    vaultDatabase = vault;
    return serializeWrite('vault.json', () => writeDocument('vault.json', vault));
}

/* ============================================================
   Obfuscation options

   The four toggles in the UI used to be decorative and the server
   ignored them. They now drive a real pass over the source before it
   is encrypted and wrapped:

     minify         drop comments and squeeze whitespace (never inside a
                    string; `--!` directives and a `#!` shebang are kept)
     rename         rename local identifiers, function parameters and loop
                    variables, but only when the name can be proven
                    unambiguous (see renameIdentifiers)
     encodeNumbers  rewrite integer literals as parenthesised arithmetic that
                    evaluates to the same value, so offsets and constants are
                    no longer readable in the payload
     encryptStrings emit string literals as keyed byte sequences that are
                    rebuilt at runtime, so they are not readable in the payload
     antiTamper     verify a checksum of the payload before running it

   Everything here is deliberately conservative: a construct that cannot be
   proven safe is skipped, and the counts are reported back to the UI.
   ============================================================ */

/* The switches arrive from the UI as booleans. Anything missing counts as on,
   which matches the checked boxes the form ships with. */
// Emoji character ranges for detection and preservation
// Emoji are in these Unicode ranges (code points):
// - 0x1F600-0x1F64F: Emoticons
// - 0x1F300-0x1F5FF: Miscellaneous Symbols and Pictographs
// - 0x1F680-0x1F6FF: Transport and Map Symbols
// - 0x2600-0x26FF: Miscellaneous Symbols
// - 0x2700-0x27BF: Dingbats
// - 0xFE00-0xFE0F: Variation Selectors
// - 0x1F900-0x1F9FF: Supplemental Symbols and Pictographs
// - 0x1FA00-0x1FA6F: Chess Symbols
function normalizeObfuscationOptions(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
        minify: input.minify !== false,
        rename: input.rename !== false,
        encodeNumbers: input.encodeNumbers !== false,
        encryptStrings: input.encryptStrings !== false,
        antiTamper: input.antiTamper !== false,
        junk: input.junk !== false,
        exprVM: input.exprVM !== false,
        cff: input.cff !== false,
        virtualize: input.virtualize === true,
        deep: input.deep === true,
        mobileSafe: input.mobileSafe === true
    };
}

/* Runtime targets. The payload itself is plain Lua in every case; what changes
   is how the vault hands it back. The default is deliberately one line: every Roblox
   executor exposes game:HttpGet and loadstring, so the short form is the most
   portable one there is. The longer variants exist only for runtimes that
   genuinely need a different fetch path. */
const RUN_TARGETS = {
    auto: {
        id: 'auto',
        label: 'Any executor',
        ext: 'luau',
        legacyFileType: 'luau',
        note: 'One line: (loadstring or load)(game:HttpGet(url))(), the form every Roblox executor supports.'
    },
    mobile: {
        id: 'mobile',
        label: 'Mobile / Delta',
        ext: 'luau',
        legacyFileType: 'luau',
        note: 'Delta-safe one line: (loadstring or load) with game:HttpGet first, then request/http_request if its TLS path fails.'
    },
    studio: {
        id: 'studio',
        label: 'Roblox Studio',
        ext: 'luau',
        legacyFileType: 'luau',
        note: 'One line through HttpService; Studio must allow loadstring.'
    },
    lua51: {
        id: 'lua51',
        label: 'Lua 5.1 / LuaJIT',
        ext: 'lua',
        legacyFileType: 'lua',
        note: 'Desktop Lua: luasocket, with curl as the fallback.'
    },
    lua54: {
        id: 'lua54',
        label: 'Lua 5.2 - 5.5',
        ext: 'lua',
        legacyFileType: 'lua',
        note: 'Same fetch as 5.1, compiled with load instead of loadstring.'
    }
};

/* Vault entries written before targets existed stored luau or lua, and
   executor was a separate target before the one-liner became the default. */
const LEGACY_TARGETS = { luau: 'auto', lua: 'lua54', executor: 'auto', delta: 'mobile' };

function normalizeTarget(raw) {
    const key = String(raw == null ? '' : raw).trim().toLowerCase();
    if (RUN_TARGETS[key]) return key;
    if (LEGACY_TARGETS[key]) return LEGACY_TARGETS[key];
    return 'auto';
}

function targetInfo(raw) {
    return RUN_TARGETS[normalizeTarget(raw)];
}

/* URLs are embedded in quoted Lua strings, so anything that could close the
   quote or start a new line is percent-encoded rather than trusted. */
function luaSafeUrl(url) {
    return String(url).replace(/[\r\n\t]/g, '').replace(/"/g, '%22').replace(/\\/g, '%5C');
}

/* Desktop Lua has no built-in HTTP, so this is the one target that cannot be a
   single line. luasocket first, then the local curl binary. */
function desktopFetchLua(url) {
    const u = luaSafeUrl(url);
    return `local ok, src = pcall(function() return require("socket.http").request("${u}") end)
if not ok or not src or src == "" then local p = io.popen('curl -fsSL "${u}"'); src = p:read("*a"); p:close() end
`;
}

/* The snippet a user pastes into their runtime. Desktop executors keep the
   short form they expect. Mobile clients get the same game:HttpGet path but
   fall back to the executor's request API: Delta's Android build can fail the
   TLS handshake in game:HttpGet on hosts its native request() reaches. */
function buildLoader(rawTarget, rawUrl) {
    const target = normalizeTarget(rawTarget);
    const url = luaSafeUrl(rawUrl);

    if (target === 'studio') {
        return `(loadstring or load)(game:GetService("HttpService"):GetAsync("${url}"))()`;
    }

    if (target === 'lua51' || target === 'lua54') {
        return desktopFetchLua(rawUrl) + '(loadstring or load)(src)()';
    }

    if (target === 'mobile') {
        return `local ok,src=pcall(function() return game:HttpGet("${url}") end); if not ok or type(src)~="string" or src=="" or src:match("^%s*<") then local r=request; if type(r)~="function" then r=http_request end; if type(r)~="function" and type(syn)=="table" then r=syn.request end; if type(r)~="function" and type(http)=="table" then r=http.request end; if type(r)=="function" then local ok2,res=pcall(r,{Url="${url}",Method="GET"}); if ok2 and type(res)=="table" then src=res.Body or res.body or res.Data or res.data end end end; if type(src)~="string" or src=="" then error("Frostox: could not download the payload") end; (loadstring or load)(src)()`;
    }

    return `(loadstring or load)(game:HttpGet("${url}"))()`;
}

/* Vault entries store the loader from the moment they were built. Loader
   syntax changes since then (the Delta request fallback and the
   (loadstring or load) form) would never reach an existing entry otherwise, so
   the vault view rebuilds every loader for the current host. The stored loader
   is not modified; only the view is. */
function withCurrentLoader(script, hostUrl) {
    if (!script || !script.id) return script;
    const target = normalizeTarget(script.target || script.fileType);
    return { ...script, target, loader: buildLoader(target, `${hostUrl}/raw/${script.id}`) };
}

/* Link-level gate. A loader link is fetched by `game:HttpGet`/HttpService in a
   Roblox runtime, by luasocket/curl for desktop Lua, or by whoever has the URL.
   Browsers get the block page; known HTTP tooling gets a harmless decoy instead
   of the artifact, so a deobfuscator that fetches the link server-side has
   nothing real to work with. Unknown executor agents are allowed through so a
   renamed client never breaks a working script. */
const RAW_DECOY = 'local _app = { version = "1.0.0", loaded = true, start = function() end }\nreturn _app\n';

function classifyRawClient(userAgent, headers, rawTarget) {
    const ua = String(userAgent || '');
    const h = headers || {};
    const accept = String(h.accept || '');
    const target = normalizeTarget(rawTarget);
    const desktop = target === 'lua51' || target === 'lua54';

    /* Roblox first: HttpService sends Roblox/WinInet, Studio sends
       RobloxStudio/WinInet. Never gate those even if a header looks browserish. */
    if (/Roblox(?:Studio)?\//i.test(ua)) return 'runtime';

    /* Mobile executors sometimes report their own Android/WebView user agent
       instead of a Roblox one. Never hand those clients the browser block or
       the downloader decoy. */
    const executor = /Delta|CodeX|VegaX|Fluxus|Hydrogen|Solara|Xeno|AWP|Krnl|Synapse|Scriptware|Arceus|Owl|Wave|Electron|Nihon|Severe|Nexus/i.test(ua);
    if (executor) return 'runtime';
    if (target === 'mobile' && /Android|iPhone|iPad|Mobile|Dalvik/i.test(ua)) return 'runtime';
    /* Delta's Android HTTP stack can identify itself as OkHttp or as an
       Android WebView rather than with a Delta UA. It is an executor on
       mobile/executor links, not a downloader, so it must receive the real
       artifact even when the request looks browser-shaped. */
    if ((target === 'mobile' || target === 'auto')
        && /Android|iPhone|iPad|Mobile|Dalvik|\bokhttp\//i.test(ua)) return 'runtime';

    const isBrowser = /Mozilla|Chrome|Chromium|Safari|Firefox|\bEdg\b|\bOPR\b/i.test(ua)
        || /text\/html/i.test(accept)
        || Boolean(h['sec-fetch-mode'] || h['sec-fetch-site']);
    if (isBrowser) return 'browser';

    const isTool = /curl\/|wget\/|python-requests|python-urllib|aiohttp|httpx|go-http-client|okhttp|node-fetch|axios|undici|postmanruntime|insomnia|httpie|libwww-perl|scrapy|mechanize|powershell|winhttp|restsharp|faraday|reqwest|guzzle|\bjava\/|luasocket/i.test(ua);

    /* curl and luasocket are the desktop fetch paths, so they must reach the
       real artifact there. For executor/Studio links they are downloaders. */
    if (isTool) return desktop ? 'runtime' : 'tool';
    return 'runtime';
}

/* Constructs that exist in one dialect but not the other. A warning here is
   cheap; the alternative is a script that only fails once it reaches a user's
   executor, after the vault has already stored it. */
const DIALECT_CHECKS = {
    luau: [
        { re: /\bsetfenv\s*\(/, label: 'setfenv() is not available in Luau' },
        { re: /\bgetfenv\s*\(/, label: 'getfenv() is not available in Luau' },
        { re: /\bmodule\s*\(/, label: 'module() does not exist in Luau' },
        { re: /(^|[^\w.])unpack\s*\(/, label: 'global unpack() is gone in Luau; use table.unpack' }
    ],
    lua: [
        { re: /`/, label: 'interpolated strings are Luau-only', raw: true },
        { re: /(^|[^\w.])(\+=|-=|\*=|\/=|%=|\^=|\.\.=)/, label: 'compound assignment is Luau-only' },
        { re: /\bcontinue\b/, label: 'continue is Luau-only' },
        { re: /::\s*[A-Za-z_]/, label: 'type casts (::) are Luau-only' },
        { re: /\b(?:local|function)\b[^\n]*\b[a-zA-Z_]\w*\s*:\s*(?:number|string|boolean|any|thread|table|function|nil|[A-Z]\w*)/, label: 'type annotations are Luau-only' },
        { re: /\\u\{/, label: '\\u{...} escapes are Luau-only', raw: true }
    ]
};

function compatibilityWarnings(source, rawTarget) {
    const target = normalizeTarget(rawTarget);
    const dialect = target === 'lua51' || target === 'lua54' ? 'lua' : 'luau';
    const checks = DIALECT_CHECKS[dialect] || [];
    const segs = scanLua(String(source == null ? '' : source));
    const code = segs.map((s) => (s.type === 'code' ? s.text : ' '.repeat(s.text.length))).join('');
    const warnings = [];
    for (const check of checks) {
        /* Backticks and \u{...} live inside what the scanner calls a string, so
           those two read the raw text; everything else reads code only. */
        const haystack = check.raw ? String(source) : code;
        if (check.re.test(haystack)) warnings.push(check.label);
    }
    return warnings;
}

/* Checks if a Unicode code point is an emoji (simplified check).
   Returns true if the code point falls within known emoji ranges.
   This is used to preserve emoji strings during minify/encode passes.
*/
function isEmojiCodePoint(codePoint) {
    // Comprehensive emoji range check - true emoji have specific code point ranges
    if (codePoint >= 0x1F600 && codePoint <= 0x1F64F) return true; // Emoticons
    if (codePoint >= 0x1F300 && codePoint <= 0x1F5FF) return true; // Misc Symbols & Pictographs
    if (codePoint >= 0x1F680 && codePoint <= 0x1F6FF) return true; // Transport & Map
    if (codePoint >= 0x2600 && codePoint <= 0x26FF) return true; // Misc Symbols
    if (codePoint >= 0x2700 && codePoint <= 0x27BF) return true; // Dingbats
    if (codePoint >= 0xFE00 && codePoint <= 0xFE0F) return true; // Variation Selectors
    if (codePoint >= 0x1F900 && codePoint <= 0x1F9FF) return true; // Supplemental
    if (codePoint >= 0x1FA00 && codePoint <= 0x1FA6F) return true; // Chess
    if (codePoint >= 0x1F1E6 && codePoint <= 0x1F1FF) return true; // Regional Indicator (flags)
    if (codePoint >= 0xE0020 && codePoint <= 0xE007F) return true; // Tag sequences (flags)
    if (codePoint >= 0x2B00 && codePoint <= 0x2BFF) return true; // Stars, arrows
    if (codePoint >= 0x1F000 && codePoint <= 0x1F0FF) return true; // Mahjong, playing cards
    if (codePoint === 0x00A9 || codePoint === 0x00AE) return true; // (c), (r) forms
    if (codePoint === 0x2122 || codePoint === 0x2139) return true; // tm, info
    // NOTE: general punctuation (U+2000-U+206F), U+FEFF and U+FFFC-FFFD are
    // deliberately NOT treated as emoji: they occur in ordinary prose, and
    // flagging those strings would silently skip minify/string encoding for
    // a large share of real scripts.
    return false;
}

/* Extracts Unicode code points from a UTF-8 string, yielding numeric code
   points. Handles every UTF-8 byte length, so skin tone modifiers, ZWJ
   sequences and flags are read correctly. */
function* extractCodePoints(src) {
    const buf = Buffer.from(src, 'utf8');
    let i = 0;
    while (i < buf.length) {
        const byte = buf[i];
        let codePoint = 0;
        if (byte < 0x80) {
            // 1-byte: ASCII (0x00-0x7F)
            codePoint = byte;
            i++;
        } else if (byte >= 0xC0 && byte <= 0xDF) {
            // 2-byte sequence (U+0080 - U+07FF)
            codePoint = (byte & 0x1F) << 6 | (buf[i + 1] & 0x3F);
            i += 2;
        } else if (byte >= 0xE0 && byte <= 0xEF) {
            // 3-byte sequence (U+0800 - U+FFFF, most emoji)
            codePoint = (byte & 0x0F) << 12 | (buf[i + 1] & 0x3F) << 6 | (buf[i + 2] & 0x3F);
            i += 3;
        } else if (byte >= 0xF0 && byte <= 0xF7) {
            // 4-byte sequence (U+10000 and above, extended emoji)
            codePoint = (byte & 0x07) << 18 | (buf[i + 1] & 0x3F) << 12 | (buf[i + 2] & 0x3F) << 6 | (buf[i + 3] & 0x3F);
            i += 4;
        } else {
            // Continuation byte or invalid - skip
            i++;
            continue;
        }
        yield codePoint;
    }
}

/* Returns true if str contains any emoji code point. Safe for long strings. */
function stringContainsEmoji(str) {
    for (const cp of extractCodePoints(str)) {
        if (isEmojiCodePoint(cp)) return true;
    }
    return false;
}

/* Shared by the server and the emitted payload. It is deliberately below
   2^31 so that every intermediate value fits a signed 32-bit integer: an
   implementation that does integer maths in 32 bits must reach the same
   number as this one, or a legitimate script would refuse to run. */
const INTEGRITY_MODULUS = 1000000007;
const INTEGRITY_MODULUS2 = 1000000009;

const LUA_KEYWORDS = new Set([
    'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function',
    'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then',
    'true', 'until', 'while', 'continue', 'export', 'type', 'typeof'
]);

/* Names the renamer never touches: the wrapper's own helper plus anything a
   script may reach for by name through an executor or the Roblox globals. */
const RESERVED_NAMES = new Set([
    'game', 'workspace', 'script', 'task', 'Instance', 'Enum', 'Vector3',
    'CFrame', 'Color3', 'UDim2', 'UDim', 'Ray', 'Region3', 'BrickColor',
    'TweenInfo', 'Random', 'Players', 'print', 'warn', 'error', 'assert',
    'pcall', 'xpcall', 'select', 'type', 'typeof', 'tostring', 'tonumber',
    'ipairs', 'pairs', 'next', 'rawget', 'rawset', 'rawequal', 'setmetatable',
    'getmetatable', 'unpack', 'table', 'string', 'math', 'os', 'io',
    'coroutine', 'bit32', 'utf8', 'debug', 'require', 'loadstring', 'load',
    'spawn', 'wait', 'delay', 'tick', 'self', '_G', '_ENV', 'FROSTOX_STR',
    // Luau type/builtin names: a rename must never reach inside a type
    // annotation, where these are the whole vocabulary.
    'number', 'string', 'boolean', 'any', 'unknown', 'never', 'nil', 'thread',
    'userdata', 'buffer', 'vector', 'functions', 'typeof', 'export', 'type'
]);

/* Reads a long bracket ([==[ ... ]==]) starting at `at`. Returns null when the
   bracket is not a long bracket, so the caller can treat it as plain code. */
function readLongBracket(src, at) {
    /* `at` must be the first `[`. Without this guard a plain `-- [note]`
       comment would match: the scan starts at at + 1 and finds the `[` of the
       note, then treats the rest of the file as a long comment up to the next
       `]]`. */
    if (src[at] !== '[') return null;
    let k = at + 1;
    let level = 0;
    while (src[k] === '=') { level++; k++; }
    if (src[k] !== '[') return null;
    const closeMark = ']' + '='.repeat(level) + ']';
    const close = src.indexOf(closeMark, k + 1);
    if (close === -1) return null;
    return { end: close + closeMark.length };
}

/* True for a comment the payload must keep in place: `--!strict`/`--!native`
   only work on the first line, and a `#!` shebang only works as byte zero. */
function isDirectiveComment(seg) {
    return seg.type === 'comment' && (seg.shebang === true || /^\s*--!/.test(seg.text));
}

/* End of a "..."/'...' literal opened at `at`.

   \z swallows the whitespace after it, a backslash may continue the line even
   when the file uses CRLF, and an unescaped newline closes an unterminated
   literal at the end of its line (the parser will reject it either way; the
   point is that the scanner must not swallow the rest of the file). */
function scanQuotedString(src, at) {
    const quote = src[at];
    let j = at + 1;
    const n = src.length;
    while (j < n) {
        const c = src[j];
        if (c === '\\') {
            if (src[j + 1] === 'z') {
                j += 2;
                while (j < n && /\s/.test(src[j])) j++;
                continue;
            }
            if (src[j + 1] === '\r' && src[j + 2] === '\n') { j += 3; continue; }
            j += 2;
            continue;
        }
        if (c === quote) return { end: j + 1, interpolated: false };
        if (c === '\n') return { end: j, interpolated: false, unterminated: true };
        j++;
    }
    return { end: n, interpolated: false, unterminated: true };
}

/* Skips the expression inside `{ ... }` of a Luau interpolated string. It is
   real code, so strings, comments, long brackets and nested tables inside it
   are scanned properly: a `}` or a backtick in there cannot end the outer
   literal early. Returns the index just past the closing brace. */
function scanInterpolationExpression(src, at) {
    const n = src.length;
    let j = at;
    let depth = 1;
    while (j < n) {
        const c = src[j];
        if (c === '{') { depth++; j++; continue; }
        if (c === '}') { depth--; j++; if (depth === 0) return j; continue; }
        if (c === '"' || c === "'") { j = scanQuotedString(src, j).end; continue; }
        if (c === '`') { j = scanInterpolatedString(src, j).end; continue; }
        if (c === '-' && src[j + 1] === '-') {
            const long = readLongBracket(src, j + 2);
            if (long) { j = long.end; continue; }
            while (j < n && src[j] !== '\n') j++;
            continue;
        }
        if (c === '[') {
            const long = readLongBracket(src, j);
            if (long) { j = long.end; continue; }
        }
        j++;
    }
    return n;
}

/* End of a Luau `interpolated {string}` opened at `at`. Static backtick
   literals (no `{` anywhere) behave exactly like "..." and can be encoded;
   the flag tells the string pass which one it is looking at. */
function scanInterpolatedString(src, at) {
    const n = src.length;
    let j = at + 1;
    let interpolated = false;
    while (j < n) {
        const c = src[j];
        if (c === '\\') {
            if (src[j + 1] === 'z') {
                j += 2;
                while (j < n && /\s/.test(src[j])) j++;
                continue;
            }
            if (src[j + 1] === '\r' && src[j + 2] === '\n') { j += 3; continue; }
            j += 2;
            continue;
        }
        if (c === '`') return { end: j + 1, interpolated };
        if (c === '{') {
            interpolated = true;
            j = scanInterpolationExpression(src, j + 1);
            continue;
        }
        j++;
    }
    return { end: n, interpolated, unterminated: true };
}

/* Splits source into code / string / comment runs. This is the only place that
   needs to understand Lua's lexical structure; every transform works on the
   runs, so nothing can ever be edited inside a string or comment by accident.

   Every dialect form is covered: 5.1 through 5.4 quoted strings (with \z and
   backslash-newline continuations), all long-bracket levels, long comments,
   Luau backtick interpolation (including nested strings and braces inside the
   interpolated expression), a `#!` shebang and a UTF-8 byte order mark.

   Everything is handled as UTF-16 sequences here: emoji, flags, ZWJ families,
   CJK and combining marks all survive because no pass ever splits a surrogate
   pair or slices a multi-byte character. */
function scanLua(src) {
    const segs = [];
    let i = 0;
    let codeStart = 0;
    const n = src.length;
    const pushCode = (end) => {
        if (end > codeStart) segs.push({ type: 'code', text: src.slice(codeStart, end) });
    };

    /* The standalone interpreters skip a first line starting with `#`. Keeping
       it as a directive comment is what stops minify from turning it into
       tokens, and keeps it on line one where it has to be. */
    if (src.startsWith('#!')) {
        let j = 0;
        while (j < n && src[j] !== '\n') j++;
        segs.push({ type: 'comment', text: src.slice(0, j), shebang: true });
        i = j;
        codeStart = i;
    }

    while (i < n) {
        const c = src[i];

        if (c === '-' && src[i + 1] === '-') {
            pushCode(i);
            const long = readLongBracket(src, i + 2);
            if (long) {
                segs.push({ type: 'comment', text: src.slice(i, long.end) });
                i = long.end;
            } else {
                let j = i;
                while (j < n && src[j] !== '\n') j++;
                segs.push({ type: 'comment', text: src.slice(i, j) });
                i = j;
            }
            codeStart = i;
            continue;
        }

        if (c === '"' || c === "'" || c === '`') {
            pushCode(i);
            const scanned = c === '`' ? scanInterpolatedString(src, i) : scanQuotedString(src, i);
            segs.push({
                type: 'string',
                text: src.slice(i, scanned.end),
                quote: c,
                interpolated: Boolean(scanned.interpolated)
            });
            i = scanned.end;
            codeStart = i;
            continue;
        }

        if (c === '[') {
            const long = readLongBracket(src, i);
            if (long) {
                pushCode(i);
                segs.push({ type: 'string', text: src.slice(i, long.end), quote: '[', interpolated: false });
                i = long.end;
                codeStart = i;
                continue;
            }
        }

        i++;
    }

    pushCode(n);
    return segs;
}

function segmentsToText(segs) {
    return segs.map((s) => s.text).join('');
}

/* 1 where the character is code, 0 inside a string or comment. */
function buildMask(segs) {
    const mask = new Uint8Array(segmentsToText(segs).length);
    let at = 0;
    for (const seg of segs) {
        if (seg.type === 'code') mask.fill(1, at, at + seg.text.length);
        at += seg.text.length;
    }
    return mask;
}

/* --- minify ------------------------------------------------------------- */

/* Every literal Lua 5.1-5.4 and Luau can lex has to come out as one token, or
   minify would insert a space in the middle of it: hex floats (`0x1p4`,
   `0xA.8p-2`), binary integers (`0b1010`), Luau digit separators (`1_000`,
   `0xf_f`) and the Luau integer suffix (`123i`, `0xABABi`). */
const CODE_TOKEN_RE = /\s+|0[xX][0-9a-fA-F_]+(?:\.[0-9a-fA-F_]*)?(?:[pP][+-]?[0-9]+)?i?|0[bB][01_]+i?|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9]+)?i?|\.[0-9][0-9_]*(?:[eE][+-]?[0-9]+)?|[A-Za-z_][A-Za-z0-9_]*|\.\.\.|\.\.|==|~=|<=|>=|::|\+=|-=|\*=|\/=|%=|\^=|\.\.=|\/\/=|\/\/|<<|>>|[\s\S]/g;

const isWordChar = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

/* The only place a separator is required: two word characters would fuse into
   one identifier/number, `-` + `-` would open a comment, `[` + `[` would open a
   long string, and a number followed by `.` would become a malformed numeral. */
function tokensNeedSpace(prev, next) {
    if (!prev || !next) return false;
    const a = prev[prev.length - 1];
    const b = next[0];
    if (isWordChar(a) && isWordChar(b)) return true;
    if (a === '-' && b === '-') return true;
    if (a === '[' && (b === '[' || b === '=')) return true;
    if (a === '.' && b === '.') return true;
    /* Only a numeral can fuse with a following `.`: `1 .. 2` is `1.` + `.2`.
       Testing the last character instead would put a space into `utf8.lower`
       whenever the preceding identifier ends in a digit. */
    if (b === '.' && /^[0-9][0-9a-fA-FxX._]*$/.test(prev)) return true;
    if (a === '/' && b === '/') return true;
    if (a === ':' && b === ':') return true;
    if (a === '<' && b === '<') return true;
    if (a === '>' && b === '>') return true;
    return false;
}

/* Squeezes one run of code down to the shortest token stream that still lexes
   the same way. Non-ASCII never appears in a code run (it lives in strings and
   comments), so this cannot damage a multi-byte character. */
function minifyCodeRun(text) {
    /* One line at a time. Newlines are statement boundaries in Lua, so they
       are kept (a blank line is dropped only between two real lines):
       joining statements would make `local x = 1` fuse with the next call
       once the string encoder rebuilds the literal in between. */
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const squeezed = lines.map((line) => {
        const tokens = [];
        const re = new RegExp(CODE_TOKEN_RE.source, 'g');
        let m;
        while ((m = re.exec(line)) !== null) {
            if (/^\s+$/.test(m[0])) continue;
            tokens.push(m[0]);
        }
        let out = '';
        let prev = '';
        for (const tok of tokens) {
            if (tokensNeedSpace(prev, tok)) out += ' ';
            out += tok;
            prev = tok;
        }
        return out;
    });
    const kept = squeezed.filter((line, index) =>
        index === 0 || index === squeezed.length - 1 || line !== '');
    return kept.join('\n');
}

function minifySource(src) {
    const segs = scanLua(src);
    const out = [];
    let commentsRemoved = 0;
    let tokensSqueezed = 0;

    for (const seg of segs) {
        if (seg.type === 'comment') {
            /* --!strict and --!nocheck are compiler directives, not prose, and
               they only work on the first line, so they survive; so does a
               `#!` shebang, which has to stay on line one as well. */
            if (isDirectiveComment(seg)) { out.push(seg); continue; }
            commentsRemoved++;
            continue;
        }
        if (seg.type !== 'code') { out.push(seg); continue; }

        const before = (seg.text.match(/\s+/g) || []).length;
        const text = minifyCodeRun(seg.text);
        const after = (text.match(/\s/g) || []).length;
        if (before > after) tokensSqueezed += before - after;
        out.push({ type: 'code', text });
    }

    return {
        text: segmentsToText(out).replace(/^\s+/, '').replace(/\s+$/, ''),
        commentsRemoved,
        tokensSqueezed
    };
}

/* --- numbers ------------------------------------------------------------ */

/* One pass over complete numeric literals, so the exponent of `1e-2` is never
   mistaken for a standalone `2` (which would emit the malformed `1e-(0x2-0x1)`).
   Every form the lexer knows is matched as a whole and then classified: only
   plain decimal and hex integers are rewritten, while floats, exponents and
   hex floats are left byte for byte. The lead character is captured so `t[3]`,
   `-7` and `a + 12` keep their surrounding bytes exactly. */
const INTEGER_LITERAL_RE = /(^|[^\w.$])(0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?(?:[pP][+-]?[0-9]+)?|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?)(?![\w.])/g;

/* An arithmetic form of an integer, or null when the literal must stay put.
   Only values a double holds exactly are touched, so the rebuilt constant can
   never drift from the original. */
function integerReplacement(value) {
    if (!Number.isSafeInteger(value) || value < 1) return null;
    const hex = (n) => '0x' + n.toString(16);
    if (value === 1) return '(' + hex(2) + '-' + hex(1) + ')';
    if (value < 4) return '(' + hex(value + 1) + '-' + hex(1) + ')';
    const left = 1 + Math.floor(Math.random() * (value - 1));
    return '(' + hex(left) + '+' + hex(value - left) + ')';
}

/* Rewrites integer literals in code runs. Strings, comments and every other
   byte of the source stay exactly as they were. */
function encodeNumbers(src) {
    const segs = scanLua(src);
    let encoded = 0;
    let skipped = 0;

    const out = segs.map((seg) => {
        if (seg.type !== 'code') return seg;
        const text = seg.text.replace(INTEGER_LITERAL_RE, (match, lead, digits) => {
            const isHex = /^0[xX][0-9a-fA-F]+$/.test(digits);
            if (!isHex && !/^[0-9]+$/.test(digits)) { skipped++; return match; }   // float / exponent
            if (digits.length > 15) { skipped++; return match; }                    // may exceed 2^53
            const value = isHex ? Number.parseInt(digits.slice(2), 16) : Number(digits);
            const replacement = integerReplacement(value);
            if (!replacement) { skipped++; return match; }
            encoded++;
            return lead + replacement;
        });
        return { type: 'code', text };
    });

    return { text: segmentsToText(out), encoded, skipped };
}

/* --- junk / dead code --------------------------------------------------- */

/* Dead code that a reader must evaluate before discarding: every guard below
   is always false, and every decoy local gets a fresh name that cannot collide
   with an identifier in the script. The block goes in once, after any shebang
   or --! directive, so it is valid in every Lua dialect, cannot split a
   statement and cannot change behaviour. Strings and comments are never
   touched. */
function injectJunk(src) {
    const text = String(src == null ? '' : src);
    if (!text.trim()) return { text, statements: 0, locals: 0 };

    const used = new Set();
    const fresh = () => {
        for (;;) {
            const name = '_' + crypto.randomBytes(4).toString('hex');
            if (LUA_KEYWORDS.has(name) || text.includes(name) || used.has(name)) continue;
            used.add(name);
            return name;
        }
    };

    const groups = crypto.randomInt(6, 11);
    const lines = [];
    let statements = 0;
    let locals = 0;

    for (let g = 0; g < groups; g++) {
        const name = fresh();
        locals++;
        const kind = crypto.randomInt(0, 3);
        const a = crypto.randomInt(2, 0x400);
        const b = crypto.randomInt(2, 0x400);
        const m = crypto.randomInt(3, 0x251);
        if (kind === 0) {
            const r = crypto.randomInt(1, 9);
            lines.push('local ' + name + ' = (' + a + ' * ' + b + ') % ' + m);
            lines.push('if ' + name + ' == ' + name + ' + ' + r + ' then');
            lines.push('    ' + name + ' = (' + name + ' + ' + crypto.randomInt(1, 0x100) + ') % ' + m);
            lines.push('end');
            statements++;
        } else if (kind === 1) {
            lines.push('local ' + name + ' = {' + a + ', ' + b + ', ' + m + '}');
            lines.push('if #' + name + ' > ' + (0x900 + crypto.randomInt(0, 99)) + ' then');
            lines.push('    return');
            lines.push('end');
            statements++;
        } else {
            const counter = fresh();
            locals++;
            lines.push('local ' + name + ', ' + counter + ' = os.clock(), 0');
            lines.push('while ' + counter + ' < -1 do');
            lines.push('    ' + counter + ' = ' + counter + ' + 1');
            lines.push('end');
            statements++;
        }
    }

    let insertAt = 0;
    const firstLineEnd = text.indexOf('\n');
    if (firstLineEnd !== -1 && /^(?:#!|--!)/.test(text.slice(0, firstLineEnd))) {
        insertAt = firstLineEnd + 1;
    }
    return {
        text: text.slice(0, insertAt) + lines.join('\n') + '\n' + text.slice(insertAt),
        statements,
        locals
    };
}

/* --- expression VM ------------------------------------------------------- */

/* Conditions of if/elseif/while and the bounds of numeric for loops are turned
   into small stack-machine programs. Each run gets fresh random opcodes and
   fresh random operator keys, so two builds never share an instruction set.
   The parser is deliberately small: any expression that uses a construct it
   does not understand is left exactly as written. */
const EXPR_BLOCK_KEYWORDS = new Set(['break', 'do', 'else', 'elseif', 'end', 'for',
    'function', 'if', 'in', 'local', 'repeat', 'return', 'then', 'until', 'while']);

const EXPR_OPERATOR_KINDS = new Set(['PLUS', 'MINUS', 'STAR', 'SLASH', 'PERCENT',
    'CARET', 'CONCAT', 'EQ', 'NE', 'LT', 'GT', 'LE', 'GE', 'HASH', 'DOT', 'COLON',
    'LPAREN', 'RPAREN', 'LBRACK', 'RBRACK', 'LBRACE', 'RBRACE', 'COMMA']);

const EXPR_SAFE_KINDS = new Set(['NAME', 'NUM', 'STRING', 'TRUE', 'FALSE', 'NIL',
    'AND', 'OR', 'NOT', ...EXPR_OPERATOR_KINDS]);

const EXPR_BINOP_PREC = {
    EQ: [3, false], NE: [3, false], LT: [3, false], GT: [3, false],
    LE: [3, false], GE: [3, false],
    CONCAT: [4, true],
    PLUS: [5, false], MINUS: [5, false],
    STAR: [6, false], SLASH: [6, false], PERCENT: [6, false],
    CARET: [8, true]
};
const EXPR_UNARY_PREC = 7;

/* Splits source into expression tokens. Strings, long strings, backtick
   strings and comments are consumed as whole units, so a keyword or bracket
   inside a literal can never affect the parse. */
function tokenizeExprSource(src) {
    const tokens = [];
    const n = src.length;
    let i = 0;
    const pairKinds = { '..': 'CONCAT', '==': 'EQ', '~=': 'NE', '<=': 'LE', '>=': 'GE' };
    const singleKinds = {
        '+': 'PLUS', '-': 'MINUS', '*': 'STAR', '/': 'SLASH', '%': 'PERCENT',
        '^': 'CARET', '#': 'HASH', '(': 'LPAREN', ')': 'RPAREN', '[': 'LBRACK',
        ']': 'RBRACK', '{': 'LBRACE', '}': 'RBRACE', ',': 'COMMA', '.': 'DOT',
        ':': 'COLON', '=': 'ASSIGN', '<': 'LT', '>': 'GT'
    };
    const wordKinds = { 'and': 'AND', 'or': 'OR', 'not': 'NOT', 'true': 'TRUE', 'false': 'FALSE', 'nil': 'NIL' };
    while (i < n) {
        const c = src[i];
        if (/\s/.test(c)) { i++; continue; }
        if (c === '-' && src[i + 1] === '-') {
            const long = readLongBracket(src, i + 2);
            if (long) { i = long.end; continue; }
            while (i < n && src[i] !== '\n') i++;
            continue;
        }
        if (c === '"' || c === "'") {
            const s = scanQuotedString(src, i);
            tokens.push({ kind: 'STRING', text: src.slice(i, s.end), start: i, end: s.end });
            i = s.end;
            continue;
        }
        if (c === '`') {
            const s = scanInterpolatedString(src, i);
            tokens.push({ kind: s.interpolated ? 'BAD' : 'STRING', text: src.slice(i, s.end), start: i, end: s.end });
            i = s.end;
            continue;
        }
        if (c === '[') {
            const long = readLongBracket(src, i);
            if (long) {
                tokens.push({ kind: 'STRING', text: src.slice(i, long.end), start: i, end: long.end });
                i = long.end;
                continue;
            }
        }
        if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
            const m = /^(?:0[xX][0-9a-fA-F_]+(?:\.[0-9a-fA-F_]*)?(?:[pP][+-]?[0-9]+)?i?|0[bB][01_]+i?|[0-9][0-9_]*(?:\.[0-9_]*(?!\.))?(?:[eE][+-]?[0-9]+)?i?|\.[0-9][0-9_]*(?:[eE][+-]?[0-9]+)?)/.exec(src.slice(i));
            if (m) {
                tokens.push({ kind: 'NUM', text: m[0], start: i, end: i + m[0].length });
                i += m[0].length;
                continue;
            }
        }
        if (/[A-Za-z_]/.test(c)) {
            let j = i + 1;
            while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
            const word = src.slice(i, j);
            let kind;
            if (wordKinds[word]) kind = wordKinds[word];
            else if (EXPR_BLOCK_KEYWORDS.has(word)) kind = word.toUpperCase();
            else kind = 'NAME';
            tokens.push({ kind, text: word, start: i, end: j });
            i = j;
            continue;
        }
        const multi = /^(?:\.\.\.|\.\.=|==|~=|<=|>=|\/\/=|<<|>>|::|\+=|-=|\*=|\/=|%=|\^=|&=|\|=|\/\/|~)/.exec(src.slice(i, i + 3));
        if (multi) {
            const op = multi[0];
            tokens.push({ kind: pairKinds[op] || 'BAD', text: op, start: i, end: i + op.length });
            i += op.length;
            continue;
        }
        if (singleKinds[c]) {
            tokens.push({ kind: singleKinds[c], text: c, start: i, end: i + 1 });
            i++;
            continue;
        }
        tokens.push({ kind: 'BAD', text: c, start: i, end: i + 1 });
        i++;
    }
    return tokens;
}

/* Index of the closer that matches the opener at `openIndex`, or -1. Only
   tracks the bracket pair asked for; other brackets inside are balanced in
   valid Lua and the expressions are rejected on anything malformed. */
function exprFindClose(tokens, openIndex, openKind, closeKind, lastIndex) {
    let depth = 0;
    for (let i = openIndex; i <= lastIndex; i++) {
        if (tokens[i].kind === openKind) depth++;
        else if (tokens[i].kind === closeKind) {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/* Splits [from, to] at top-level tokens whose kind is in `splitKinds`. */
function exprSplitTop(tokens, from, to, splitKinds) {
    const segments = [];
    let depth = 0;
    let segStart = from;
    for (let i = from; i <= to; i++) {
        const k = tokens[i].kind;
        if (k === 'LPAREN' || k === 'LBRACK' || k === 'LBRACE') depth++;
        else if (k === 'RPAREN' || k === 'RBRACK' || k === 'RBRACE') depth--;
        if (depth === 0 && splitKinds.has(k)) {
            segments.push([segStart, i - 1]);
            segStart = i + 1;
        }
    }
    segments.push([segStart, to]);
    return segments;
}

/* Precedence-climbing parser over one leaf range. Node shapes:
     { kind: 'atom', text }        raw source slice, kept byte for byte
     { kind: 'sub', tree }         parenthesised and/or tree
     { kind: 'un', op, operand }
     { kind: 'bin', op, left, right } */
function exprParsePrimary(p) {
    const t = p.toks[p.pos];
    if (!t || p.pos > p.last) throw new Error('unexpected end of expression');
    if (t.kind === 'MINUS' || t.kind === 'NOT' || t.kind === 'HASH') {
        p.pos++;
        return { kind: 'un', op: t.kind, operand: exprParseBin(p, EXPR_UNARY_PREC) };
    }
    if (t.kind === 'LPAREN') {
        const close = exprFindClose(p.toks, p.pos, 'LPAREN', 'RPAREN', p.last);
        if (close === -1) throw new Error('unclosed paren');
        const raw = p.src.slice(t.start, p.toks[close].end);
        const innerFrom = p.pos + 1;
        const innerTo = close - 1;
        p.pos = close + 1;
        if (innerTo < innerFrom) return { kind: 'atom', text: raw };
        try {
            return { kind: 'sub', tree: exprCompileAndOr(p.src, p.toks, innerFrom, innerTo, p.ctx) };
        } catch (err) {
            return { kind: 'atom', text: raw };
        }
    }
    if (t.kind === 'LBRACE') {
        const close = exprFindClose(p.toks, p.pos, 'LBRACE', 'RBRACE', p.last);
        if (close === -1) throw new Error('unclosed table');
        const text = p.src.slice(t.start, p.toks[close].end);
        p.pos = close + 1;
        return { kind: 'atom', text };
    }
    if (t.kind === 'STRING' || t.kind === 'NUM' || t.kind === 'TRUE' || t.kind === 'FALSE' || t.kind === 'NIL') {
        p.pos++;
        return { kind: 'atom', text: t.text };
    }
    if (t.kind === 'NAME') {
        const first = t;
        p.pos++;
        for (;;) {
            const nt = p.pos <= p.last ? p.toks[p.pos] : null;
            if (!nt) break;
            if (nt.kind === 'DOT' || nt.kind === 'COLON') {
                const nameTok = p.toks[p.pos + 1];
                if (!nameTok || p.pos + 1 > p.last || nameTok.kind !== 'NAME') throw new Error('bad suffix');
                p.pos += 2;
            } else if (nt.kind === 'LPAREN') {
                const close = exprFindClose(p.toks, p.pos, 'LPAREN', 'RPAREN', p.last);
                if (close === -1) throw new Error('bad call');
                p.pos = close + 1;
            } else if (nt.kind === 'LBRACK') {
                const close = exprFindClose(p.toks, p.pos, 'LBRACK', 'RBRACK', p.last);
                if (close === -1) throw new Error('bad index');
                p.pos = close + 1;
            } else break;
        }
        return { kind: 'atom', text: p.src.slice(first.start, p.toks[p.pos - 1].end) };
    }
    throw new Error('unsupported token ' + t.kind);
}

function exprParseBin(p, minPrec) {
    let left = exprParsePrimary(p);
    for (;;) {
        const t = p.pos <= p.last ? p.toks[p.pos] : null;
        if (!t) break;
        const info = EXPR_BINOP_PREC[t.kind];
        if (!info) break;
        const prec = info[0];
        const rightAssoc = info[1];
        if (prec < minPrec) break;
        p.pos++;
        const right = exprParseBin(p, rightAssoc ? prec : prec + 1);
        left = { kind: 'bin', op: t.kind, left, right };
    }
    return left;
}

/* Compiles a token range into a tree that keeps `and`/`or` short-circuiting in
   Lua and wraps every other leaf as a VM call. */
function exprCompileAndOr(src, tokens, from, to, ctx) {
    const orSegs = exprSplitTop(tokens, from, to, new Set(['OR']));
    const orNodes = orSegs.map(([orFrom, orTo]) => {
        if (orFrom > orTo) throw new Error('empty expression');
        const andSegs = exprSplitTop(tokens, orFrom, orTo, new Set(['AND']));
        const andNodes = andSegs.map(([andFrom, andTo]) => {
            if (andFrom > andTo) throw new Error('empty expression');
            const p = { src, toks: tokens, pos: andFrom, last: andTo, ctx };
            const tree = exprParseBin(p, 0);
            if (p.pos <= andTo) throw new Error('leftover tokens');
            return { kind: 'leaf', tree };
        });
        let node = andNodes[0];
        for (let k = 1; k < andNodes.length; k++) node = { kind: 'and', left: node, right: andNodes[k] };
        return node;
    });
    let node = orNodes[0];
    for (let k = 1; k < orNodes.length; k++) node = { kind: 'or', left: node, right: orNodes[k] };
    return node;
}

function exprPushInstr(text, ctx) {
    ctx.instructions++;
    /* The operand sits in its own one-slot table so a nil value never creates
       a hole in the instruction table. */
    return '{' + ctx.opcodes.PUSH + ',{(' + text + ')}}';
}

function exprEmitInstr(node, ctx, parts) {
    if (node.kind === 'atom') {
        parts.push(exprPushInstr(node.text, ctx));
    } else if (node.kind === 'sub') {
        parts.push(exprPushInstr('(' + exprRenderAndOr(node.tree, ctx) + ')', ctx));
    } else if (node.kind === 'un') {
        exprEmitInstr(node.operand, ctx, parts);
        ctx.instructions++;
        parts.push('{' + ctx.opcodes.UNOP + ',"' + ctx.opnames[node.op] + '"}');
    } else if (node.kind === 'bin') {
        exprEmitInstr(node.left, ctx, parts);
        exprEmitInstr(node.right, ctx, parts);
        ctx.instructions++;
        parts.push('{' + ctx.opcodes.BINOP + ',"' + ctx.opnames[node.op] + '"}');
    } else {
        throw new Error('bad expression node');
    }
}

function exprRenderAndOr(node, ctx) {
    if (node.kind === 'leaf') {
        const parts = [];
        exprEmitInstr(node.tree, ctx, parts);
        return ctx.fn + '({' + parts.join(',') + '})';
    }
    if (node.kind === 'and' || node.kind === 'or') {
        return '(' + exprRenderAndOr(node.left, ctx) + ' ' + node.kind + ' ' + exprRenderAndOr(node.right, ctx) + ')';
    }
    throw new Error('bad and/or node');
}

function randomExprOpKey() {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let key = '_';
    for (let i = 0; i < 5; i++) key += alphabet[crypto.randomInt(0, alphabet.length)];
    return key;
}

/* Runtime half of the pass: a stack machine with random opcodes and random
   operator names. PUSH operand is read from the one-slot table, so nil, false
   and multiple returns behave the same as in a plain Lua expression. */
function buildExprVmStub(ctx, names) {
    const binDefs = [
        ['PLUS', 'a+b'], ['MINUS', 'a-b'], ['STAR', 'a*b'], ['SLASH', 'a/b'],
        ['PERCENT', 'a%b'], ['CARET', 'a^b'], ['CONCAT', 'a..b'],
        ['EQ', 'a==b'], ['NE', 'a~=b'], ['LT', 'a<b'], ['GT', 'a>b'],
        ['LE', 'a<=b'], ['GE', 'a>=b']
    ];
    const unDefs = [['MINUS', '-a'], ['NOT', 'not a'], ['HASH', '#a']];
    const opsTable = binDefs.map(([op, body]) =>
        '["' + ctx.opnames[op] + '"]=function(a,b) return ' + body + ' end').join(',');
    const unTable = unDefs.map(([op, body]) =>
        '["' + ctx.opnames[op] + '"]=function(a) return ' + body + ' end').join(',');
    const [ops, uops, fn, instr, stack, sp, i, cur, op, b, a] = names;
    return [
        'local ' + ops + '={' + opsTable + '}',
        'local ' + uops + '={' + unTable + '}',
        'local function ' + fn + '(' + instr + ')',
        ' local ' + stack + '={}',
        ' local ' + sp + '=0',
        ' for ' + i + '=1,#' + instr + ' do',
        '  local ' + cur + '=' + instr + '[' + i + ']',
        '  local ' + op + '=' + cur + '[1]',
        '  if ' + op + '==' + ctx.opcodes.PUSH + ' then',
        '   ' + sp + '=' + sp + '+1',
        '   ' + stack + '[' + sp + ']=' + cur + '[2][1]',
        '  elseif ' + op + '==' + ctx.opcodes.BINOP + ' then',
        '   local ' + b + '=' + stack + '[' + sp + ']',
        '   ' + sp + '=' + sp + '-1',
        '   local ' + a + '=' + stack + '[' + sp + ']',
        '   ' + stack + '[' + sp + ']=' + ops + '[' + cur + '[2]](' + a + ',' + b + ')',
        '  elseif ' + op + '==' + ctx.opcodes.UNOP + ' then',
        '   ' + stack + '[' + sp + ']=' + uops + '[' + cur + '[2]](' + stack + '[' + sp + '])',
        '  end',
        ' end',
        ' return ' + stack + '[' + sp + ']',
        'end',
        ''
    ].join('\n');
}

function insertHelperAfterDirectives(src, helper) {
    const segs = scanLua(src);
    let insertAt = 0;
    while (insertAt < segs.length) {
        const seg = segs[insertAt];
        if (isDirectiveComment(seg)) { insertAt++; continue; }
        if (seg.type === 'code' && seg.text.trim() === '') { insertAt++; continue; }
        break;
    }
    const prev = insertAt > 0 ? segs[insertAt - 1] : null;
    const before = segs.slice(0, insertAt).map((s) => s.text).join('');
    const after = segs.slice(insertAt).map((s) => s.text).join('');
    const lead = prev && prev.type === 'comment' ? '\n' : '';
    return before + lead + helper + '\n' + after;
}

/* Finds if/elseif/while conditions and numeric for bounds in the token stream,
   compiles each one, and swaps it for the VM call. Non-virtualized source
   stays byte for byte identical. */
function virtualizeExpressions(src) {
    const text = String(src == null ? '' : src);
    const empty = { text, expressions: 0, instructions: 0 };
    if (!text.trim()) return empty;

    const order = Array.from({ length: 255 }, (_, k) => k + 1);
    for (let i = order.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
    }
    const opnames = {};
    const usedKeys = new Set();
    const opList = ['PLUS', 'MINUS', 'STAR', 'SLASH', 'PERCENT', 'CARET', 'CONCAT',
        'EQ', 'NE', 'LT', 'GT', 'LE', 'GE', 'NOT', 'HASH'];
    for (const op of opList) {
        let key;
        do { key = randomExprOpKey(); } while (usedKeys.has(key));
        usedKeys.add(key);
        opnames[op] = key;
    }
    const usedNames = new Set();
    const fresh = () => randomLuaName(text, usedNames);
    const ctx = {
        opcodes: { PUSH: order[0], BINOP: order[1], UNOP: order[2] },
        opnames,
        fn: fresh(),
        instructions: 0
    };

    const tokens = tokenizeExprSource(text);
    const replacements = [];
    let expressions = 0;

    const tryCompile = (from, to) => {
        const snapshot = ctx.instructions;
        try {
            const tree = exprCompileAndOr(text, tokens, from, to, ctx);
            return exprRenderAndOr(tree, ctx);
        } catch (err) {
            ctx.instructions = snapshot;
            return null;
        }
    };

    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        let terminator = null;
        let start = i + 1;
        if (t.kind === 'IF' || t.kind === 'ELSEIF') {
            terminator = 'THEN';
        } else if (t.kind === 'WHILE') {
            terminator = 'DO';
        } else if (t.kind === 'FOR') {
            if (!(tokens[i + 1] && tokens[i + 1].kind === 'NAME' &&
                  tokens[i + 2] && tokens[i + 2].kind === 'ASSIGN')) continue;
            terminator = 'DO';
            start = i + 3;
        } else {
            continue;
        }

        let depth = 0;
        let end = -1;
        let safe = true;
        for (let j = start; j < tokens.length; j++) {
            const k = tokens[j].kind;
            if (depth === 0 && k === terminator) { end = j; break; }
            if (!EXPR_SAFE_KINDS.has(k)) { safe = false; break; }
            if (k === 'LPAREN' || k === 'LBRACK' || k === 'LBRACE') depth++;
            else if (k === 'RPAREN' || k === 'RBRACK' || k === 'RBRACE') {
                depth--;
                if (depth < 0) { safe = false; break; }
            }
        }
        if (!safe || end === -1 || end <= start) continue;

        if (t.kind === 'FOR') {
            const parts = exprSplitTop(tokens, start, end - 1, new Set(['COMMA']));
            if (parts.length < 1 || parts.length > 3) continue;
            const rendered = [];
            let ok = true;
            for (const [a, b] of parts) {
                if (a > b) { ok = false; break; }
                const out = tryCompile(a, b);
                if (out === null) { ok = false; break; }
                rendered.push(out);
            }
            if (!ok) continue;
            replacements.push({ start: tokens[start].start, end: tokens[end - 1].end, text: rendered.join(', ') });
            expressions++;
        } else {
            const out = tryCompile(start, end - 1);
            if (out === null) continue;
            replacements.push({ start: tokens[start].start, end: tokens[end - 1].end, text: out });
            expressions++;
        }
    }

    if (expressions === 0) return empty;

    let outText = text;
    for (let r = replacements.length - 1; r >= 0; r--) {
        const rep = replacements[r];
        outText = outText.slice(0, rep.start) + rep.text + outText.slice(rep.end);
    }

    const names = [fresh(), fresh(), ctx.fn];
    for (let k = 0; k < 8; k++) names.push(fresh());
    const stub = buildExprVmStub(ctx, names);
    outText = insertHelperAfterDirectives(outText, stub);
    return { text: outText, expressions, instructions: ctx.instructions };
}

/* --- rename ------------------------------------------------------------- */

/* Depth of every character, plus the position of each block closer.

   Lua's block keywords pair up one-to-one if you count `then`, `do`,
   `function`, `repeat` as openers and `end`, `until` as closers, with
   `elseif` first closing the branch before it. `for`/`while` open through
   their `do`, so they are not counted themselves. Keywords used as table
   fields (`t.end`) are skipped because the previous character is `.` or `:`. */
function computeBlockBounds(src, mask) {
    const depthAt = new Int32Array(src.length);
    const closers = [];
    const re = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
    let depth = 0;
    let last = 0;
    let m;

    while ((m = re.exec(src)) !== null) {
        const word = m[0];
        depthAt.fill(depth, last, m.index);

        if (mask[m.index] === 1) {
            const prevChar = src[m.index - 1];
            const isField = prevChar === '.' || prevChar === ':';
            if (!isField) {
                if (word === 'then' || word === 'do' || word === 'function' || word === 'repeat') {
                    depth++;
                } else if (word === 'elseif') {
                    if (depth > 0) depth--;
                } else if (word === 'end' || word === 'until') {
                    closers.push({ index: m.index, depthBefore: depth });
                    if (depth > 0) depth--;
                }
            }
        }

        depthAt.fill(depth, m.index, m.index + word.length);
        last = m.index + word.length;
    }

    depthAt.fill(depth, last, src.length);
    return { depthAt, closers };
}

/* Closers grouped by the depth they close, in ascending position order. Asking
   "which `end` closes this depth?" is then a binary search instead of a scan
   over every closer in the file, which matters once a script has thousands of
   blocks (that scan used to make the rename pass quadratic). */
function buildCloserIndex(closers) {
    const byDepth = new Map();
    for (const closer of closers) {
        if (!byDepth.has(closer.depthBefore)) byDepth.set(closer.depthBefore, []);
        byDepth.get(closer.depthBefore).push(closer.index);
    }
    return byDepth;
}

function firstCloserAfter(closerIndex, position, depth) {
    const list = closerIndex.get(depth);
    if (!list) return -1;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid] > position) hi = mid;
        else lo = mid + 1;
    }
    return lo < list.length ? list[lo] : -1;
}

/* Every `local` declaration, with the range in which the name is in scope. */
function localDeclarations(src, mask, bounds) {
    const { depthAt, closers } = bounds || computeBlockBounds(src, mask);
    const closerIndex = buildCloserIndex(closers);
    const declarations = new Map();      // name -> [{ index, depth, blockEnd, initializer }]
    const localRe = /\blocal\b/g;
    let m;

    while ((m = localRe.exec(src)) !== null) {
        if (mask[m.index] !== 1) continue;
        const depth = depthAt[m.index];
        let i = m.index + m[0].length;
        const skipWs = () => { while (i < src.length && /\s/.test(src[i])) i++; };
        const here = [];

        skipWs();
        if (src.startsWith('function', i) && !isWordChar(src[i + 8])) {
            i += 8;
            skipWs();
            const nm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 120));
            if (nm) { here.push({ name: nm[0], index: i }); i += nm[0].length; }
        } else {
            for (;;) {
                skipWs();
                const nm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 120));
                if (!nm) break;
                here.push({ name: nm[0], index: i });
                i += nm[0].length;
                skipWs();
                if (src[i] === ':') {                       // Luau type annotation
                    i++;
                    let typeDepth = 0;
                    while (i < src.length) {
                        const c = src[i];
                        if (c === '(' || c === '{' || c === '<') typeDepth++;
                        else if (c === ')' || c === '}' || c === '>') { if (typeDepth === 0) break; typeDepth--; }
                        else if (typeDepth === 0 && (c === ',' || c === '=' || c === '\n' || c === ';')) break;
                        i++;
                    }
                    skipWs();
                }
                if (src[i] === ',') { i++; continue; }
                break;
            }
        }

        skipWs();
        let stmtEnd = i;
        if (src[i] === '=') {
            let j = i + 1;
            let d = 0;
            while (j < src.length) {
                const c = src[j];
                if (c === '(' || c === '{' || c === '[') d++;
                else if (c === ')' || c === '}' || c === ']') d--;
                else if (d <= 0 && (c === '\n' || c === ';')) break;
                j++;
            }
            stmtEnd = j;
        }

        /* The enclosing block ends at the first closer that closes the level
           this declaration sits at. If the file has unbalanced blocks we bail
           out and treat the block as running to the end of the file. */
        const closerAt = firstCloserAfter(closerIndex, m.index, depth);
        const blockEnd = closerAt === -1 ? src.length : closerAt;

        for (const decl of here) {
            if (!declarations.has(decl.name)) declarations.set(decl.name, []);
            declarations.get(decl.name).push({
                index: decl.index,
                depth,
                blockEnd,
                initializer: src.slice(i, stmtEnd),
                activeStart: stmtEnd
            });
        }
    }

    return declarations;
}

/* A copy of the source with every string and comment blanked out, keeping the
   original offsets. One pass over this is enough to answer the three
   "is this name also used as something else?" questions, instead of running a
   fresh regex over the whole file for every declared name (which made large
   scripts quadratic). */
function buildCodeView(segs) {
    let out = '';
    for (const seg of segs) {
        out += seg.type === 'code' ? seg.text : ' '.repeat(seg.text.length);
    }
    return out;
}

function identifierConstraints(codeView) {
    const fields = new Set();      // t.name / t:name — a member, not the local
    const tableKeys = new Set();   // { name = ... } — a key, not the local
    const labels = new Set();      // goto name / ::name::

    for (const m of codeView.matchAll(/[.:]\s*([A-Za-z_][A-Za-z0-9_]*)/g)) fields.add(m[1]);
    for (const m of codeView.matchAll(/[{,]\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/g)) tableKeys.add(m[1]);
    for (const m of codeView.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)/g)) labels.add(m[1]);
    for (const m of codeView.matchAll(/::\s*([A-Za-z_][A-Za-z0-9_]*)\s*::/g)) labels.add(m[1]);

    return { fields, tableKeys, labels };
}

/* Index of the `)` that closes the `(` at `open`, counted over code only
   (strings and comments are already masked out). */
function matchParen(src, mask, open) {
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (mask[i] !== 1) continue;
        if (src[i] === '(') depth++;
        else if (src[i] === ')') { depth--; if (depth === 0) return i; }
    }
    return -1;
}

/* Splits one function's parameter list and records each name with the range it
   is visible in: from the closing `)` to the `end` that closes the body.

   Handles named, dotted, method and anonymous functions, Luau generics
   (`function f<T>(x: T)`), Luau type annotations (including parenthesised
   function types, which is why the list is split at top-level commas) and
   `...`, which is not a name. */
function functionParameterDeclarations(src, mask, depthAt, closerIndex) {
    const found = [];
    const re = /\bfunction\b/g;
    let m;

    while ((m = re.exec(src)) !== null) {
        if (mask[m.index] !== 1) continue;
        let i = m.index + 'function'.length;
        const skipWs = () => { while (i < src.length && /\s/.test(src[i])) i++; };

        skipWs();
        while (i < src.length && /[A-Za-z0-9_.:]/.test(src[i])) i++;   // f, t.a, t:m
        skipWs();

        if (src[i] === '<') {                                          // generics
            let d = 0;
            while (i < src.length) {
                if (src[i] === '<') d++;
                else if (src[i] === '>') { d--; if (d === 0) { i++; break; } }
                i++;
            }
            skipWs();
        }

        if (src[i] !== '(') continue;                                  // not a definition
        const close = matchParen(src, mask, i);
        if (close === -1) continue;

        /* depthAt at `function` is already the body depth: computeBlockBounds
           counts the keyword as an opener and stores the incremented value. */
        const bodyDepth = depthAt[m.index];
        const closerAt = firstCloserAfter(closerIndex, close, bodyDepth);
        const blockEnd = closerAt === -1 ? src.length : closerAt;

        const add = (from, to) => {
            const part = src.slice(from, to);
            const nm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(part.trim());
            if (!nm) return;                                           // `...` or empty
            /* The scope starts at the opening `(` rather than after it: the
               parameter's own name and its type annotation sit inside the
               parens, and leaving them outside would make `times: number`
               look like a use-before-declaration and skip the rename. */
            found.push({
                name: nm[0],
                index: from + part.indexOf(nm[0]),
                scopeStart: i,
                blockEnd
            });
        };

        let start = i + 1;
        let depth = 0;
        for (let p = i + 1; p <= close; p++) {
            const c = src[p];
            const isCode = mask[p] === 1;
            if (isCode && (c === '(' || c === '{' || c === '[')) depth++;
            else if (isCode && (c === ')' || c === '}' || c === ']')) {
                if (p === close) { add(start, p); break; }
                depth--;
            } else if (isCode && c === ',' && depth === 0) {
                add(start, p);
                start = p + 1;
            }
        }
    }

    return found;
}

/* Loop variables: `for i = 1, 10 do` and `for k, v in pairs(t) do`. Their
   scope is the body after the header's `do`. */
function forLoopDeclarations(src, mask, depthAt, closerIndex) {
    const found = [];
    const re = /\bfor\b/g;
    let m;

    while ((m = re.exec(src)) !== null) {
        if (mask[m.index] !== 1) continue;

        let i = m.index + 'for'.length;
        let bracketDepth = 0;
        let doIndex = -1;
        while (i < src.length) {
            const c = src[i];
            if (c === '(' || c === '{' || c === '[') bracketDepth++;
            else if (c === ')' || c === '}' || c === ']') bracketDepth--;
            else if (bracketDepth === 0 && /[A-Za-z_]/.test(c)) {
                const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 40))[0];
                if (word === 'do') { doIndex = i; break; }
                if (word === 'function' || word === 'end') break;       // malformed header
                i += word.length;
                continue;
            }
            i++;
        }
        if (doIndex === -1) continue;

        const header = src.slice(m.index + 'for'.length, doIndex);
        const eq = header.indexOf('=');
        const inMatch = /\bin\b/.exec(header);
        let namesEnd = header.length;
        if (eq !== -1) namesEnd = eq;
        if (inMatch && inMatch.index < namesEnd) namesEnd = inMatch.index;

        const bodyDepth = depthAt[doIndex];
        const closerAt = firstCloserAfter(closerIndex, doIndex, bodyDepth);
        const blockEnd = closerAt === -1 ? src.length : closerAt;

        let consumed = 0;
        for (const part of header.slice(0, namesEnd).split(',')) {
            const nm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(part.trim());
            if (nm) {
                found.push({
                    name: nm[0],
                    index: m.index + 'for'.length + consumed + part.indexOf(nm[0]),
                    scopeStart: doIndex,
                    blockEnd
                });
            }
            consumed += part.length + 1;
        }
    }

    return found;
}

function renameIdentifiers(src) {
    const segs = scanLua(src);
    const mask = buildMask(segs);

    const occurrences = new Map();
    const idRe = /[A-Za-z_][A-Za-z0-9_]*/g;
    let m;
    while ((m = idRe.exec(src)) !== null) {
        if (mask[m.index] !== 1) continue;
        if (!occurrences.has(m[0])) occurrences.set(m[0], []);
        occurrences.get(m[0]).push(m.index);
    }

    const { depthAt, closers } = computeBlockBounds(src, mask);
    const closerIndex = buildCloserIndex(closers);
    const constraints = identifierConstraints(buildCodeView(segs));
    const declarations = localDeclarations(src, mask, { depthAt, closers });
    /* Parameters and loop variables are locals too. Merging them into the same
       map is what keeps the shadowing rule honest: a name that is both a
       parameter somewhere and a `local` somewhere else is declared twice and
       is therefore never touched. */
    const scoped = [
        ...functionParameterDeclarations(src, mask, depthAt, closerIndex),
        ...forLoopDeclarations(src, mask, depthAt, closerIndex)
    ];
    for (const decl of scoped) {
        if (!declarations.has(decl.name)) declarations.set(decl.name, []);
        declarations.get(decl.name).push({
            index: decl.index,
            scopeStart: decl.scopeStart,
            depth: 0,
            blockEnd: decl.blockEnd,
            initializer: ''
        });
    }

    const newNames = new Map();
    const skipped = [];

    for (const [name, decls] of declarations) {
        /* A name declared twice anywhere may be shadowed, and resolving that
           correctly needs a full scope tree - so it is left alone. */
        if (decls.length !== 1) { skipped.push(name); continue; }
        const decl = decls[0];
        if (LUA_KEYWORDS.has(name) || RESERVED_NAMES.has(name) || /^FROSTOX_/.test(name)) continue;
        if (name.length < 2) continue;

        const occ = occurrences.get(name) || [];
        if (occ.length < 2) continue;                                          // nothing to gain
        const scopeStart = decl.scopeStart === undefined ? decl.index : decl.scopeStart;
        if (occ[0] < scopeStart) { skipped.push(name); continue; }              // used before declaration
        if (occ[occ.length - 1] >= decl.blockEnd) { skipped.push(name); continue; }  // used past the block

        if (constraints.fields.has(name) || constraints.tableKeys.has(name) || constraints.labels.has(name)) {
            skipped.push(name);
            continue;
        }
        if (decl.initializer && new RegExp(`\\b${name}\\b`).test(decl.initializer)) { skipped.push(name); continue; } // `local x = x or {}`

        let fresh = '_' + Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 5);
        while (occurrences.has(fresh) || /^\d/.test(fresh)) {
            fresh = '_' + Math.random().toString(36).slice(2, 10);
        }
        newNames.set(name, fresh);
    }

    if (newNames.size === 0) return { text: src, renamed: [], skipped };

    const edits = [];
    for (const [name, fresh] of newNames) {
        for (const index of occurrences.get(name)) edits.push([index, name.length, fresh]);
    }
    edits.sort((a, b) => a[0] - b[0]);

    let out = '';
    let last = 0;
    for (const [index, len, fresh] of edits) {
        out += src.slice(last, index) + fresh;
        last = index + len;
    }
    out += src.slice(last);

    return { text: out, renamed: [...newNames.keys()], skipped };
}

/* Renames every local binding in a large, self-contained program such as Fiu.
   Unlike `renameIdentifiers`, this resolves each occurrence to its actual
   declaration, so parameters, loop variables and shadowed locals can all get
   random names. Initializer references stay bound to the outer scope, globals
   are untouched, and member names/table keys are skipped by position. */
function renameAllLocals(src) {
    const segs = scanLua(src);
    const mask = buildMask(segs);

    const occurrences = new Map();
    const idRe = /[A-Za-z_][A-Za-z0-9_]*/g;
    let m;
    while ((m = idRe.exec(src)) !== null) {
        if (mask[m.index] !== 1) continue;
        if (!occurrences.has(m[0])) occurrences.set(m[0], []);
        occurrences.get(m[0]).push(m.index);
    }

    const { depthAt, closers } = computeBlockBounds(src, mask);
    const closerIndex = buildCloserIndex(closers);
    const declarations = localDeclarations(src, mask, { depthAt, closers });
    const scoped = [
        ...functionParameterDeclarations(src, mask, depthAt, closerIndex),
        ...forLoopDeclarations(src, mask, depthAt, closerIndex)
    ];

    const bindings = [];
    const bindingsByName = new Map();
    const declarationNameBindings = new Map();
    const addBinding = (name, index, activeStart, blockEnd) => {
        const binding = {
            name,
            index,
            activeStart,
            blockEnd,
            fresh: null
        };
        bindings.push(binding);
        if (!bindingsByName.has(name)) bindingsByName.set(name, []);
        bindingsByName.get(name).push(binding);
        declarationNameBindings.set(index, binding);
    };

    for (const [name, decls] of declarations) {
        for (const decl of decls) {
            /* `local` declarations carry the position after their initializer.
               Parameters and loop variables are added below from `scoped`. */
            addBinding(name, decl.index, decl.activeStart === undefined ? decl.index : decl.activeStart, decl.blockEnd);
        }
    }
    for (const decl of scoped) {
        addBinding(decl.name, decl.index, decl.scopeStart, decl.blockEnd);
    }

    /* A field/table key/label occurrence is never a local reference. */
    const codeView = buildCodeView(segs);
    const protectedPositions = new Set();
    for (const field of codeView.matchAll(/[.:](?!\.)\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
        protectedPositions.add(field.index + field[0].lastIndexOf(field[1]));
    }
    /* Only protect keys that are actually inside a table constructor. A plain
       `local high, low = ...` is not a table key, even though it also contains
       a comma followed by `name =`. */
    let braceDepth = 0;
    for (let i = 0; i < codeView.length; i++) {
        const c = codeView[i];
        if (c === '{') {
            braceDepth++;
            let j = i + 1;
            while (j < codeView.length && /\s/.test(codeView[j])) j++;
            const key = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(codeView.slice(j));
            if (key) protectedPositions.add(j);
        } else if (c === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
        } else if (braceDepth > 0 && (c === ',' || c === ';')) {
            let j = i + 1;
            while (j < codeView.length && /\s/.test(codeView[j])) j++;
            const key = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(codeView.slice(j));
            if (key) protectedPositions.add(j);
        }
    }
    for (const label of codeView.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
        protectedPositions.add(label.index + label[0].lastIndexOf(label[1]));
    }
    for (const label of codeView.matchAll(/::\s*([A-Za-z_][A-Za-z0-9_]*)\s*::/g)) {
        protectedPositions.add(label.index + label[0].lastIndexOf(label[1]));
    }

    const used = new Set(occurrences.keys());
    const randomName = () => {
        let name;
        do {
            name = '_' + Math.random().toString(36).slice(2, 9);
        } while (used.has(name) || LUA_KEYWORDS.has(name) || /^\d/.test(name));
        used.add(name);
        return name;
    };

    const resolve = (name, position) => {
        const direct = declarationNameBindings.get(position);
        if (direct && direct.name === name) return direct;
        let best = null;
        for (const binding of bindingsByName.get(name) || []) {
            if (position < binding.activeStart || position >= binding.blockEnd) continue;
            if (!best || binding.activeStart > best.activeStart) best = binding;
        }
        return best;
    };

    const edits = [];
    for (const [name, positions] of occurrences) {
        for (const position of positions) {
            if (protectedPositions.has(position)) continue;
            const binding = resolve(name, position);
            if (!binding) continue;                                  // global or member
            if (!binding.fresh) binding.fresh = randomName();
            edits.push([position, name.length, binding.fresh]);
        }
    }

    if (!edits.length) return { text: src, renamed: [], skipped: [] };
    edits.sort((a, b) => a[0] - b[0]);
    let out = '';
    let last = 0;
    for (const [index, len, fresh] of edits) {
        out += src.slice(last, index) + fresh;
        last = index + len;
    }
    out += src.slice(last);
    return { text: out, renamed: bindings.filter((b) => b.fresh).map((b) => b.name), skipped: [] };
}

/* --- string literals ---------------------------------------------------- */

/* Decodes a quoted Lua string literal into its runtime bytes.

   `backtick` enables the Luau interpolation escapes (`\``, `\{`, `\}`) that
   only exist inside a backtick literal; it is only ever set for a backtick
   string that the lexer proved has no interpolation.

   The body is walked by code point (`Array.from`), never by UTF-16 unit, so an
   emoji becomes its real UTF-8 bytes instead of two lone surrogates. That is
   what lets emoji strings be encoded instead of skipped. */
function decodeQuotedLiteral(literal, backtick = false) {
    const quote = literal[0];
    if (quote !== '"' && quote !== "'" && quote !== '`') return null;
    const closed = literal[literal.length - 1] === quote;
    const body = literal.slice(1, closed ? literal.length - 1 : literal.length);
    const chars = Array.from(body);
    const bytes = [];
    const simple = {
        a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11,
        '\\': 92, '"': 34, "'": 39, '\n': 10
    };
    if (backtick) {
        simple['`'] = 96;
        simple['{'] = 123;
        simple['}'] = 125;
    }

    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch !== '\\') {
            for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
            continue;
        }

        const e = chars[++i];
        if (e === undefined) return null;
        if (Object.prototype.hasOwnProperty.call(simple, e)) { bytes.push(simple[e]); continue; }

        const rest = chars.slice(i + 1).join('');

        if (e === 'x') {
            const hex = /^[0-9a-fA-F]{1,2}/.exec(rest);
            if (!hex) return null;
            bytes.push(parseInt(hex[0], 16));
            i += hex[0].length;
            continue;
        }
        if (e === 'z') {
            while (i + 1 < chars.length && /\s/.test(chars[i + 1])) i++;
            continue;
        }
        if (e === 'u') {
            const u = /^\{([0-9a-fA-F]+)\}/.exec(rest);
            if (!u) return null;
            const codePoint = parseInt(u[1], 16);
            if (codePoint > 0x10FFFF) return null;
            /* Encoded by hand: Lua and Luau emit the raw UTF-8 form even for a
               lone surrogate (`\u{D800}` is ED A0 80, three bytes of invalid
               UTF-8). Buffer.from would replace it with U+FFFD, silently
               turning an error case into a valid string. */
            bytes.push(...utf8Bytes(codePoint));
            i += u[0].length;
            continue;
        }
        if (/[0-9]/.test(e)) {
            const dec = /^[0-9]{1,3}/.exec(chars.slice(i).join(''));
            const code = parseInt(dec[0], 10);
            if (code > 255) return null;
            bytes.push(code);
            i += dec[0].length - 1;
            continue;
        }
        return null;                       // unknown escape: leave this literal alone
    }

    return bytes;
}

/* UTF-8 encoding of one code point, surrogates included, matching what the
   Lua and Luau lexers do for `\u{...}`. */
function utf8Bytes(codePoint) {
    if (codePoint < 0x80) return [codePoint];
    if (codePoint < 0x800) return [0xC0 | (codePoint >> 6), 0x80 | (codePoint & 0x3F)];
    if (codePoint < 0x10000) {
        return [0xE0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3F), 0x80 | (codePoint & 0x3F)];
    }
    return [
        0xF0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3F),
        0x80 | ((codePoint >> 6) & 0x3F),
        0x80 | (codePoint & 0x3F)
    ];
}

/* A [[...]] long string. Lua drops a newline immediately after the opening
   bracket, so the decoder has to drop it too or the runtime value changes. */
function decodeLongStringLiteral(literal) {
    const open = /^\[(=*)\[/.exec(literal);
    if (!open) return null;
    const level = open[1].length;
    const openLen = level + 2;
    const closeLen = level + 2;
    let body = literal.slice(openLen, literal.length - closeLen);
    if (body.startsWith('\r\n')) body = body.slice(2);
    else if (body.startsWith('\n')) body = body.slice(1);
    return Array.from(Buffer.from(body, 'utf8'));
}

/* Z85 is used for every byte string in the artifact. The alphabet contains no
   quote or backslash, so it can be embedded in a normal Lua string literal.
   A fresh shuffle is generated per build. */
const Z85_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#';

function shuffleAlphabet() {
    const chars = Z85_ALPHABET.split('');
    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        const tmp = chars[i];
        chars[i] = chars[j];
        chars[j] = tmp;
    }
    return chars.join('');
}

/* Four bytes -> five printable characters. An incomplete final group is
   padded with zero bytes; the caller stores the real length and trims it. */
function base85EncodeBytes(bytes, alphabet) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 4) {
        const b1 = bytes[i];
        const b2 = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const b3 = i + 2 < bytes.length ? bytes[i + 2] : 0;
        const b4 = i + 3 < bytes.length ? bytes[i + 3] : 0;
        let value = b1 * 16777216 + b2 * 65536 + b3 * 256 + b4;
        const group = new Array(5);
        for (let j = 4; j >= 0; j--) {
            group[j] = alphabet[value % 85];
            value = Math.floor(value / 85);
        }
        out += group.join('');
    }
    return out;
}

function base85DecodeBytes(encoded, alphabet, length) {
    if (encoded.length % 5 !== 0) throw new Error('invalid Base85 group');
    const map = new Map();
    for (let i = 0; i < alphabet.length; i++) map.set(alphabet[i], i);
    const out = new Uint8Array(Math.floor(encoded.length / 5) * 4);
    let at = 0;
    for (let i = 0; i < encoded.length; i += 5) {
        let value = 0;
        for (let j = 0; j < 5; j++) {
            const digit = map.get(encoded[i + j]);
            if (digit === undefined) throw new Error('invalid Base85 digit');
            value = value * 85 + digit;
        }
        out[at++] = Math.floor(value / 16777216) % 256;
        out[at++] = Math.floor(value / 65536) % 256;
        out[at++] = Math.floor(value / 256) % 256;
        out[at++] = value % 256;
    }
    const end = length === undefined ? out.length : Math.min(length, out.length);
    return Buffer.from(out.subarray(0, end));
}

/* RC4 is deliberately implemented with only integer arithmetic and a
   byte-indexed table. That keeps it portable to every Luau executor and to
   plain Lua 5.1, while replacing the old "key + index * 31" XOR stream that
   any deobfuscator can reproduce in a few lines. */
function seedKeyBytes(seed) {
    const key = Buffer.alloc(8);
    let state = Number(seed) & 0xFFFF;
    for (let i = 0; i < key.length; i++) {
        state = (state * 25173 + 13849) % 65536;
        key[i] = Math.floor(state / 256) % 256;
    }
    return key;
}

function rc4Crypt(bytes, key) {
    const s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + s[i] + key[i % key.length]) & 0xFF;
        const tmp = s[i];
        s[i] = s[j];
        s[j] = tmp;
    }
    const out = Buffer.alloc(bytes.length);
    let i = 0;
    j = 0;
    for (let n = 0; n < bytes.length; n++) {
        i = (i + 1) & 0xFF;
        j = (j + s[i]) & 0xFF;
        const tmp = s[i];
        s[i] = s[j];
        s[j] = tmp;
        out[n] = bytes[n] ^ s[(s[i] + s[j]) & 0xFF];
    }
    return out;
}

/* A helper name must not collide with anything in the script and must not be
   a reserved word. Lua identifiers beginning with `_` cannot be type names. */
function randomLuaName(existing, used) {
    for (;;) {
        const name = '_' + crypto.randomBytes(6).toString('hex');
        if (LUA_KEYWORDS.has(name)) continue;
        if (existing && existing.includes(name)) continue;
        if (used && used.has(name)) continue;
        if (used) used.add(name);
        return name;
    }
}

/* The runtime half of the string encoder. Each literal is a Base85 string,
   encrypted with its own 16-bit key and a small LCG stream. The key changes
   on every byte, so identical literals never share a ciphertext and there is
   no single-byte key to guess. */
function buildStringHelper(alphabet, names) {
    return [
        'local ' + names.alpha + ' = "' + alphabet + '"',
        'local ' + names.map + ' = {}',
        'for _i = 1, #' + names.alpha + ' do ' + names.map + '[string.byte(' + names.alpha + ', _i)] = _i - 1 end',
        'local ' + names.bxor + ' = (type(bit32) == "table" and bit32.bxor) or (type(bit) == "table" and bit.bxor) or function(_a, _b)',
        ' local _r, _p = 0, 1',
        ' while _a > 0 or _b > 0 do',
        '  local _x, _y = _a % 2, _b % 2',
        '  if _x ~= _y then _r = _r + _p end',
        '  _a, _b, _p = (_a - _x) / 2, (_b - _y) / 2, _p * 2',
        ' end',
        ' return _r',
        'end',
        'local _sb, _sc, _sf, _gm, _cat = string.byte, string.char, math.floor, string.gmatch, table.concat',
        'local function ' + names.dec + '(_s, _k, _l)',
        ' local _o = {}',
        ' local _n = 0',
        ' for _q in _gm(_s, ".....") do',
        '  local _v = 0',
        '  for _r = 1, 5 do _v = _v * 85 + ' + names.map + '[_sb(_q, _r)] end',
        '  for _r = 1, 4 do',
        '   if _n < _l then',
        '    _k = (_k * 25173 + 13849) % 65536',
        '    local _b = _sf(_v / 16777216) % 256',
        '    if _r == 2 then _b = _sf(_v / 65536) % 256',
        '    elseif _r == 3 then _b = _sf(_v / 256) % 256',
        '    elseif _r == 4 then _b = _v % 256 end',
        '    _o[#_o + 1] = _sc(' + names.bxor + '(_b, _k % 256))',
        '    _n = _n + 1',
        '   end',
        '  end',
        ' end',
        ' return _cat(_o)',
        'end',
        ''
    ].join('\n');
}

/* Replaces every literal the runtime can rebuild exactly with a keyed Base85
   call. Interpolated strings are left alone: they contain live expressions,
   not just bytes. */
function encodeStrings(src) {
    const segs = scanLua(src);
    const out = [];
    let encoded = 0;
    let skipped = 0;
    let unicodeStrings = 0;
    const alphabet = shuffleAlphabet();
    const used = new Set();
    const names = {
        alpha: randomLuaName(src, used),
        map: randomLuaName(src, used),
        bxor: randomLuaName(src, used),
        dec: randomLuaName(src, used)
    };

    for (const seg of segs) {
        if (seg.type !== 'string') { out.push(seg); continue; }

        /* A backtick literal with `{ ... }` holds live expressions, so it is
           never rewritten; a static one is decoded like a quoted literal. */
        if (seg.interpolated) { skipped++; out.push(seg); continue; }

        let bytes = null;
        if (seg.quote === '"' || seg.quote === "'") {
            bytes = decodeQuotedLiteral(seg.text);
        } else if (seg.quote === '`') {
            bytes = decodeQuotedLiteral(seg.text, true);
        } else if (seg.quote === '[') {
            bytes = decodeLongStringLiteral(seg.text);
        }
        if (!bytes || bytes.length === 0) { skipped++; out.push(seg); continue; }

        if (bytes.length !== Buffer.byteLength(seg.text, 'utf8') || stringContainsEmoji(seg.text)) {
            unicodeStrings++;
        }

        const key = crypto.randomInt(1, 65536);
        let state = key;
        const encrypted = Uint8Array.from(bytes, (b) => {
            state = (state * 25173 + 13849) % 65536;
            return b ^ (state % 256);
        });
        const literal = '(' + names.dec + '("' + base85EncodeBytes(encrypted, alphabet) +
            '",' + key + ',' + bytes.length + '))';

        encoded++;
        out.push({ type: 'code', text: literal });
    }

    if (encoded === 0) return { text: src, encoded, skipped, unicodeStrings };

    /* The helper goes after any leading --! directive so Luau still sees it as
       the first statement of the chunk. A comment run does not include its own
       newline, so the helper needs one prepended or the whole first line would
       be swallowed by the directive comment. */
    let insertAt = 0;
    while (insertAt < out.length) {
        const seg = out[insertAt];
        if (isDirectiveComment(seg)) { insertAt++; continue; }
        if (seg.type === 'code' && seg.text.trim() === '') { insertAt++; continue; }
        break;
    }
    const previousSeg = insertAt > 0 ? out[insertAt - 1] : null;
    const helper = buildStringHelper(alphabet, names);
    const helperText = previousSeg && previousSeg.type === 'comment' ? '\n' + helper : helper;
    out.splice(insertAt, 0, { type: 'code', text: helperText });

    return { text: segmentsToText(out), encoded, skipped, unicodeStrings };
}

const FIU_SOURCE_PATH = path.join(__dirname, 'vendor', 'Fiu.luau');
const FIU_LICENSE_PATH = path.join(__dirname, 'vendor', 'FIU-LICENSE.txt');
let FIU_SOURCE = '';
let FIU_LICENSE = 'Fiu interpreter is MIT licensed. See vendor/FIU-LICENSE.txt.';
try { FIU_SOURCE = fs.readFileSync(FIU_SOURCE_PATH, 'utf8'); } catch (err) {}
try { FIU_LICENSE = fs.readFileSync(FIU_LICENSE_PATH, 'utf8'); } catch (err) {}

const LUAU_COMPILER_CANDIDATES = [
    process.env.LUAU_COMPILE_BIN,
    path.join(__dirname, 'bin', 'luau-compile'),
    path.join(__dirname, '.tools', 'luau-compile')
];
let vmCompilerWarningShown = false;

function findLuauCompiler() {
    for (const candidate of LUAU_COMPILER_CANDIDATES) {
        if (!candidate) continue;
        try {
            if (fs.statSync(candidate).isFile()) return candidate;
        } catch (err) {}
    }
    return null;
}

/* Serverless bundles routinely drop the executable bit. Prefer the deployed
   binary, but copy it into /tmp and chmod it once if it cannot be executed in
   place. This keeps the VM available on Vercel without running a shell. */
function executableCompilerPath(binary) {
    try {
        fs.accessSync(binary, fs.constants.X_OK);
        return binary;
    } catch (err) {}
    try {
        const copied = path.join(os.tmpdir(), 'frostox-luau-compile');
        if (!fs.existsSync(copied)) fs.copyFileSync(binary, copied);
        fs.chmodSync(copied, 0o755);
        return copied;
    } catch (err) {
        return null;
    }
}

/* Compiles prepared Luau source with the official compiler. Returns the raw
   Luau bytecode, or null when this environment cannot provide a compiler.
   The source is written to an isolated temp file and never passed through a
   shell, so a hostile script name/payload cannot become a command. */
function compileLuauToBytecode(source) {
    const binary = findLuauCompiler();
    if (!binary) return null;
    const compiler = executableCompilerPath(binary);
    if (!compiler) return null;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frostox-luau-'));
    const file = path.join(dir, 'chunk.luau');
    try {
        const text = String(source || '');
        fs.writeFileSync(file, text.startsWith('#!')
            ? text.slice(text.indexOf('\n') + 1)
            : text, 'utf8');
        const output = execFileSync(compiler, ['--binary', '-O2', '-g0', file], {
            timeout: 15000,
            maxBuffer: 64 * 1024 * 1024,
            encoding: null,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        return Buffer.isBuffer(output) && output.length > 0 ? output : null;
    } catch (err) {
        if (!vmCompilerWarningShown) {
            vmCompilerWarningShown = true;
            console.warn('[vm] Luau bytecode compilation unavailable: ' + err.message);
        }
        return null;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/* Mobile executors do not expose the same globals as desktop executors. Delta
   and similar clients can omit getgenv/request/cloneref entirely or expose
   them only under another name. The payload provides the small, non-invasive
   polyfills here so scripts that use those globals do not fail before their
   own code runs. Existing functions are never replaced. */
const MOBILE_COMPAT_PRELUDE = `-- mobile executor compatibility (Delta)
pcall(function()
    if type(getgenv) ~= "function" then
        getgenv = function() return _G end
    end
    if type(request) ~= "function" then
        local _request = http_request or http_request_async
        if type(_request) ~= "function" and type(syn) == "table" then
            _request = syn.request
        end
        if type(_request) == "function" then request = _request end
    end
    if type(http_request) ~= "function" and type(request) == "function" then
        http_request = request
    end
    if type(cloneref) ~= "function" then
        cloneref = function(_value) return _value end
    end
end)
`;

// --- OBFUSCATION ENGINE (source transforms + optional Luau bytecode VM) ---
class ObfuscatorEngine {
    constructor(sourceCode, options) {
        /* A byte-order mark is not part of the program: if it reaches the
           lexer it becomes a stray token and shifts the first line, which is
           exactly where --!strict has to sit. */
        this.source = String(sourceCode == null ? '' : sourceCode).replace(/^\uFEFF/, '');
        this.target = normalizeTarget(options && options.target);
        this.options = normalizeObfuscationOptions(options);
        this.stats = {
            commentsRemoved: 0,
            identifiersRenamed: 0,
            numbersEncoded: 0,
            numbersSkipped: 0,
            stringsEncoded: 0,
            stringsSkipped: 0,
            unicodeStrings: 0,
            tokensSqueezed: 0,
            payloadBytes: 0,
            sourceBytes: 0,
            integrity: 0,
            virtualized: false,
            bytecodeBytes: 0,
            payloadChunks: 0,
            integrityChecks: 0,
            environmentGuard: false,
            sourceObfuscated: false,
            sourcePasses: 0,
            sourceFallback: false,
            sourceError: null,
            cffFunctions: 0,
            cffBlocks: 0,
            cffDecoys: 0,
            decoyBranches: 0,
            junkStatements: 0,
            junkLocals: 0,
            exprVmExprs: 0,
            exprVmInstrs: 0,
            cffSkipped: 0,
            vmBytes: 0,
            vmRenamed: 0,
            vmNumbersEncoded: 0,
            vmStringsEncoded: 0,
            vmCff: false,
            vmCffBlocks: 0,
            vmHardenMs: 0,
            vmBuildMs: 0,
            layers: 0
        };
    }

    /* Runs the enabled options over the source and records what each one did,
       so the UI can report real numbers rather than a promise. */
    prepareSource() {
        let text = this.source;
        let sourceObfuscated = false;

        /* Delta/mobile clients run the payload inside their own sandbox. Add
           the compatibility globals to the protected source, not to the
           loader line, so the link serves a payload that can run there. */
        if (this.target === 'auto' || this.target === 'mobile') {
            /* Keep a shebang or a Luau directive (--!strict/--!nocheck) on
               line one; both are only recognized in that position. */
            if (/^(?:#!|--!)/.test(text)) {
                const newline = text.indexOf('\n');
                text = newline === -1
                    ? text + '\n' + MOBILE_COMPAT_PRELUDE
                    : text.slice(0, newline + 1) + MOBILE_COMPAT_PRELUDE + text.slice(newline + 1);
            } else {
                text = MOBILE_COMPAT_PRELUDE + text;
            }
        }

        /* Deep source protection is used for Luau targets. It replaces the
           older scanner passes with an AST-based pipeline from the MIT
           lua-obfuscator package. If its parser cannot represent the script,
           the older passes below still run unchanged. */
        const luauTarget = this.target === 'auto' || this.target === 'mobile' || this.target === 'studio';
        if (this.options.deep && luauTarget) {
            const upstream = obfuscateWithUpstream(text, {
                dialect: 'luaU',
                rename: this.options.rename,
                constantArray: true,
                encryptStrings: this.options.encryptStrings,
                encodeNumbers: this.options.encodeNumbers,
                wrap: true,
                minify: this.options.minify
            });
            if (upstream.ok) {
                text = upstream.text;
                sourceObfuscated = true;
                this.stats.sourceObfuscated = true;
                this.stats.sourcePasses = upstream.steps.length;
            } else {
                this.stats.sourceFallback = true;
                this.stats.sourceError = upstream.error;
            }
        }

        if (!sourceObfuscated) {
            if (this.options.minify) {
                const result = minifySource(text);
                text = result.text;
                this.stats.commentsRemoved = result.commentsRemoved;
                this.stats.tokensSqueezed = result.tokensSqueezed || 0;
            }
            if (this.options.rename) {
                const result = renameIdentifiers(text);
                text = result.text;
                this.stats.identifiersRenamed = result.renamed.length;
            }
        }

        /* Junk locals and dead branches go in after the source pass and
           before CFF, so every later pass treats them as ordinary code. */
        if (this.options.junk) {
            const junked = injectJunk(text);
            text = junked.text;
            this.stats.junkStatements = junked.statements;
            this.stats.junkLocals = junked.locals;
        }

        /* CFF runs after the source pass so its dispatcher and decoy states
           are part of the protected source. */
        if (this.options.cff) {
            const result = controlFlowFlatten(text);
            text = result.text;
            this.stats.cffFunctions = result.functions;
            this.stats.cffBlocks = result.blocks;
            this.stats.cffDecoys = result.decoys || 0;
            this.stats.cffSkipped = result.skipped;
        }

        /* Opaque decoy branches. Every guard is always false, so the inserted
           blocks are dead at run time, but a reader has to evaluate each
           predicate before it can tell real code from noise. Luau targets
           only; the pass parses its own output and returns the input
           unchanged when that fails. */
        if (this.options.cff && luauTarget) {
            const hardened = controlFlowHarden(text);
            if (hardened.available) {
                text = hardened.text;
                this.stats.decoyBranches = hardened.branches;
            }
        }

        /* The deep path runs its number pass before CFF, so the dispatcher
           states and the decoy guards would stay as plain integers. Encode
           them too. */
        if (sourceObfuscated && this.options.encodeNumbers &&
            (this.stats.cffBlocks > 0 || this.stats.decoyBranches > 0)) {
            const result = encodeNumbers(text);
            text = result.text;
            this.stats.numbersEncoded += result.encoded;
            this.stats.numbersSkipped += result.skipped;
        }

        if (!sourceObfuscated) {
            /* Numbers run before the string pass so the string helper itself
               keeps its readable constants; the original source no longer has
               any. */
            if (this.options.encodeNumbers) {
                const result = encodeNumbers(text);
                text = result.text;
                this.stats.numbersEncoded = result.encoded;
                this.stats.numbersSkipped = result.skipped;
            }
            if (this.options.encryptStrings) {
                const result = encodeStrings(text);
                text = result.text;
                this.stats.stringsEncoded = result.encoded;
                this.stats.stringsSkipped = result.skipped;
                this.stats.unicodeStrings = result.unicodeStrings || 0;
            }
        }

        /* Expression virtualization runs last, after literals have already
           been rewritten, so the generated VM calls carry encoded operands. */
        if (this.options.exprVM) {
            const result = virtualizeExpressions(text);
            text = result.text;
            this.stats.exprVmExprs = result.expressions;
            this.stats.exprVmInstrs = result.instructions;
        }

        return text;
    }

    appliedOptions() {
        const applied = [];
        if (this.options.minify) applied.push('minify');
        if (this.options.rename) applied.push('rename');
        if (this.options.junk) applied.push('junk');
        if (this.options.exprVM) applied.push('exprVM');
        if (this.options.encodeNumbers) applied.push('encodeNumbers');
        if (this.options.encryptStrings) applied.push('encryptStrings');
        if (this.options.antiTamper) applied.push('antiTamper');
        if (this.stats.sourceObfuscated) applied.push('source');
        if (this.options.cff) applied.push('cff');
        if (this.stats.virtualized) applied.push('virtualize');
        return applied;
    }

    _randomId(length = 14) {
        const charSets = [
            "I1l0O_qwertyuiopasdfghjklzxcvbnm",
            "IIllIIllIIll",
            "_0x1a_0x2b_0x3c_0x4d"
        ];
        const chars = charSets[Math.floor(Math.random() * charSets.length)];
        let res = "";
        for (let i = 0; i < length; i++) {
            res += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return /^\d/.test(res) ? "_" + res : res;
    }

    _freshNames(count) {
        const used = new Set();
        const names = [];
        while (names.length < count) {
            const name = this._randomId(10);
            if (LUA_KEYWORDS.has(name) || used.has(name)) continue;
            used.add(name);
            names.push(name);
        }
        return names;
    }

    _generateOpCodes() {
        const pool = Array.from({ length: 50 }, (_, i) => (i + 1) * 17 + Math.floor(Math.random() * 9)).sort(() => Math.random() - 0.5);
        return {
            OP_GETGLOBAL: pool[0],
            OP_LOADK: pool[1],
            OP_CALL: pool[2],
            OP_RETURN: pool[3],
            OP_EXEC_CHUNK: pool[4]
        };
    }

    /* Env loggers win by replacing getfenv/loadstring/debug with Lua closures
       and then recording what the artifact does. Native runtime functions are
       C closures, so their source is [C]. Refuse to run when those primitives
       have been replaced; this gates both the source wrapper and the VM before
       any payload is decrypted or passed to a loader. */
    _environmentGuard() {
        /* Mobile executors commonly wrap loadstring/getfenv/debug for their own
           sandbox. Rejecting every wrapped primitive is a false positive on
           Delta and similar clients, so the mobile-safe path relies on the
           payload integrity checks instead. */
        if (!this.options.antiTamper || this.options.mobileSafe) return '';
        const [vNative, vDebug, vGetfenv, vLoadstring, vLoad, vInfo, vSource, vOk,
            vDebugWrapped, vGetWrapped, vLoadWrapped, vLoad2Wrapped] = this._freshNames(12);
        const err = 'E' + this._randomId(10);
        return `local ${vGetfenv} = getfenv
local ${vLoadstring} = loadstring
local ${vLoad} = load
local ${vDebug} = (type(debug) == "table" and (debug.info or debug.getinfo)) or nil
local function ${vNative}(_f)
    if type(_f) ~= "function" or type(${vDebug}) ~= "function" then return true end
    local ${vOk}, ${vInfo} = pcall(${vDebug}, _f, "s")
    if ${vOk} and type(${vInfo}) == "table" then ${vInfo} = ${vInfo}.source end
    if not ${vOk} or type(${vInfo}) ~= "string" then
        ${vOk}, ${vInfo} = pcall(${vDebug}, _f, "S")
        if ${vOk} and type(${vInfo}) == "table" then ${vInfo} = ${vInfo}.source end
    end
    if type(${vInfo}) ~= "string" then return true end
    local ${vSource} = string.gsub(${vInfo}, "^=", "")
    return ${vSource} == "[C]"
end
local ${vDebugWrapped} = type(${vDebug}) == "function" and not ${vNative}(${vDebug})
local ${vGetWrapped} = type(${vGetfenv}) == "function" and not ${vNative}(${vGetfenv})
local ${vLoadWrapped} = type(${vLoadstring}) == "function" and not ${vNative}(${vLoadstring})
local ${vLoad2Wrapped} = type(${vLoad}) == "function" and not ${vNative}(${vLoad})
if ${vDebugWrapped} and (${vGetWrapped} or ${vLoadWrapped} or ${vLoad2Wrapped}) then error("${err}") end
`;
    }

    /* Builds the delivered artifact. The payload is split into randomly sized
       chunks, each encrypted with its own RC4 stream and encoded with a
       per-build Base85 alphabet. The wrapper is rebuilt with fresh names and
       no stable comments or error markers, so a deobfuscator cannot key off
       the old Frostox/base64/xor signatures. */
    buildProtectedVM() {
        const prepared = this.prepareSource();
        /* Kept for the offline verifier: it is exactly what the wrapper must
           decode back out of the artifact. */
        this.lastPrepared = prepared;
        this.stats.sourceBytes = Buffer.byteLength(prepared, 'utf8');
        this.stats.virtualized = false;
        if (this.options.virtualize && FIU_SOURCE) {
            const artifact = this.buildBytecodeVM(prepared);
            if (artifact) return artifact;
        }
        return this._wrapProtected(prepared);
    }

    /* Hardens the embedded interpreter itself. Renames its locals, rewrites
       its numbers, encrypts its strings and optionally flattens its functions.
       Fiu is a substantial program; every candidate is compiled before it is
       used, and an unsafe transformation falls back to the previous stage (or
       the untouched interpreter) instead of shipping a VM that cannot load. */
    _hardenInterpreter() {
        if (!FIU_SOURCE) return FIU_SOURCE;
        const started = process.hrtime.bigint();
        const finishTiming = () => {
            this.stats.vmHardenMs = Math.round(Number(process.hrtime.bigint() - started) / 10000) / 100;
        };
        const applyLiterals = (input) => {
            const numbers = encodeNumbers(input);
            const strings = encodeStrings(numbers.text);
            return {
                text: strings.text,
                numbersEncoded: numbers.encoded,
                stringsEncoded: strings.encoded
            };
        };

        const minified = minifySource(FIU_SOURCE);
        const renamed = renameAllLocals(minified.text);
        const base = applyLiterals(renamed.text);
        /* A rare Fiu/Luau version may exceed a compiler limit after rewriting;
           keep the original interpreter available as a final fallback. */
        if (!compileLuauToBytecode(base.text)) {
            this.stats.vmBytes = Buffer.byteLength(FIU_SOURCE, 'utf8');
            finishTiming();
            return FIU_SOURCE;
        }

        let chosen = base;
        let cffUsed = false;
        let cffBlocks = 0;
        if (this.options.cff) {
            const flattened = controlFlowFlatten(renamed.text);
            if (flattened.text !== renamed.text) {
                const candidate = applyLiterals(flattened.text);
                if (compileLuauToBytecode(candidate.text)) {
                    chosen = candidate;
                    cffUsed = true;
                    cffBlocks = flattened.blocks;
                }
            }
        }

        this.stats.vmBytes = Buffer.byteLength(chosen.text, 'utf8');
        this.stats.vmRenamed = renamed.renamed.length;
        this.stats.vmNumbersEncoded = chosen.numbersEncoded;
        this.stats.vmStringsEncoded = chosen.stringsEncoded;
        this.stats.vmCff = cffUsed;
        this.stats.vmCffBlocks = cffBlocks;
        finishTiming();
        return chosen.text;
    }

    /* Compiles the prepared program to real Luau bytecode and embeds the Fiu
       interpreter. The user's source is never passed to loadstring; only the
       VM bootstrap is. The bytecode is encrypted and Base85-encoded inside
       the bootstrap, and Fiu executes it in the caller's environment. */
    buildBytecodeVM(prepared) {
        if (!FIU_SOURCE) return null;
        const buildStarted = process.hrtime.bigint();
        const bytecode = compileLuauToBytecode(prepared);
        if (!bytecode) return null;

        /* Even though the bytecode is encrypted, keep the same dual weighted
           checks the source wrapper uses. This catches a modified bytecode
           string before Fiu tries to interpret it. */
        let integrity = 0;
        let reverseIntegrity = 0;
        for (let i = 0; i < bytecode.length; i++) {
            integrity = (integrity + bytecode[i] * (i + 1)) % INTEGRITY_MODULUS;
            reverseIntegrity = (reverseIntegrity + bytecode[i] * (bytecode.length - i)) % INTEGRITY_MODULUS2;
        }
        this.stats.integrity = integrity;
        this.stats.reverseIntegrity = reverseIntegrity;
        const luaNumber = (value) => {
            const left = crypto.randomInt(0, value + 1);
            return '(' + left + '+' + (value - left) + ')';
        };
        const integrityGuard = this.options.antiTamper ? `local _a, _b = 0, 0
for _m = 1, #bytecode do
    local _c = string.byte(bytecode, _m)
    _a = (_a + _c * _m) % ${INTEGRITY_MODULUS}
    _b = (_b + _c * (#bytecode - _m + 1)) % ${INTEGRITY_MODULUS2}
end
if _a ~= ${luaNumber(integrity)} or _b ~= ${luaNumber(reverseIntegrity)} then error("VM integrity") end
` : '';

        const alphabet = shuffleAlphabet();
        const seed = crypto.randomInt(1, 65536);
        const encoded = base85EncodeBytes(rc4Crypt(bytecode, seedKeyBytes(seed)), alphabet);
        const [vAlpha, vMap, vBxor, vDec] = this._freshNames(4);
        const [vRawEnv, vVmEnv, vCopyOk, vKey, vValue] = this._freshNames(5);
        const licenseComment = String(FIU_LICENSE || '')
            .replace(/\r\n?/g, '\n')
            .split('\n')
            .map((line) => '-- ' + line)
            .join('\n');

        let hardenedFiu = this._hardenInterpreter();
        /* The stock Fiu API name is a signature. Rename the single exported
           entry point the bootstrap uses, and give the interpreter local a
           fresh name too. The rest of the table is never reached by the
           generated artifact. */
        const freshFiuNames = this._freshNames(3);
        const vFiu = freshFiuNames[0];
        let fiuApiName = 'luau_load';
        /* The interpreter returns a public API table with several named
           exports. The artifact only needs the load entry point, so collapse
           the table to one randomized key and rename that local function. */
        const exportTable = /\breturn\{([^{}]*)\}\s*$/.exec(hardenedFiu);
        const loadExport = exportTable
            ? /(?:^|[,;])\s*luau_load\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?=[,;]|$)/.exec(exportTable[1])
            : null;
        if (exportTable && loadExport) {
            fiuApiName = freshFiuNames[1];
            const apiLocal = freshFiuNames[2];
            hardenedFiu = hardenedFiu.slice(0, exportTable.index)
                + `return{${fiuApiName}=${apiLocal}}`;
            hardenedFiu = hardenedFiu.replace(new RegExp(`\\b${loadExport[1]}\\b`, 'g'), apiLocal);
        } else {
            /* Conservative fallback for a differently formatted Fiu build. */
            const apiKey = /([\{,]\s*)luau_load\s*=/;
            if (apiKey.test(hardenedFiu)) {
                fiuApiName = freshFiuNames[1];
                hardenedFiu = hardenedFiu.replace(apiKey, (_, prefix) => `${prefix}${fiuApiName} =`);
                hardenedFiu = hardenedFiu.replace(/\bluau_load\b/g, freshFiuNames[2]);
            }
        }
        const artifact = `${licenseComment}
local ${vFiu} = (function()
${hardenedFiu}
end)()
local ${vAlpha} = "${alphabet}"
local ${vMap} = {}
for _i = 1, #${vAlpha} do ${vMap}[string.byte(${vAlpha}, _i)] = _i - 1 end
local ${vBxor} = (type(bit32) == "table" and bit32.bxor) or (type(bit) == "table" and bit.bxor) or function(_a, _b)
    local _r, _p = 0, 1
    while _a > 0 or _b > 0 do
        local _x, _y = _a % 2, _b % 2
        if _x ~= _y then _r = _r + _p end
        _a, _b, _p = math.floor((_a - _x) / 2), math.floor((_b - _y) / 2), _p * 2
    end
    return _r
end
local function ${vDec}(_p, _s, _l)
    local _seed = _s
    local _kb = {}
    for _i = 1, 8 do
        _seed = (_seed * 25173 + 13849) % 65536
        _kb[_i] = string.char(math.floor(_seed / 256) % 256)
    end
    local _key = table.concat(_kb)
    local _st = {}
    for _i = 0, 255 do _st[_i] = _i end
    local _j = 0
    for _i = 0, 255 do
        _j = (_j + _st[_i] + string.byte(_key, _i % #_key + 1)) % 256
        _st[_i], _st[_j] = _st[_j], _st[_i]
    end
    local _x, _y = 0, 0
    local _n = 0
    local _out = {}
    for _q in string.gmatch(_p, ".....") do
        local _v = 0
        for _r = 1, 5 do _v = _v * 85 + ${vMap}[string.byte(_q, _r)] end
        for _r = 1, 4 do
            if _n < _l then
                local _z = math.floor(_v / 16777216) % 256
                if _r == 2 then _z = math.floor(_v / 65536) % 256
                elseif _r == 3 then _z = math.floor(_v / 256) % 256
                elseif _r == 4 then _z = _v % 256 end
                _x = (_x + 1) % 256
                _y = (_y + _st[_x]) % 256
                _st[_x], _st[_y] = _st[_y], _st[_x]
                _out[#_out + 1] = string.char(${vBxor}(_z, _st[(_st[_x] + _st[_y]) % 256]))
                _n = _n + 1
            end
        end
    end
    return table.concat(_out)
end
local bytecode = ${vDec}("${encoded}", ${seed}, ${bytecode.length})
${integrityGuard}local ${vRawEnv} = (getfenv and getfenv(1)) or (type(getgenv) == "function" and getgenv()) or _G
local ${vVmEnv} = {}
local ${vCopyOk} = pcall(function()
    for ${vKey}, ${vValue} in next, ${vRawEnv} do ${vVmEnv}[${vKey}] = ${vValue} end
end)
if not ${vCopyOk} then ${vVmEnv} = ${vRawEnv} end
if type(${vRawEnv}) == "table" and type(setmetatable) == "function" then
    setmetatable(${vVmEnv}, {__index = function(_, _k)
        local _v = ${vRawEnv}[_k]
        if _v ~= nil then return _v end
        if type(_G) == "table" then return _G[_k] end
    end})
end
local fn = select(1, ${vFiu}.${fiuApiName}(bytecode, ${vVmEnv}))
if type(fn) ~= "function" then error("VM init failed") end
return fn(...)
`;

        this.stats.virtualized = true;
        this.stats.bytecodeBytes = bytecode.length;
        this.stats.payloadBytes = encoded.length;
        this.stats.payloadChunks = 1;
        this.stats.integrityChecks = this.options.antiTamper ? 2 : 0;
        /* The VM does not use a loader and runs guest code in a private
           environment, so it must not reject benign executor wrappers. */
        this.stats.environmentGuard = false;
        this.stats.layers = 2;
        this.stats.vmBuildMs = Math.round(Number(process.hrtime.bigint() - buildStarted) / 10000) / 100;
        return artifact;
    }

    _wrapProtected(source) {
        const srcBytes = Buffer.from(source, 'utf8');

        /* Two independent checks: a forward weighted sum and a reverse
           weighted sum. Both stay in integer range on a 32-bit runtime. */
        let integrity = 0;
        let reverseIntegrity = 0;
        for (let i = 0; i < srcBytes.length; i++) {
            integrity = (integrity + srcBytes[i] * (i + 1)) % INTEGRITY_MODULUS;
            reverseIntegrity = (reverseIntegrity + srcBytes[i] * (srcBytes.length - i)) % INTEGRITY_MODULUS2;
        }
        this.stats.integrity = integrity;
        this.stats.reverseIntegrity = reverseIntegrity;
        this.stats.sourceBytes = srcBytes.length;
        this.stats.integrityChecks = this.options.antiTamper ? 2 : 0;
        this.stats.environmentGuard = Boolean(this.options.antiTamper) && !this.options.mobileSafe;

        const alphabet = shuffleAlphabet();
        const chunkCount = srcBytes.length === 0
            ? 1
            : Math.max(2, Math.min(6, Math.ceil(srcBytes.length / 4096)));
        const cuts = [0];
        for (let i = 1; i < chunkCount; i++) {
            const min = cuts[i - 1] + 1;
            const max = srcBytes.length - (chunkCount - i);
            cuts.push(min > max ? cuts[i - 1] : crypto.randomInt(min, max + 1));
        }
        cuts.push(srcBytes.length);

        const chunks = [];
        for (let i = 0; i < chunkCount; i++) {
            const slice = srcBytes.subarray(cuts[i], cuts[i + 1]);
            const seed = crypto.randomInt(1, 65536);
            const encrypted = rc4Crypt(slice, seedKeyBytes(seed));
            chunks.push({
                index: i + 1,
                length: slice.length,
                seed,
                data: base85EncodeBytes(encrypted, alphabet)
            });
        }
        this.stats.payloadBytes = chunks.reduce((sum, chunk) => sum + chunk.data.length, 0);
        this.stats.payloadChunks = chunks.length;

        /* Store the chunks out of order; the runtime restores them by index. */
        const stored = chunks.slice();
        for (let i = stored.length - 1; i > 0; i--) {
            const j = crypto.randomInt(0, i + 1);
            [stored[i], stored[j]] = [stored[j], stored[i]];
        }
        const chunkLines = stored.map((chunk) =>
            `        {${chunk.index},${chunk.length},${chunk.seed},"${chunk.data}"}`
        ).join(',\n');

        const op = this._generateOpCodes();
        const names = this._freshNames(14);
        const [vVm, vAlpha, vMap, vBxor, vDec, vText, vChunks, vParts, vInstr, vPc, vLoader, vOk, vChunk, vErr] = names;

        /* Splitting a plain constant into two random addends costs a
           deobfuscator a little work and costs the runtime one addition. */
        const luaNumber = (value) => {
            const left = crypto.randomInt(0, value + 1);
            return '(' + left + '+' + (value - left) + ')';
        };
        const errLength = 'E' + this._randomId(10);
        const errIntegrity = 'E' + this._randomId(10);
        const errLoader = 'E' + this._randomId(10);
        const errFault = 'E' + this._randomId(10);

        const integrityCheck = this.options.antiTamper ? `    local _a, _b = 0, 0
    for _m = 1, #${vText} do
        local _c = string.byte(${vText}, _m)
        _a = (_a + _c * _m) % ${INTEGRITY_MODULUS}
        _b = (_b + _c * (#${vText} - _m + 1)) % ${INTEGRITY_MODULUS2}
    end
    if _a ~= ${luaNumber(integrity)} or _b ~= ${luaNumber(reverseIntegrity)} then
        error("${errIntegrity}")
    end
` : '';

        return `${this._environmentGuard()}local function ${vVm}(...)
    local ${vBxor} = (type(bit32) == "table" and bit32.bxor) or (type(bit) == "table" and bit.bxor) or function(_a, _b)
        local _r, _p = 0, 1
        while _a > 0 or _b > 0 do
            local _x, _y = _a % 2, _b % 2
            if _x ~= _y then _r = _r + _p end
            _a, _b, _p = math.floor((_a - _x) / 2), math.floor((_b - _y) / 2), _p * 2
        end
        return _r
    end
    local ${vAlpha} = "${alphabet}"
    local ${vMap} = {}
    for _i = 1, #${vAlpha} do ${vMap}[string.byte(${vAlpha}, _i)] = _i - 1 end
    local function ${vDec}(_p, _l, _s)
        local _seed = _s
        local _kb = {}
        for _i = 1, 8 do
            _seed = (_seed * 25173 + 13849) % 65536
            _kb[_i] = string.char(math.floor(_seed / 256) % 256)
        end
        local _key = table.concat(_kb)
        local _st = {}
        for _i = 0, 255 do _st[_i] = _i end
        local _j = 0
        for _i = 0, 255 do
            _j = (_j + _st[_i] + string.byte(_key, _i % #_key + 1)) % 256
            _st[_i], _st[_j] = _st[_j], _st[_i]
        end
        local _x, _y = 0, 0
        local _n = 0
        local _out = {}
        for _q in string.gmatch(_p, ".....") do
            local _v = 0
            for _r = 1, 5 do _v = _v * 85 + ${vMap}[string.byte(_q, _r)] end
            for _r = 1, 4 do
                if _n < _l then
                    local _z = math.floor(_v / 16777216) % 256
                    if _r == 2 then _z = math.floor(_v / 65536) % 256
                    elseif _r == 3 then _z = math.floor(_v / 256) % 256
                    elseif _r == 4 then _z = _v % 256 end
                    _x = (_x + 1) % 256
                    _y = (_y + _st[_x]) % 256
                    _st[_x], _st[_y] = _st[_y], _st[_x]
                    _out[#_out + 1] = string.char(${vBxor}(_z, _st[(_st[_x] + _st[_y]) % 256]))
                    _n = _n + 1
                end
            end
        end
        return table.concat(_out)
    end
    local ${vChunks} = {
${chunkLines}
    }
    local ${vParts} = {}
    for _i = 1, #${vChunks} do
        local _c = ${vChunks}[_i]
        ${vParts}[_c[1]] = ${vDec}(_c[4], _c[2], _c[3])
    end
    local ${vText} = table.concat(${vParts})
    if #${vText} ~= ${luaNumber(srcBytes.length)} then
        error("${errLength}")
    end
${integrityCheck}    if string.sub(${vText}, 1, 1) == "#" then
        local _nl = string.find(${vText}, string.char(10), 1, true)
        ${vText} = _nl and string.sub(${vText}, _nl + 1) or ""
    end
    local ${vInstr} = {
        {${op.OP_EXEC_CHUNK}, 1}
    }
    local ${vPc} = 1
    while ${vPc} <= #${vInstr} do
        if ${vInstr}[${vPc}][1] == ${op.OP_EXEC_CHUNK} then
            local ${vLoader} = loadstring or load
            if not ${vLoader} and type(getgenv) == "function" then
                local _g = getgenv()
                if type(_g) == "table" then ${vLoader} = _g.loadstring or _g.load end
            end
            if not ${vLoader} and type(debug) == "table" then
                ${vLoader} = debug.loadstring
            end
            if not ${vLoader} then error("${errLoader}") end
            local ${vOk}, ${vChunk}, ${vErr} = pcall(${vLoader}, ${vText})
            if not ${vOk} then error(tostring(${vChunk})) end
            if type(${vChunk}) ~= "function" then
                error(tostring(${vErr} or "${errFault}"))
            end
            return ${vChunk}(...)
        end
        ${vPc} = ${vPc} + 1
    end
end
return ${vVm}(...)        `;
    }
}


// --- Discord OAuth2 Configuration ---
// Values are read once per cold start. Dashboard env vars are routinely pasted
// with stray quotes or trailing newlines, and both make Discord reject the
// token exchange with a bare {"error":"invalid_client"}, so normalise them here.
function envValue(name) {
    const raw = process.env[name];
    if (typeof raw !== 'string') return '';
    return raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

const CLIENT_ID = envValue('DISCORD_CLIENT_ID');
const CLIENT_SECRET_RAW = process.env.DISCORD_CLIENT_SECRET;
const CLIENT_SECRET = envValue('DISCORD_CLIENT_SECRET');
const DISCORD_REDIRECT_URI = envValue('DISCORD_REDIRECT_URI');

const DISCORD_CLIENT_ID_VALID = /^\d{17,20}$/.test(CLIENT_ID);
const DISCORD_SECRET_SANITIZED =
    typeof CLIENT_SECRET_RAW === 'string' && CLIENT_SECRET_RAW !== CLIENT_SECRET;
// A real OAuth2 client secret is 32 characters of [A-Za-z0-9_-]. The Client
// Public Key is 64 hex characters and a Bot Token contains dots; both are
// commonly pasted by mistake and both produce "invalid_client".
const DISCORD_SECRET_LOOKS_LIKE_PUBLIC_KEY = /^[0-9a-fA-F]{64}$/.test(CLIENT_SECRET);
const DISCORD_SECRET_LOOKS_LIKE_BOT_TOKEN = /^[\w-]+\.[\w-]{6}\.[\w-]{27,}$/.test(CLIENT_SECRET);
const DISCORD_CREDENTIALS_OK =
    DISCORD_CLIENT_ID_VALID && CLIENT_SECRET.length > 0 &&
    !DISCORD_SECRET_LOOKS_LIKE_PUBLIC_KEY && !DISCORD_SECRET_LOOKS_LIKE_BOT_TOKEN;

// --- GitHub OAuth2 Configuration ---
// A GitHub OAuth App has a 20-character client ID and a 40-character client
// secret. GITHUB_TOKEN is separate: it only backs the optional gist storage.
const GH_CLIENT_ID = envValue('GITHUB_CLIENT_ID');
const GH_CLIENT_SECRET = envValue('GITHUB_CLIENT_SECRET');
const GITHUB_REDIRECT_URI = envValue('GITHUB_REDIRECT_URI');
const GITHUB_CREDENTIALS_OK = GH_CLIENT_ID.length > 0 && GH_CLIENT_SECRET.length > 0;

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function buildRedirectUri(req, pathname) {
    const route = pathname || '/auth/discord/callback';
    if (route === '/auth/discord/callback' && DISCORD_REDIRECT_URI) return DISCORD_REDIRECT_URI;
    if (route === '/auth/github/callback' && GITHUB_REDIRECT_URI) return GITHUB_REDIRECT_URI;
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
        .split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || '')
        .split(',')[0].trim();
    return `${proto}://${host}${route}`;
}

function sendAuthErrorPage(res, status, title, message, hints) {
    const hintsHtml = (hints || [])
        .filter(Boolean)
        .map((hint) => `<li>${escapeHtml(hint)}</li>`)
        .join('');
    res.status(status);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Frostox // Sign-in Failed</title>
    <style>
        body { background: #0a0a0c; color: #f4f4f5; font-family: ui-monospace, Menlo, Consolas, monospace; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
        .box { border: 1px solid #2a2a30; background: #121216; padding: 28px 32px; border-radius: 12px; max-width: 720px; line-height: 1.6; }
        h1 { font-size: 1.1rem; margin: 0 0 12px; letter-spacing: 0.04em; color: #ff8a65; }
        p { margin: 0 0 14px; color: #d4d4d8; }
        code { background: #1c1c22; padding: 2px 6px; border-radius: 5px; color: #ffd479; }
        ul { margin: 0 0 18px; padding-left: 20px; color: #b8b8c0; }
        li { margin-bottom: 8px; }
        a { display: inline-block; margin-top: 6px; color: #0a0a0c; background: #f4f4f5; padding: 9px 18px; border-radius: 8px; text-decoration: none; font-weight: 600; }
    </style>
</head>
<body>
    <div class="box">
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(message)}</p>
        ${hintsHtml ? `<ul>${hintsHtml}</ul>` : ''}
        <a href="/">Back to Frostox</a>
    </div>
</body>
</html>`);
}

function discordConfigHints() {
    const hints = [];
    if (!DISCORD_CLIENT_ID_VALID) {
        hints.push('DISCORD_CLIENT_ID is missing or not a Discord application ID. Set it to the Application ID from the Discord Developer Portal.');
    }
    if (!CLIENT_SECRET) {
        hints.push('DISCORD_CLIENT_SECRET is missing. Set it to the OAuth2 Client Secret from the Discord Developer Portal.');
    }
    if (DISCORD_SECRET_LOOKS_LIKE_PUBLIC_KEY) {
        hints.push('DISCORD_CLIENT_SECRET looks like the Client Public Key (64 hex characters). Use the OAuth2 Client Secret instead.');
    }
    if (DISCORD_SECRET_LOOKS_LIKE_BOT_TOKEN) {
        hints.push('DISCORD_CLIENT_SECRET looks like a Bot Token. Use the OAuth2 Client Secret instead.');
    }
    hints.push('After changing the variable, redeploy so the new value is picked up.');
    return hints;
}

function githubConfigHints() {
    const hints = [];
    if (!GH_CLIENT_ID) {
        hints.push('GITHUB_CLIENT_ID is missing. Set it to the Client ID of a GitHub OAuth App.');
    }
    if (!GH_CLIENT_SECRET) {
        hints.push('GITHUB_CLIENT_SECRET is missing. Generate a Client Secret for the same OAuth App and set it.');
    }
    hints.push('In the GitHub OAuth App, set the callback URL to <site>/auth/github/callback.');
    hints.push('After changing the variable, redeploy so the new value is picked up.');
    return hints;
}

app.disable('x-powered-by');
app.set('trust proxy', 1);

const IS_PRODUCTION = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

/* cookie-session keeps the signed session in the cookie, so a serverless
   deployment does not lose logins when a request lands on another instance.
   SESSION_SECRET is preferred; the Discord client secret is a stable fallback
   so existing deployments do not silently log everyone out on every cold start. */
function sessionKeys() {
    const configured = envValue('SESSION_SECRET');
    if (configured) {
        if (configured.length < 32) {
            console.warn('[security] SESSION_SECRET is shorter than 32 characters.');
        }
        return [configured];
    }
    if (CLIENT_SECRET) {
        return [crypto.createHash('sha256')
            .update(`frostox-session:${CLIENT_SECRET}`)
            .digest('hex')];
    }
    console.error('[security] SESSION_SECRET is not set; using an ephemeral key. Logins will not survive a restart.');
    return [crypto.randomBytes(32).toString('hex')];
}

/* Baseline browser hardening. The site has inline scripts and styles, so the
   policy allows inline code but still blocks external scripts, framing,
   plugins, base-tag hijacking and cross-origin form posts. */
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('Content-Security-Policy', [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: https://cdn.discordapp.com https://avatars.githubusercontent.com",
        "connect-src 'self'",
        "frame-src 'none'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'"
    ].join('; '));
    if (IS_PRODUCTION) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

app.use(express.json({ limit: '10mb' }));

app.use(session({
    name: 'frostox_session',
    keys: sessionKeys(),
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    secure: IS_PRODUCTION,
    sameSite: 'lax',
    signed: true,
    overwrite: true
}));

app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
});

// --- MIDDLEWARE ---

function apiKeyMatches(candidate, stored) {
    const supplied = Buffer.from(String(candidate || ''));
    const expected = Buffer.from(String(stored || ''));
    return supplied.length > 0
        && supplied.length === expected.length
        && crypto.timingSafeEqual(supplied, expected);
}

function requireOwner(req, res, next) {
    /* Only a verified Discord session may administer keys. Header identity and
       API keys are deliberately not accepted here: both are client-controlled
       and previously let any caller reach the owner endpoints. */
    if (req.session && req.session.user && OWNER_DISCORD_IDS.has(req.session.user.id)) {
        return next();
    }
    return res.status(403).json({ success: false, error: 'Forbidden: Owner access required.' });
}

async function getAuthUser(req) {
    if (req.session && req.session.user && req.session.user.id) {
        return req.session.user;
    }

    const apiKey = req.get('x-api-key');
    if (apiKey) {
        const keys = await loadKeys();
        const foundKey = keys.find(k => apiKeyMatches(apiKey, k.key));
        if (foundKey) {
            return {
                id: 'key_' + foundKey.username,
                username: foundKey.username,
                isApiKeyUser: true
            };
        }
    }
    return null;
}

// --- STATIC FILES & ROOT ROUTE ---

app.get(['/', '/index.html'], (req, res) => {
    const indexPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
    }
    res.setHeader('Content-Type', 'text/html');
    return res.send('<h1>Frostox Engine Active</h1>');
});

const publicPath = path.join(__dirname, 'public');
if (fs.existsSync(publicPath)) {
    app.use(express.static(publicPath));
}
// NOTE: never add express.static(__dirname) here. __dirname contains server.js
// and keys.json, so mounting it publishes the API-key store and the server
// source to anyone. index.html is served explicitly by the '/' route above, and
// only the dedicated ./public directory is exposed as static content.

// --- STORAGE STATUS ---

app.get('/api/storage', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const backend = storageBackend();
    let vaultCount = null;
    try {
        vaultCount = (await loadVault()).length;
    } catch (e) {
        vaultCount = null;
    }
    res.json({
        backend,
        persistent: backend !== 'memory',
        vaultCount
    });
});

// --- AUTHENTICATION ROUTES ---

// Non-secret view of the OAuth configuration, for debugging a failed login.
app.get('/api/auth/diagnostics', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        ready: DISCORD_CREDENTIALS_OK,
        clientIdPresent: Boolean(CLIENT_ID),
        clientIdLooksValid: DISCORD_CLIENT_ID_VALID,
        clientSecretPresent: Boolean(CLIENT_SECRET),
        clientSecretWasSanitized: DISCORD_SECRET_SANITIZED,
        clientSecretLength: CLIENT_SECRET.length,
        clientSecretLooksLikePublicKey: DISCORD_SECRET_LOOKS_LIKE_PUBLIC_KEY,
        clientSecretLooksLikeBotToken: DISCORD_SECRET_LOOKS_LIKE_BOT_TOKEN,
        redirectUri: buildRedirectUri(req),
        githubReady: GITHUB_CREDENTIALS_OK,
        githubClientIdPresent: Boolean(GH_CLIENT_ID),
        githubClientSecretPresent: Boolean(GH_CLIENT_SECRET),
        githubRedirectUri: buildRedirectUri(req, '/auth/github/callback')
    });
});

app.get('/auth/discord', (req, res) => {
    if (!DISCORD_CREDENTIALS_OK) {
        return sendAuthErrorPage(
            res,
            500,
            'Discord login is not configured',
            'This deployment is missing usable Discord OAuth credentials, so the login cannot start.',
            discordConfigHints()
        );
    }

    const redirectUri = buildRedirectUri(req);
    const state = crypto.randomBytes(24).toString('hex');
    req.session.oauthState = state;
    const discordAuthUrl = `https://discord.com/api/oauth2/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=identify&state=${state}`;
    res.redirect(discordAuthUrl);
});

app.get('/auth/discord/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    const oauthErrorDescription =
        typeof req.query.error_description === 'string' ? req.query.error_description : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const expectedState = req.session && req.session.oauthState;
    if (req.session) delete req.session.oauthState;

    if (oauthError) {
        return sendAuthErrorPage(
            res,
            400,
            'Discord rejected the login',
            `${oauthError}${oauthErrorDescription ? ': ' + oauthErrorDescription : ''}`,
            ['Start the login again from the Frostox homepage.']
        );
    }

    if (!DISCORD_CREDENTIALS_OK) {
        return sendAuthErrorPage(
            res,
            500,
            'Discord login is not configured',
            'This deployment is missing usable Discord OAuth credentials, so the authorization code cannot be exchanged.',
            discordConfigHints()
        );
    }

    if (!code) {
        return sendAuthErrorPage(
            res,
            400,
            'No code provided from Discord',
            'Discord did not return an authorization code.',
            ['Start the login again from the Frostox homepage.']
        );
    }

    if (!expectedState || state.length !== expectedState.length ||
        !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState))) {
        return sendAuthErrorPage(
            res,
            400,
            'Discord login could not be verified',
            'The login response did not match the browser session that started it.',
            ['Start the login again from the Frostox homepage.', 'Make sure cookies are allowed for this site.']
        );
    }

    const redirectUri = buildRedirectUri(req);

    try {
        const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: CLIENT_ID,
                client_secret: CLIENT_SECRET,
                grant_type: 'authorization_code',
                code: code,
                redirect_uri: redirectUri,
            }),
        });

        let tokenData = {};
        try {
            tokenData = await tokenResponse.json();
        } catch (parseError) {
            tokenData = {};
        }

        if (!tokenResponse.ok || !tokenData.access_token) {
            const discordError = tokenData.error || `http_${tokenResponse.status}`;
            console.error('[discord-oauth] token exchange failed', {
                status: tokenResponse.status,
                discordError,
                redirectUri,
                clientIdPresent: Boolean(CLIENT_ID),
                clientSecretPresent: Boolean(CLIENT_SECRET),
                clientSecretWasSanitized: DISCORD_SECRET_SANITIZED,
                clientSecretLooksLikePublicKey: DISCORD_SECRET_LOOKS_LIKE_PUBLIC_KEY,
                clientSecretLooksLikeBotToken: DISCORD_SECRET_LOOKS_LIKE_BOT_TOKEN
            });

            const hints = [];
            if (discordError === 'invalid_client') {
                hints.push(`Discord did not accept the credentials for client ID ${CLIENT_ID}.`);
                hints.push('The OAuth2 Client Secret in this deployment does not match that application, or it was reset in the Discord Developer Portal.');
                hints.push('Fix it in Discord Developer Portal > your app > OAuth2 > Reset Secret, then update the DISCORD_CLIENT_SECRET environment variable and redeploy.');
            } else if (discordError === 'invalid_grant') {
                hints.push('The authorization code was already used or has expired. Start the login again.');
                hints.push(`The redirect URI sent was ${redirectUri}. It must match the one registered in the Discord Developer Portal exactly.`);
            } else {
                hints.push(`The redirect URI sent was ${redirectUri}. It must match the one registered in the Discord Developer Portal exactly.`);
            }

            return sendAuthErrorPage(
                res,
                400,
                'Failed to obtain access token from Discord',
                JSON.stringify(tokenData),
                hints
            );
        }

        const userResponse = await fetch('https://discord.com/api/users/@me', {
            headers: { authorization: `${tokenData.token_type || 'Bearer'} ${tokenData.access_token}` },
        });

        const userData = await userResponse.json();

        if (!userResponse.ok || !userData.id) {
            console.error('[discord-oauth] user lookup failed', {
                status: userResponse.status,
                error: userData && userData.error
            });
            return sendAuthErrorPage(
                res,
                502,
                'Discord did not return your profile',
                JSON.stringify(userData),
                ['Try signing in again in a moment.']
            );
        }

        req.session.user = {
            id: userData.id,
            username: userData.username,
            type: 'discord',
            avatar: userData.avatar 
                ? `https://cdn.discordapp.com/avatars/${userData.id}/${userData.avatar}.png`
                : 'https://cdn.discordapp.com/embed/avatars/0.png'
        };

        res.redirect('/');
    } catch (error) {
        console.error('Auth Error:', error);
        return sendAuthErrorPage(
            res,
            500,
            'Internal Authentication Error',
            'The server could not reach Discord to finish the login.',
            ['Try signing in again in a moment.']
        );
    }
});

/* GitHub OAuth2, same shape as the Discord flow: a state value in the signed
   session, a code exchange, then one profile lookup. Only the public profile
   (id, login, avatar) is stored, so no email or repo scope is requested. */
app.get('/auth/github', (req, res) => {
    if (!GITHUB_CREDENTIALS_OK) {
        return sendAuthErrorPage(
            res,
            500,
            'GitHub login is not configured',
            'This deployment is missing usable GitHub OAuth credentials, so the login cannot start.',
            githubConfigHints()
        );
    }

    const redirectUri = buildRedirectUri(req, '/auth/github/callback');
    const state = crypto.randomBytes(24).toString('hex');
    req.session.oauthGithubState = state;
    const githubAuthUrl = 'https://github.com/login/oauth/authorize'
        + `?client_id=${encodeURIComponent(GH_CLIENT_ID)}`
        + `&redirect_uri=${encodeURIComponent(redirectUri)}`
        + `&scope=${encodeURIComponent('read:user')}&state=${state}`;
    res.redirect(githubAuthUrl);
});

app.get('/auth/github/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    const oauthErrorDescription =
        typeof req.query.error_description === 'string' ? req.query.error_description : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const expectedState = req.session && req.session.oauthGithubState;
    if (req.session) delete req.session.oauthGithubState;

    if (oauthError) {
        return sendAuthErrorPage(
            res,
            400,
            'GitHub rejected the login',
            `${oauthError}${oauthErrorDescription ? ': ' + oauthErrorDescription : ''}`,
            ['Start the login again from the Frostox homepage.']
        );
    }

    if (!GITHUB_CREDENTIALS_OK) {
        return sendAuthErrorPage(
            res,
            500,
            'GitHub login is not configured',
            'This deployment is missing usable GitHub OAuth credentials, so the authorization code cannot be exchanged.',
            githubConfigHints()
        );
    }

    if (!code) {
        return sendAuthErrorPage(
            res,
            400,
            'No code provided from GitHub',
            'GitHub did not return an authorization code.',
            ['Start the login again from the Frostox homepage.']
        );
    }

    if (!expectedState || state.length !== expectedState.length ||
        !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState))) {
        return sendAuthErrorPage(
            res,
            400,
            'GitHub login could not be verified',
            'The login response did not match the browser session that started it.',
            ['Start the login again from the Frostox homepage.', 'Make sure cookies are allowed for this site.']
        );
    }

    try {
        const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                client_id: GH_CLIENT_ID,
                client_secret: GH_CLIENT_SECRET,
                code: code,
                redirect_uri: buildRedirectUri(req, '/auth/github/callback'),
            }),
        });

        let tokenData = {};
        try {
            tokenData = await tokenResponse.json();
        } catch (parseError) {
            tokenData = {};
        }

        if (!tokenResponse.ok || !tokenData.access_token) {
            const githubError = tokenData.error || `http_${tokenResponse.status}`;
            console.error('[github-oauth] token exchange failed', {
                status: tokenResponse.status,
                githubError,
                redirectUri: buildRedirectUri(req, '/auth/github/callback'),
                clientIdPresent: Boolean(GH_CLIENT_ID),
                clientSecretPresent: Boolean(GH_CLIENT_SECRET)
            });
            return sendAuthErrorPage(
                res,
                400,
                'Failed to obtain access token from GitHub',
                tokenData.error_description || JSON.stringify(tokenData),
                ['The Client Secret in this deployment does not match the OAuth App, or the callback URL differs.',
                 'Check the OAuth App callback URL and the GITHUB_CLIENT_SECRET variable, then redeploy.']
            );
        }

        const userResponse = await fetch('https://api.github.com/user', {
            headers: {
                Authorization: `${tokenData.token_type || 'Bearer'} ${tokenData.access_token}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'Frostox-Obfuscator'
            },
        });

        let userData = {};
        try {
            userData = await userResponse.json();
        } catch (parseError) {
            userData = {};
        }

        if (!userResponse.ok || !userData.id) {
            console.error('[github-oauth] user lookup failed', {
                status: userResponse.status,
                error: userData && userData.message
            });
            return sendAuthErrorPage(
                res,
                502,
                'GitHub did not return your profile',
                userData.message || 'The profile call failed.',
                ['Try signing in again in a moment.']
            );
        }

        const avatar = typeof userData.avatar_url === 'string'
            && /^https:\/\/avatars\.githubusercontent\.com\//.test(userData.avatar_url)
            ? userData.avatar_url
            : '';

        req.session.user = {
            id: `gh_${userData.id}`,
            username: userData.login || userData.name || 'GitHub User',
            type: 'github',
            avatar
        };

        res.redirect('/');
    } catch (error) {
        console.error('GitHub auth error:', error);
        return sendAuthErrorPage(
            res,
            500,
            'Internal Authentication Error',
            'The server could not reach GitHub to finish the login.',
            ['Try signing in again in a moment.']
        );
    }
});

app.get('/auth/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
});

app.get('/api/me', (req, res) => {
    if (req.session && req.session.user) {
        return res.json({
            authenticated: true,
            user: req.session.user,
            isOwner: OWNER_DISCORD_IDS.has(req.session.user.id)
        });
    }
    return res.json({ authenticated: false, isOwner: false });
});

// --- OWNER ADMIN & API KEY MANAGEMENT ENDPOINTS ---

app.post('/api/admin/generate-key', requireOwner, async (req, res) => {
    const rawUsername = req.body && typeof req.body.username === 'string' ? req.body.username : '';
    const username = rawUsername.trim().slice(0, 40) || 'Client_User';
    const keys = await loadKeys();
    
    const newApiKey = "frostox_key_" + crypto.randomBytes(16).toString('hex');
    const keyData = { key: newApiKey, username: username, createdAt: new Date().toISOString() };
    
    keys.push(keyData);
    try {
        const saved = await saveKeys(keys);
        return res.json({ success: true, apiKey: newApiKey, persisted: saved.persisted, backend: saved.backend });
    } catch (err) {
        console.error('Key save error:', err);
        return res.status(500).json({ success: false, error: 'Could not persist the new key: ' + err.message });
    }
});

app.get('/api/admin/keys', requireOwner, async (req, res) => {
    const keys = await loadKeys();
    res.json({ success: true, keys });
});

app.post('/api/admin/revoke-key', requireOwner, async (req, res) => {
    const key = req.body && typeof req.body.key === 'string' ? req.body.key : '';
    let keys = await loadKeys();
    
    keys = keys.filter(k => k.key !== key);
    try {
        const saved = await saveKeys(keys);
        return res.json({ success: true, message: 'Key revoked.', persisted: saved.persisted, backend: saved.backend });
    } catch (err) {
        console.error('Key save error:', err);
        return res.status(500).json({ success: false, error: 'Could not persist the revocation: ' + err.message });
    }
});

app.get('/api/verify-key', async (req, res) => {
    const apiKey = req.get('x-api-key');
    if (!apiKey) return res.json({ authenticated: false });

    const keys = await loadKeys();
    const foundKey = keys.find(k => apiKeyMatches(apiKey, k.key));

    if (foundKey) {
        res.json({ authenticated: true, username: foundKey.username });
    } else {
        res.json({ authenticated: false });
    }
});

// --- SCRIPT MANAGEMENT ROUTES ---

app.post('/api/obfuscate', async (req, res) => {
    const user = await getAuthUser(req);
    if (!user) {
        return res.status(401).json({ success: false, error: 'Unauthorized. Please login with Discord or API Key.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { scriptPayload, scriptName, fileType, editId } = body;
    const options = normalizeObfuscationOptions(body.options);
    /* `fileType` is the pre-targets field. New builds send `target`; old vault
       entries and old clients keep working through normalizeTarget(). */
    const target = normalizeTarget(body.target || fileType);
    const info = targetInfo(target);
    /* Fiu executes Luau bytecode, so only the Luau targets can use the VM.
       Desktop Lua keeps the source-level wrapper. Executor and mobile builds
       deliberately use the source path: bytecode versions and available
       APIs differ between phone executors, and the VM was the main source of
       mobile/Delta failures. */
    if (target !== 'studio') options.virtualize = false;
    if (target === 'auto' || target === 'mobile') options.mobileSafe = true;
    if (!scriptPayload) {
        return res.status(400).json({ success: false, error: 'Script payload is missing.' });
    }

    try {
        const decodedCode = Buffer.from(scriptPayload, 'base64').toString('utf8');
        const engine = new ObfuscatorEngine(decodedCode, { ...options, target });
        const obfuscatedCode = engine.buildProtectedVM();
        const warnings = compatibilityWarnings(decodedCode, target);

        const hostProtocol = req.headers['x-forwarded-proto'] || req.protocol;
        const hostUrl = `${hostProtocol}://${req.get('host')}`;

        let scriptId;
        let loaderString;
        const currentVault = await loadVault();

        if (editId) {
            const existingScript = currentVault.find(s => s.id === editId && s.ownerId === user.id);
            if (!existingScript) {
                return res.status(403).json({ success: false, error: 'Script not found or unauthorized to edit.' });
            }
            existingScript.name = scriptName || 'Untitled Script';
            existingScript.fileType = info.legacyFileType;
            existingScript.target = target;
            existingScript.code = obfuscatedCode;
            existingScript.rawPayload = scriptPayload;
            /* Rebuild the loader: the user may have switched target, and a
               Studio loader pointing at an executor build (or the reverse)
               fails in a way that looks like a broken payload. */
            loaderString = buildLoader(target, `${hostUrl}/raw/${existingScript.id}`);
            existingScript.loader = loaderString;
            scriptId = existingScript.id;
        } else {
            scriptId = crypto.randomBytes(6).toString('hex');
            const rawLink = `${hostUrl}/raw/${scriptId}`;
            loaderString = buildLoader(target, rawLink);

            currentVault.push({
                id: scriptId,
                ownerId: user.id,
                ownerName: user.username,
                name: scriptName || 'Untitled Script',
                fileType: info.legacyFileType,
                target,
                code: obfuscatedCode,
                rawPayload: scriptPayload,
                loader: loaderString,
                createdAt: new Date().toLocaleDateString()
            });
        }

        /* Persist before answering. The loader URL is useless if the entry
           never reached storage, so the response reports which happened. */
        let persisted = true;
        let storageError = null;
        try {
            const saved = await saveVault(currentVault);
            persisted = saved.persisted;
        } catch (err) {
            persisted = false;
            storageError = err.message;
            console.error('Vault save error:', err);
        }

        res.json({
            success: true,
            loader: loaderString,
            id: scriptId,
            target,
            targetLabel: info.label,
            warnings,
            applied: engine.appliedOptions(),
            stats: engine.stats,
            persisted,
            storageError,
            backend: storageBackend()
        });
    } catch (err) {
        console.error('Obfuscation Error:', err);
        res.status(500).json({ success: false, error: 'Failed to process script deployment.' });
    }
});

app.get('/api/vault', async (req, res) => {
    const user = await getAuthUser(req);
    if (!user) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const currentVault = await loadVault();
    const hostProtocol = req.headers['x-forwarded-proto'] || req.protocol;
    const hostUrl = `${hostProtocol}://${req.get('host')}`;
    const userScripts = currentVault
        .filter(s => s.ownerId === user.id)
        .map(s => withCurrentLoader(s, hostUrl));
    res.json({ success: true, scripts: userScripts });
});

app.post('/api/delete', async (req, res) => {
    const user = await getAuthUser(req);
    if (!user) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const id = req.body && typeof req.body.id === 'string' ? req.body.id : '';
    let currentVault = await loadVault();
    const index = currentVault.findIndex(s => s.id === id && s.ownerId === user.id);
    
    if (index !== -1) {
        currentVault.splice(index, 1);
        try {
            const saved = await saveVault(currentVault);
            return res.json({ success: true, persisted: saved.persisted, backend: saved.backend });
        } catch (err) {
            console.error('Vault save error:', err);
            return res.status(500).json({ success: false, error: 'Could not persist the delete: ' + err.message });
        }
    } else {
        res.status(403).json({ success: false, error: 'Script not found or unauthorized.' });
    }
});

// --- SUPPORT REPORTS ---

/* The Discord webhook is a deployment secret, not a client value. It lives in
   SUPPORT_WEBHOOK_URL so the repository never carries a postable URL. */
const SUPPORT_WEBHOOK_URL = envValue('SUPPORT_WEBHOOK_URL');
const SUPPORT_CATEGORIES = Object.freeze({
    bug: { label: 'Bug report', emoji: '🐛', color: 0xf87171 },
    feature: { label: 'Feature request', emoji: '✨', color: 0x7dd3fc },
    other: { label: 'Something else', emoji: '💬', color: 0xa1a1aa }
});
const SUPPORT_REPORT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const supportCooldowns = new Map();

function isValidSupportWebhook(value) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:') return false;
        if (url.hostname !== 'discord.com' && url.hostname !== 'discordapp.com') return false;
        return /^\/api\/webhooks\/\d{17,20}\/[\w.-]{20,}$/.test(url.pathname);
    } catch (err) {
        return false;
    }
}

function normalizeSupportCategory(value) {
    const key = String(value || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(SUPPORT_CATEGORIES, key) ? key : 'other';
}

/* Built server-side so the timestamp is trustworthy and the client cannot
   inject fields, mentions or a different channel. */
function buildSupportPayload(report) {
    const source = report && typeof report === 'object' ? report : {};
    const category = normalizeSupportCategory(source.category);
    const meta = SUPPORT_CATEGORIES[category];
    const now = new Date();
    const message = String(source.message || '').trim().slice(0, 1800);
    const user = source.user && source.user.username ? source.user : null;
    const submittedBy = (user
        ? `${user.username}${user.id ? ` (${user.id})` : ''}`
        : 'Anonymous').slice(0, 1000);
    const page = String(source.page || '/').slice(0, 300) || '/';

    return {
        username: 'Frostox Support',
        allowed_mentions: { parse: [] },
        embeds: [{
            title: `${meta.emoji} ${meta.label}`,
            description: message,
            color: meta.color,
            timestamp: now.toISOString(),
            fields: [
                { name: 'Submitted by', value: submittedBy, inline: true },
                { name: 'Page', value: page, inline: true },
                { name: 'Sent', value: `<t:${Math.floor(now.getTime() / 1000)}:F>`, inline: false }
            ],
            footer: { text: 'Frostox Support' }
        }]
    };
}

function supportCooldownRemaining(key) {
    const expiresAt = supportCooldowns.get(key);
    if (!expiresAt) return 0;
    if (expiresAt <= Date.now()) {
        supportCooldowns.delete(key);
        return 0;
    }
    return expiresAt - Date.now();
}

/* Reserve before the request goes out so two reports submitted together
   cannot both pass the check. A failed delivery releases the slot. */
function reserveSupportCooldown(key) {
    supportCooldowns.set(key, Date.now() + SUPPORT_REPORT_COOLDOWN_MS);
}

function releaseSupportCooldown(key) {
    supportCooldowns.delete(key);
}

async function postSupportReport(payload, options) {
    const config = options || {};
    const webhookUrl = config.webhookUrl || SUPPORT_WEBHOOK_URL;
    if (!isValidSupportWebhook(webhookUrl)) {
        return { delivered: false, configured: false };
    }

    const fetchImpl = config.fetchImpl || fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);

    try {
        const response = await fetchImpl(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        if (!response.ok) {
            console.error('[support] Discord webhook returned HTTP', response.status);
            return { delivered: false, configured: true };
        }
        return { delivered: true, configured: true };
    } catch (err) {
        /* Never log err.message here: node-fetch can include the webhook URL,
           including its token, in a network error. */
        console.error('[support] Discord webhook request failed:',
            err.name === 'AbortError' ? 'timed out' : (err.code || err.name || 'network error'));
        return { delivered: false, configured: true };
    } finally {
        clearTimeout(timer);
    }
}

app.post('/api/support', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const category = String(body.category || 'bug').toLowerCase();
    const message = typeof body.message === 'string' ? body.message.trim() : '';

    if (!Object.prototype.hasOwnProperty.call(SUPPORT_CATEGORIES, category)) {
        return res.status(400).json({ success: false, error: 'Choose a valid report type.' });
    }
    if (message.length < 5) {
        return res.status(400).json({ success: false, error: 'Please write at least 5 characters.' });
    }
    if (message.length > 1800) {
        return res.status(400).json({ success: false, error: 'Please keep the report under 1800 characters.' });
    }
    if (!isValidSupportWebhook(SUPPORT_WEBHOOK_URL)) {
        console.error('[support] SUPPORT_WEBHOOK_URL is missing or is not a Discord webhook URL.');
        return res.status(503).json({
            success: false,
            error: 'Support is not configured yet. The site owner needs to set SUPPORT_WEBHOOK_URL.'
        });
    }

    const user = await getAuthUser(req);
    const cooldownKey = forwarded || req.ip || req.socket.remoteAddress || 'unknown';
    const remaining = supportCooldownRemaining(cooldownKey);
    if (remaining > 0) {
        const hours = Math.max(1, Math.ceil(remaining / (60 * 60 * 1000)));
        res.setHeader('Retry-After', String(Math.ceil(remaining / 1000)));
        return res.status(429).json({
            success: false,
            error: `You can send another report in about ${hours} hour${hours === 1 ? '' : 's'}.`
        });
    }

    reserveSupportCooldown(cooldownKey);
    const payload = buildSupportPayload({ category, message, user, page: body.page });
    const result = await postSupportReport(payload);

    if (!result.delivered) {
        releaseSupportCooldown(cooldownKey);
        return res.status(502).json({ success: false, error: 'Discord did not accept the report. Please try again.' });
    }
    return res.json({ success: true, message: 'Report sent.' });
});

// --- RAW HOSTING ENDPOINT ---

app.get('/raw/:id', async (req, res) => {
    const currentVault = await loadVault();
    const script = currentVault.find(s => s.id === req.params.id);
    if (!script) return res.status(404).send('Script not found.');

    const client = classifyRawClient(
        req.headers['user-agent'],
        req.headers,
        script.target || script.fileType
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');

    /* Known downloaders receive valid but harmless Lua. A deobfuscator that
       fetched the link gets a script that does nothing instead of the payload. */
    if (client === 'tool') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.send(RAW_DECOY);
    }

    if (client === 'browser') {
        res.setHeader('Content-Type', 'text/html');
        return res.status(403).send(`
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <title>Frostox // Browser Access Blocked</title>
                <style>
                    body { background: #000; color: #fff; font-family: monospace; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
                    .box { border: 1px dashed #333; padding: 20px 30px; border-radius: 8px; text-align: center; }
                </style>
            </head>
            <body>
                <div class="box">
                    <h1>// BROWSER ACCESS BLOCKED</h1>
                    <p style="color:#666; font-size: 0.8rem;">This source is served only to non-browser clients. It is not encrypted.</p>
                </div>
            </body>
            </html>
        `);
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(script.code);
});

module.exports = app;

/* Exposed so scripts/verify-engine.js can exercise the engine without starting
   a listener. The module itself is still the Express handler. */
module.exports.ObfuscatorEngine = ObfuscatorEngine;
/* Exposed so the storage layer can be exercised directly, including against
   the real blob store. */
module.exports.storage = { storageBackend, loadVault, saveVault, loadKeys, saveKeys };

if (process.env.NODE_ENV !== 'production') {
    app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });
}

/* Exposed for targeted engine tests (scanner and pass level). */
module.exports.__engine = {
    scanLua,
    minifySource,
    encodeNumbers,
    injectJunk,
    virtualizeExpressions,
    encodeStrings,
    renameIdentifiers,
    renameAllLocals,
    computeBlockBounds,
    buildLoader,
    withCurrentLoader,
    classifyRawClient,
    RAW_DECOY,
    MOBILE_COMPAT_PRELUDE,
    isValidSupportWebhook,
    buildSupportPayload,
    postSupportReport,
    SUPPORT_CATEGORIES,
    SUPPORT_REPORT_COOLDOWN_MS,
    normalizeTarget,
    compatibilityWarnings,
    RUN_TARGETS
};
