import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { BlockedUrlError, assertPublicUrl, ipBlocked } from '../src/url-guard.ts';
import { evidenceInRaw, forLlm, numbersNotInRaw, splitForLlm } from '../src/distill.ts';
import { safeHref, toHtml } from '../src/web/server.ts';
import { normalizeUrl } from '../src/util.ts';

const octet = fc.integer({ min: 0, max: 255 });

const privateIpv4 = fc.oneof(
  fc.tuple(fc.constant(0), octet, octet, octet),
  fc.tuple(fc.constant(10), octet, octet, octet),
  fc.tuple(fc.constant(127), octet, octet, octet),
  fc.tuple(fc.constant(100), fc.integer({ min: 64, max: 127 }), octet, octet),
  fc.tuple(fc.constant(169), fc.constant(254), octet, octet),
  fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 }), octet, octet),
  fc.tuple(fc.constant(192), fc.constant(168), octet, octet),
  fc.tuple(fc.constant(192), fc.constant(0), fc.constantFrom(0, 2), octet),
  fc.tuple(fc.constant(198), fc.constantFrom(18, 19), octet, octet),
  fc.tuple(fc.integer({ min: 224, max: 255 }), octet, octet, octet),
);

const publicIpv4 = fc
  .tuple(octet, octet, octet, octet)
  .filter(([a, b, c]) => {
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  });

const ipv4Str = ([a, b, c, d]) => `${a}.${b}.${c}.${d}`;
const ipv4HexPair = ([a, b, c, d]) => `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;

test('PBT url-guard: all private/reserved IPv4s and IPv6-embedded forms are blocked', () => {
  fc.assert(
    fc.property(privateIpv4, (quad) => {
      const v4 = ipv4Str(quad);
      const hex = ipv4HexPair(quad);
      assert.equal(ipBlocked(v4), true);
      assert.equal(ipBlocked(`::ffff:${v4}`), true);
      assert.equal(ipBlocked(`::ffff:${hex}`), true);
      assert.equal(ipBlocked(`64:ff9b::${v4}`), true);
      assert.throws(() => assertPublicUrl(`http://${v4}/`), BlockedUrlError);
      assert.throws(() => assertPublicUrl(`https://[::ffff:${v4}]/`), BlockedUrlError);
    }),
    { numRuns: 300 },
  );
});

test('PBT url-guard: public IPv4s pass ipBlocked and assertPublicUrl', () => {
  fc.assert(
    fc.property(publicIpv4, (quad) => {
      const v4 = ipv4Str(quad);
      assert.equal(ipBlocked(v4), false);
      const parsed = assertPublicUrl(`https://${v4}/article`);
      assert.equal(parsed.hostname, v4);
    }),
    { numRuns: 200 },
  );
});

test('PBT url-guard: internal domains, non-http(s) schemes, and credentials are always rejected', () => {
  const label = fc.stringMatching(/^[a-z0-9]{1,12}$/);
  const blockedSuffix = fc.constantFrom('localhost', 'local', 'internal', 'lan', 'home', 'arpa', 'ts.net');
  const badScheme = fc.constantFrom('file', 'ftp', 'gopher', 'data', 'javascript', 'ws', 'wss');

  fc.assert(
    fc.property(label, blockedSuffix, fc.boolean(), (sub, suffix, trailingDot) => {
      const dot = trailingDot ? '.' : '';
      assert.throws(() => assertPublicUrl(`https://${sub}.${suffix}${dot}/path`), BlockedUrlError);
      assert.throws(() => assertPublicUrl(`http://${suffix.toUpperCase()}${dot}/`), BlockedUrlError);
    }),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(badScheme, label, (scheme, host) => {
      assert.throws(() => assertPublicUrl(`${scheme}://${host}.example.com/a`), BlockedUrlError);
    }),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(label, label, (user, pass) => {
      assert.throws(() => assertPublicUrl(`https://${user}:${pass}@example.com/`), BlockedUrlError);
    }),
    { numRuns: 100 },
  );
});

test('PBT url-guard: arbitrary inputs never throw unexpected errors', () => {
  fc.assert(
    fc.property(fc.string(), (raw) => {
      assert.equal(typeof ipBlocked(raw), 'boolean');
      try {
        const u = assertPublicUrl(raw);
        assert.ok(u.protocol === 'http:' || u.protocol === 'https:');
      } catch (err) {
        assert.ok(err instanceof BlockedUrlError, `unexpected error: ${err}`);
      }
    }),
    { numRuns: 400 },
  );
});

