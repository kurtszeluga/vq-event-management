import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { buildContentDisposition } from '../api/file-proxy.js';

// The defect this guards against was not a wrong header, it was a thrown
// one: Node refuses a header value holding any code point above 0xFF, so
// every assertion below also hands the result to a real ServerResponse. A
// test that only compared strings would have passed on the broken code for
// the NFC case and told us nothing about the one that actually failed.
function setOnRealResponse(value) {
  const response = new http.ServerResponse({});
  response.setHeader('Content-Disposition', value);
  return response.getHeader('Content-Disposition');
}

test('an ordinary ASCII file name is unchanged and sends one filename', () => {
  const header = buildContentDisposition('inline', 'Supply List.pdf');
  assert.equal(header, 'inline; filename="Supply List.pdf"');
  assert.equal(setOnRealResponse(header), header);
});

test('the composed accent a Windows machine gives keeps its letter', () => {
  // "appliqué" as a single code point, U+00E9.
  const header = buildContentDisposition('inline', 'Appliqué Supply List.pdf');
  assert.equal(
    header,
    'inline; filename="Applique Supply List.pdf"; '
      + "filename*=UTF-8''Appliqu%C3%A9%20Supply%20List.pdf"
  );
  assert.equal(setOnRealResponse(header), header);
});

test('the decomposed accent a Mac gives no longer throws', () => {
  // The live failure: "e" followed by the combining acute U+0301, which is
  // past 0xFF, so the old code threw ERR_INVALID_CHAR and the request 500ed
  // with the PDF sitting in Storage perfectly intact.
  const header = buildContentDisposition('inline', 'Appliqué Supply List.pdf');
  assert.equal(
    header,
    'inline; filename="Applique Supply List.pdf"; '
      + "filename*=UTF-8''Applique%CC%81%20Supply%20List.pdf"
  );
  assert.equal(setOnRealResponse(header), header);
});

test('a name with no ASCII equivalent still produces a usable header', () => {
  const header = buildContentDisposition('attachment', '補給リスト.pdf');
  assert.equal(
    header,
    'attachment; filename="_.pdf"; '
      + "filename*=UTF-8''%E8%A3%9C%E7%B5%A6%E3%83%AA%E3%82%B9%E3%83%88.pdf"
  );
  assert.equal(setOnRealResponse(header), header);
});

test('a name that is nothing but unmappable characters falls back', () => {
  const header = buildContentDisposition('inline', '😀');
  assert.equal(
    header,
    'inline; filename="download.pdf"; '
      + "filename*=UTF-8''%F0%9F%98%80"
  );
  assert.equal(setOnRealResponse(header), header);
});

test('an empty name sends the fallback and no filename*', () => {
  const header = buildContentDisposition('inline', '');
  assert.equal(header, 'inline; filename="download.pdf"');
  assert.equal(setOnRealResponse(header), header);
});

test('quotes, newlines and slashes cannot break out of the header', () => {
  const header = buildContentDisposition(
    'attachment',
    'a"b\r\nSet-Cookie: x=1\n../../etc/passwd'
  );
  assert.ok(!header.includes('"b'));
  assert.ok(!/[\r\n]/.test(header));
  assert.ok(!header.includes('../'));
  assert.equal(setOnRealResponse(header), header);
});

test('the escaped characters RFC 5987 reserves are percent-encoded', () => {
  // encodeURIComponent leaves ' ( ) * alone, and those four are exactly what
  // RFC 5987's attr-char excludes, so filename* has to escape them itself.
  const header = buildContentDisposition('inline', "o'brien (1)*\u00e9.pdf");
  assert.ok(header.includes("filename*=UTF-8''o%27brien%20%281%29%2A%C3%A9.pdf"));
  assert.equal(setOnRealResponse(header), header);
});

test('an ASCII name is sent once, with no filename* to repeat it', () => {
  const header = buildContentDisposition('inline', "o'brien (1)*.pdf");
  assert.equal(header, 'inline; filename="o\'brien (1)*.pdf"');
  assert.equal(setOnRealResponse(header), header);
});
