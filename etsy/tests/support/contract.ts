/** The copies of Merch Research's schemas in docs/merch-research, as validators. */
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';

const FOLDER = path.resolve('docs/merch-research');
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(FOLDER, name), 'utf8'));

export const API = read('collector-sync-api.v1.json');
export const PACKAGE = read('etsy-ads-export-package.v2.json');

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'api', components: API.components });

const cache = new Map<string, ValidateFunction>();

/** Problems of `value` against a named schema of the API; empty when it fits. */
export function apiProblems(name: string, value: unknown): string[] {
  let check = cache.get(name);
  if (!check) {
    const schema = JSON.parse(
      JSON.stringify(API.components.schemas[name]).replaceAll('"#/components/', '"api#/components/')
    );
    check = ajv.compile(schema);
    cache.set(name, check);
  }
  return check(value) ? [] : (check.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
}

export function packageProblems(dataset: 'manifest' | string, value: unknown): string[] {
  const key = `package:${dataset}`;
  let check = cache.get(key);
  if (!check) {
    const { $id: _id, ...manifest } = PACKAGE;
    check = ajv.compile(dataset === 'manifest' ? manifest : PACKAGE['x-datasets'][dataset].row);
    cache.set(key, check);
  }
  return check(value) ? [] : (check.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
}