test('PBT web/server: safeHref rejects dangerous schemes across obfuscations and never throws on arbitrary input', () => {
  const dangerous = fc.constantFrom('javascript', 'vbscript', 'data', 'file');
  const colonForm = fc.constantFrom(':', '&#58;', '&#0058;', '&#x3a;', '&#X3A;', '&colon;');
  const ctrlNoise = fc.constantFrom('', '\t', '\n', '\r', ' ', '\x00');

  fc.assert(
    fc.property(ctrlNoise, dangerous, colonForm, fc.string({ maxLength: 30 }), (pad, scheme, colon, tail) => {
      const mixed = [...scheme].map((ch, i) => (i % 2 ? ch.toUpperCase() : ch)).join('');
      assert.equal(safeHref(`${pad}${mixed}${colon}${tail}`), false);
    }),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(fc.string(), (arbitrary) => {
      const res = safeHref(arbitrary);
      assert.equal(typeof res, 'boolean');
    }),
    { numRuns: 500 },
  );

  // Explicit out-of-range numeric character reference fuzz
  fc.assert(
    fc.property(fc.integer({ min: 0x110000, max: 0x7fffffff }), (huge) => {
      assert.equal(typeof safeHref(`&#${huge};`), 'boolean');
      assert.equal(typeof safeHref(`&#x${huge.toString(16)};`), 'boolean');
    }),
    { numRuns: 100 },
  );
});

test('PBT web/server: toHtml escapes raw script tags and never throws on arbitrary markdown', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 200 }), (payload) => {
      const html = toHtml(`<script>${payload}</script>`);
      assert.equal(/<script\b/i.test(html), false);
    }),
    { numRuns: 200 },
  );

  fc.assert(
    fc.property(fc.string({ maxLength: 300 }), (arbitrary) => {
      assert.equal(typeof toHtml(arbitrary), 'string');
    }),
    { numRuns: 300 },
  );
});

test('PBT distill: splitForLlm preserves prefix coverage and chunk bounds', () => {
  fc.assert(
    fc.property(
      fc.string({ maxLength: 500 }),
      fc.integer({ min: 10, max: 120 }),
      fc.integer({ min: 1, max: 8 }),
      (text, size, max) => {
        const { parts, covered } = splitForLlm(text, size, max);
        assert.ok(parts.length <= max);
        assert.ok(covered >= 0 && covered <= text.length);
        assert.equal(parts.join(''), text.slice(0, covered));
        for (const p of parts) {
          assert.ok(p.length > 0 && p.length <= size);
        }
      },
    ),
    { numRuns: 300 },
  );
});

test('PBT distill: evidenceInRaw accepts rewrapped/emphasized raw quotes and rejects fabricated tokens', () => {
  const word = fc.stringMatching(/^[a-z]{3,10}$/);
  fc.assert(
    fc.property(fc.array(word, { minLength: 8, maxLength: 20 }), (words) => {
      const raw = words.join(' ');
      const slice = words.slice(2, 6);
      const emphasized = `**${slice[0]}** ${slice[1]}\n  _${slice[2]}_ ${slice[3]}`;
      assert.equal(evidenceInRaw(emphasized, raw), true);
      assert.equal(evidenceInRaw(`${slice.join(' ')} zzzfabricated999`, raw), false);
    }),
    { numRuns: 200 },
  );
});

test('PBT distill: numbersNotInRaw accepts raw numbers and flags fabricated ones', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 10, max: 9999 }),
      fc.integer({ min: 100000, max: 999999 }),
      (inRaw, fabricated) => {
        const raw = `Measured throughput reached ${inRaw} requests per second in production.`;
        assert.deepEqual(numbersNotInRaw(`Throughput reached ${inRaw} req/s`, raw), []);
        const missing = numbersNotInRaw(`Throughput reached ${fabricated} req/s`, raw);
        assert.ok(missing.includes(String(fabricated)));
      },
    ),
    { numRuns: 200 },
  );
});

test('PBT distill: forLlm removes script/style/svg blocks and base64 data URIs', () => {
  const safeBody = fc.stringMatching(/^[a-zA-Z0-9 .,]{1,40}$/);
  const tag = fc.constantFrom('script', 'style', 'svg');
  fc.assert(
    fc.property(safeBody, tag, safeBody, (before, t, inner) => {
      const raw = `${before}<${t}>${inner}</${t}> data:image/png;base64,AAAA1234==`;
      const out = forLlm(raw);
      assert.equal(out.includes(`<${t}>`), false);
      assert.equal(out.includes('base64,AAAA1234=='), false);
    }),
    { numRuns: 150 },
  );
});

test('PBT util: normalizeUrl is idempotent on valid public URLs', () => {
  const host = fc.stringMatching(/^[a-z]{3,10}\.(com|org|dev)$/);
  const seg = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
  fc.assert(
    fc.property(host, seg, fc.constantFrom('', '?utm_source=x&a=1', '?b=2#sec'), (h, s, qs) => {
      const url = `https://${h}/${s}${qs}`;
      const once = normalizeUrl(url);
      assert.equal(normalizeUrl(once), once);
    }),
    { numRuns: 200 },
  );
});
