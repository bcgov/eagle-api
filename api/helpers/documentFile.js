'use strict';

const { pipeline } = require('stream');
const Actions = require('./actions');
const Utils = require('./utils');
const MinioController = require('./minio');
const { infoConsoleLogger } = require('./logFormat');

const fileLog = infoConsoleLogger('document-file');

const DEMI_TIMEOUT_MS = 10000;
const LINK_TIMEOUT_MS = 5000;
const AZURE_BLOB_HOST = '.blob.core.windows.net';
const DEFAULT_TYPE = 'application/octet-stream';
const INLINE_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg'];

// A fixed word for each failure: an error's own message can hold the signed link.
function failureReason(step, err) {
  if (err.upstreamStatus) {
    return `${step}-${err.upstreamStatus}`;
  }
  if (err.name === 'TimeoutError') {
    return `${step}-timeout`;
  }
  return err instanceof SyntaxError ? `${step}-bad-answer` : `${step}-error`;
}

/** Resolves { url } with DEMI's signed link for the document, or { reason } when it gives none. */
async function askDemi(id) {
  const base = process.env.DEMI_API_BASE;
  const key = process.env.DEMI_APIM_KEY;
  if (!base || !key) {
    return { reason: 'demi-not-set' };
  }
  try {
    const answer = await fetch(`${base}/documents/${id}/download`, {
      headers: { Accept: 'application/json', 'Ocp-Apim-Subscription-Key': key },
      signal: AbortSignal.timeout(DEMI_TIMEOUT_MS)
    });
    if (!answer.ok) {
      // An unread body keeps its connection busy until it is collected.
      await answer.body?.cancel().catch(() => {});
      return { reason: `demi-${answer.status}` };
    }
    const body = await answer.json();
    return URL.canParse(body?.url) ? { url: body.url } : { reason: 'demi-bad-answer' };
  } catch (err) {
    return { reason: failureReason('demi', err) };
  }
}

/** Resolves the open file, or only { reason } when DEMI or its link cannot serve it. */
async function openThroughDemi(id) {
  const { url, reason } = await askDemi(id);
  if (!url) {
    return { reason };
  }
  try {
    const stream = await Utils.getUrlAsStream(url, { timeoutMs: LINK_TIMEOUT_MS });
    return {
      stream,
      size: stream.headers.get('content-length'),
      type: stream.headers.get('content-type'),
      source: new URL(url).hostname.endsWith(AZURE_BLOB_HOST) ? 'azure' : 'nrs-via-demi'
    };
  } catch (err) {
    return { reason: failureReason('link', err) };
  }
}

/** Resolves null when NRS does not hold the file. */
async function openFromNrs(key) {
  const bucket = MinioController.BUCKETS.DOCUMENTS_BUCKET;
  // Resolves undefined, not a rejection, when no NRS host is set (local).
  const stat = await MinioController.statObject(bucket, key).catch(() => null);
  if (!stat) {
    return null;
  }
  const url = await MinioController.getPresignedGETUrl(bucket, key);
  return {
    stream: await Utils.getUrlAsStream(url),
    size: stat.size,
    type: stat.metaData['content-type'],
    source: 'nrs-direct'
  };
}

/**
 * Sends a document's bytes from the store DEMI names, or from NRS when DEMI cannot serve it.
 * The caller has already checked that the reader may see `doc`.
 * @param {object} options
 * @param {string} options.route - route template, for the log event
 * @param {string} options.fileName - already safe for a header value
 * @param {boolean} [options.attachment] - always a download, under its stored type
 * @param {function} options.onFound - called once the file is open, before anything is sent
 */
async function sendDocumentFile(res, doc, { route, fileName, attachment = false, onFound }) {
  const id = String(doc._id);
  const viaDemi = await openThroughDemi(id);
  const file = viaDemi.stream ? viaDemi : await openFromNrs(doc.internalURL);
  if (!file) {
    return Actions.sendResponse(res, 404, {});
  }
  onFound();

  const storedType = file.type || DEFAULT_TYPE;
  const inline = !attachment && INLINE_TYPES.includes(storedType);
  if (file.size !== null) {
    res.setHeader('Content-Length', file.size);
  }
  res.setHeader('Content-Type', inline || attachment ? storedType : DEFAULT_TYPE);
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'};filename="${fileName}"`);

  const { source } = file;
  const reason = viaDemi.reason || '';
  // The custom_event attribute makes the Azure Monitor exporter file this as a custom event.
  fileLog.log({
    level: 'info',
    message: `document-file: id=${id} route=${route} source=${source} reason=${reason}`,
    'microsoft.custom_event.name': 'document-file',
    id,
    route,
    source,
    reason
  });

  // Not awaited. On a broken read pipeline closes the connection, so the reader sees it was cut short.
  pipeline(file.stream, res, err => {
    // A premature close is the reader leaving, not a fault.
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      const code = err.cause?.code || err.code || err.name;
      fileLog.log({ level: 'warn', message: `document file read broke: id=${id} source=${source} code=${code}` });
    }
  });
}

module.exports = { sendDocumentFile };
