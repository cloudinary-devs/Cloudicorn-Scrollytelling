/**
 * Netlify Function: append one quiz attempt to a per-event tab ("Quiz-<event>") in the challenge spreadsheet.
 * Creates the tab with a header row on first use. Env: same as submit-challenge.js.
 * Score is self-reported by the client (answers live in main.js), so treat it as booth-grade data.
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// netlify dev + esbuild often do not inject .env into the function process; load repo-root .env.
(function loadRepoEnv() {
  const tryPaths = [
    path.join(process.cwd(), '.env'),
    path.join(__dirname, '..', '..', '.env'),
    path.join(__dirname, '..', '..', '..', '.env')
  ];
  for (const p of tryPaths) {
    try {
      if (fs.existsSync(p)) {
        dotenv.config({ path: p });
        return;
      }
    } catch {
      /* ignore */
    }
  }
})();

const { google } = require('googleapis');

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };
}

/**
 * Normalize GOOGLE_PRIVATE_KEY from env (Netlify, .env, or pasted JSON).
 * Fixes common mistakes that cause ERR_OSSL_UNSUPPORTED / ASN1 decoder errors.
 */
function normalizePrivateKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let k = raw.trim();
  if (k.charCodeAt(0) === 0xfeff) k = k.slice(1);
  if (k.startsWith('{')) {
    try {
      const parsed = JSON.parse(k);
      if (typeof parsed.private_key === 'string') k = parsed.private_key;
    } catch {
      /* not JSON */
    }
  }
  if (
    (k.startsWith('"') && k.endsWith('"')) ||
    (k.startsWith("'") && k.endsWith("'"))
  ) {
    k = k.slice(1, -1);
  }
  k = k.replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
  return k.trim();
}

/** PKCS#8 uses "BEGIN PRIVATE KEY"; PKCS#1 uses "BEGIN RSA PRIVATE KEY". Prior regex wrongly required extra chars before "PRIVATE". */
function looksLikePemPrivateKey(key) {
  const k = key.trim();
  if (k.length < 80) return false;
  const begin = /-----BEGIN ([^-]+)-----/.exec(k);
  const end = /-----END ([^-]+)-----/.exec(k);
  if (!begin || !end) return false;
  const label = begin[1];
  return /PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY|OPENSSH PRIVATE KEY/.test(label);
}

/** Trim BOM, CRLF, accidental quotes from .env / Netlify UI pastes. */
function sanitizeEnvToken(raw, fallback) {
  let s = typeof raw === 'string' ? raw : '';
  s = s.replace(/^\uFEFF/, '').trim();
  if (/^["'].*["']$/.test(s)) s = s.slice(1, -1);
  s = s.replace(/\r/g, '').trim();
  return s || fallback;
}

/**
 * A1 range with a safely quoted sheet title (required if the name has spaces/special chars;
 * also avoids parse errors from stray characters in env).
 * @see https://developers.google.com/sheets/api/guides/concepts#a1_notation
 */
function sheetRangeA1(tabName, cellRange) {
  const name = sanitizeEnvToken(tabName, 'Submissions');
  const escaped = `'${name.replace(/'/g, "''")}'`;
  return `${escaped}!${cellRange}`;
}


const TOTAL_MAX = 50;
const HEADER = ['timestamp', 'event', 'score', 'total', 'percent', 'passed', 'missed', 'unanswered'];

/** Sheet tab titles: max 100 chars, no [ ] * ? : / \ */
function quizTabName(eventSlug) {
  const clean = eventSlug.replace(/[\[\]*?:/\\]/g, '-').trim().slice(0, 90);
  return `Quiz-${clean || 'event'}`;
}

function questionList(v) {
  if (!Array.isArray(v) || v.length > TOTAL_MAX) return null;
  const out = v.filter((q) => typeof q === 'string' && /^q\d{1,2}$/.test(q));
  return out.length === v.length ? out : null;
}

exports.handler = async (event) => {
  const headers = { ...corsHeaders(), 'Content-Type': 'application/json' };
  const fail = (statusCode, error, detail) => ({
    statusCode,
    headers,
    body: JSON.stringify({ ok: false, error, ...(detail ? { detail } : {}) })
  });

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return fail(405, 'Method not allowed');

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const rawKey = process.env.GOOGLE_PRIVATE_KEY;
  const sheetId = sanitizeEnvToken(process.env.CHALLENGE_SHEET_ID, '');
  if (!email || !rawKey || !sheetId) {
    return fail(503, 'Server not configured', 'Set GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY, CHALLENGE_SHEET_ID');
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return fail(400, 'Invalid JSON');
  }

  const eventSlug = typeof body.event === 'string' ? body.event.trim() : '';
  const score = body.score;
  const total = body.total;
  const missed = questionList(body.missed);
  const unanswered = questionList(body.unanswered);
  if (
    !eventSlug ||
    !Number.isInteger(score) ||
    !Number.isInteger(total) ||
    total < 1 ||
    total > TOTAL_MAX ||
    score < 0 ||
    score > total ||
    !missed ||
    !unanswered
  ) {
    return fail(400, 'Invalid fields: event, score, total, missed, unanswered');
  }

  const privateKey = normalizePrivateKey(rawKey);
  if (!looksLikePemPrivateKey(privateKey)) return fail(500, 'Invalid GOOGLE_PRIVATE_KEY');

  const tab = quizTabName(eventSlug);
  try {
    const auth = new google.auth.GoogleAuth({
      credentials: { client_email: email, private_key: privateKey },
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });
    const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });

    const meta = await sheets.spreadsheets.get({
      spreadsheetId: sheetId,
      fields: 'sheets.properties.title'
    });
    const exists = (meta.data.sheets || []).some((s) => s.properties.title === tab);
    if (!exists) {
      try {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetId,
          requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] }
        });
        await sheets.spreadsheets.values.append({
          spreadsheetId: sheetId,
          range: sheetRangeA1(tab, 'A:H'),
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: [HEADER] }
        });
      } catch (err) {
        // A parallel first submit may have created it already; anything else is a real error.
        if (!/already exists/i.test(String(err.message || err))) throw err;
      }
    }

    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: sheetRangeA1(tab, 'A:H'),
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [[
          new Date().toISOString(),
          eventSlug,
          score,
          total,
          Math.round((score / total) * 100),
          body.passed === true ? 'yes' : 'no',
          missed.join(','),
          unanswered.join(',')
        ]]
      }
    });
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    console.error('Quiz sheet append error', err);
    return fail(500, 'Failed to write to spreadsheet', String(err.message || err));
  }
};
