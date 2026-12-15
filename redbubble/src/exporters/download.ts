import { strToU8 } from 'fflate';
import {
  appendLog,
  getSession,
  getSessionObservations,
  getSettings,
} from '../storage/repositories';
import type {
  CollectionSession,
  SupportedSchemaVersion,
} from '../types/models';
import { buildObservationsCsv } from './csv';
import { buildSessionZipBytes } from './zip';

function sanitizeFileSegment(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'na'
  );
}

export function formatExportFilename(
  session: CollectionSession,
  prefix: string,
  ext: 'csv' | 'zip',
): string {
  const pfx = sanitizeFileSegment(prefix || 'merch_collector');
  const market = sanitizeFileSegment(session.country);
  const cat = sanitizeFileSegment(session.category);
  const sort = sanitizeFileSegment(session.sort_type);
  return `${pfx}_${session.source}_${market}_${cat}_${sort}_${session.snapshot_id}.${ext}`;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function triggerDomDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Works in BOTH UI (Popup/SidePanel) and headless Background Service Worker (Ubuntu 24/7 auto-export)!
 */
async function saveBytesToDownloads(
  bytes: Uint8Array,
  mimeType: string,
  filename: string,
  subfolder = '',
): Promise<void> {
  const targetPath = subfolder ? `${subfolder}/${filename}` : filename;

  if (typeof chrome !== 'undefined' && chrome.downloads?.download) {
    const base64 = uint8ArrayToBase64(bytes);
    const dataUrl = `data:${mimeType};base64,${base64}`;
    await new Promise<void>((resolve, reject) => {
      chrome.downloads.download(
        {
          url: dataUrl,
          filename: targetPath,
          saveAs: false,
          conflictAction: 'uniquify',
        },
        (downloadId) => {
          const err = chrome.runtime?.lastError;
          if (err || typeof downloadId !== 'number') {
            reject(new Error(err?.message || 'chrome.downloads failed'));
            return;
          }
          resolve();
        },
      );
    });
    return;
  }

  if (typeof document !== 'undefined') {
    const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
    triggerDomDownload(blob, filename);
    return;
  }

  throw new Error('No download mechanism available in this context.');
}

export async function downloadSessionCsv(
  snapshotId: string,
  options: { schemaVersion?: SupportedSchemaVersion; subfolder?: string } = {},
): Promise<string> {
  const [session, observations, settings] = await Promise.all([
    getSession(snapshotId),
    getSessionObservations(snapshotId),
    getSettings(),
  ]);
  if (!session) {
    throw new Error('Session not found.');
  }
  const schemaVersion = options.schemaVersion ?? settings.csv_schema_version;
  const csv = buildObservationsCsv(observations, {
    includeBom: settings.csv_include_utf8_bom,
    schemaVersion,
  });
  const filename = formatExportFilename(session, settings.filename_prefix, 'csv');
  await saveBytesToDownloads(
    strToU8(csv),
    'text/csv;charset=utf-8',
    filename,
    options.subfolder,
  );
  await appendLog(
    snapshotId,
    'info',
    `Exported CSV (schema v${schemaVersion}): ${filename}`,
    undefined,
    'export',
  );
  return filename;
}

export async function downloadSessionZip(
  snapshotId: string,
  options: { schemaVersion?: SupportedSchemaVersion; subfolder?: string } = {},
): Promise<string> {
  const [session, observations, settings] = await Promise.all([
    getSession(snapshotId),
    getSessionObservations(snapshotId),
    getSettings(),
  ]);
  if (!session) {
    throw new Error('Session not found.');
  }
  const schemaVersion = options.schemaVersion ?? settings.csv_schema_version;
  const zipBytes = buildSessionZipBytes(session, observations, {
    includeBom: settings.csv_include_utf8_bom,
    schemaVersion,
  });
  const filename = formatExportFilename(session, settings.filename_prefix, 'zip');
  await saveBytesToDownloads(
    zipBytes,
    'application/zip',
    filename,
    options.subfolder,
  );
  await appendLog(
    snapshotId,
    'info',
    `Exported ZIP archive (products.csv + pages.csv + manifest.json, v${schemaVersion}): ${filename}`,
    undefined,
    'export',
  );
  return filename;
}
