import { getFirestore } from 'firebase-admin/firestore';
import { initializeAdminApp } from './_lib/public-event-feed.js';
import { parseRequestQuery } from './_lib/request-query.js';
import { enforceRateLimit } from './_lib/rate-limit.js';

const ALLOWED_HOSTS = new Set([
  'firebasestorage.googleapis.com',
  'storage.googleapis.com'
]);

export default async function handler(request, response) {
  setCorsHeaders(response);

  if (request.method === 'OPTIONS') {
    response.status(204).end();
    return;
  }

  if (!['GET', 'HEAD'].includes(request.method)) {
    response.setHeader('Allow', 'GET, HEAD, OPTIONS');
    response.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  try {
    initializeAdminApp();
    await enforceRateLimit(getFirestore(), {
      limit: 90,
      message: 'Too many file requests.',
      request,
      scope: 'file-proxy-ip',
      windowMs: 10 * 60 * 1000
    });

    const searchParams = parseRequestQuery(request);
    const fileUrl = searchParams.get('url');
    const disposition = searchParams.get('disposition') || 'inline';
    const filename = searchParams.get('filename') || 'download.pdf';

    if (!fileUrl || typeof fileUrl !== 'string') {
      response.status(400).json({ error: 'Missing file URL.' });
      return;
    }

    const parsedUrl = new URL(fileUrl);

    if (!ALLOWED_HOSTS.has(parsedUrl.hostname)) {
      response.status(400).json({ error: 'Unsupported file host.' });
      return;
    }

    const upstreamHeaders = {};
    const rangeHeader = request.headers.range;

    if (rangeHeader) {
      upstreamHeaders.Range = rangeHeader;
    }

    const upstream = await fetch(parsedUrl.toString(), {
      headers: upstreamHeaders,
      method: request.method === 'HEAD' ? 'HEAD' : 'GET'
    });

    if (!upstream.ok) {
      response.status(upstream.status).json({ error: 'Unable to load file.' });
      return;
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    const safeDisposition = disposition === 'attachment' ? 'attachment' : 'inline';
    const statusCode = upstream.status === 206 ? 206 : 200;

    response.setHeader('Content-Type', contentType);
    response.setHeader(
      'Content-Disposition',
      buildContentDisposition(safeDisposition, filename)
    );
    response.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    copyHeader(upstream, response, 'Content-Length');
    copyHeader(upstream, response, 'Content-Range');
    response.setHeader('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');

    if (request.method === 'HEAD') {
      response.status(statusCode).end();
      return;
    }

    const body = Buffer.from(await upstream.arrayBuffer());
    response.status(statusCode).send(body);
  } catch (error) {
    response.status(error.statusCode || 500).json({ error: error.message });
  }
}

function setCorsHeaders(response) {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type, Range');
  response.setHeader(
    'Access-Control-Expose-Headers',
    'Accept-Ranges, Content-Disposition, Content-Length, Content-Range, Content-Type'
  );
}

function copyHeader(upstream, response, headerName) {
  const value = upstream.headers.get(headerName.toLowerCase());

  if (value) {
    response.setHeader(headerName, value);
  }
}

// A file name picked on a Mac is NFD - "appliqu\u00e9" arrives as a plain "e"
// followed by the combining accent U+0301 - and Node's setHeader refuses any
// code point above 0xFF, so putting the name straight into the header threw
// ERR_INVALID_CHAR and the whole request 500ed. It was the PDF's file name
// that did it, not the event title: only this value ever reaches a header.
//
// So the name goes out twice, which is what RFC 6266 asks for anyway: a
// folded-to-ASCII `filename` for anything old, and a percent-encoded
// `filename*` that every current browser prefers and that keeps the accent in
// the saved file's name. `filename*` is percent-encoded, so it cannot carry a
// character that breaks the header no matter what was typed.
export function buildContentDisposition(disposition, fileName) {
  const cleaned = sanitizeFileName(fileName);
  const asciiFallback = toAsciiFileName(cleaned) || 'download.pdf';
  const parts = [`${disposition}; filename="${asciiFallback}"`];

  if (cleaned && cleaned !== asciiFallback) {
    parts.push(`filename*=UTF-8''${encodeRfc5987(cleaned)}`);
  }

  return parts.join('; ');
}

function sanitizeFileName(value) {
  return String(value || '')
    .trim()
    .replace(/["\r\n]/g, '')
    .replace(/[\\/]+/g, '-');
}

// Decomposing first means an accent becomes a letter plus a mark that is then
// dropped, so "appliqu\u00e9" folds to "applique" rather than "appliqu-" - a
// name somebody can still read. Anything with no ASCII equivalent at all
// (CJK, emoji) has no letter to fall back on and becomes an underscore.
function toAsciiFileName(value) {
  const folded = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/_+/g, '_')
    .trim();

  return folded === '_' ? '' : folded;
}

function encodeRfc5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}
